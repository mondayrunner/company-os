import { test, before } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadContext } from "../core/config.mjs";
import { openDb } from "../core/db.mjs";
import { indexAll } from "../core/index.mjs";
import { makeHelpers } from "../core/checks.mjs";
import check from "../checks/invoices-vs-accounts.mjs";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "company");
const lead = "accounts/leads/2026-01-15-acme-website";
let ctx, db, h, openNumbers, original;

async function write(extra) {
  const file = join(ctx.root, lead, "STATUS.md");
  original ??= readFileSync(file, "utf8").replace(/\n## Log[\s\S]*$/, "");
  writeFileSync(file, original + "\n" + extra);
  await indexAll(ctx, db);
  // Helpers cache file reads for one run: a fresh set per test.
  h = makeHelpers(ctx, db, []);
  h.live = async () => ({ items: openNumbers.map((number) => ({ number })) });
}

before(async () => {
  const root = mkdtempSync(join(tmpdir(), "company-os-invoices-"));
  cpSync(fixture, root, { recursive: true });
  ctx = loadContext({ root });
  db = openDb(ctx);
  h = makeHelpers(ctx, db, []);
});

test("described as open but paid in the finance system is a finding", async () => {
  openNumbers = ["790C3101-0319"];
  await write("Invoice 790C3101-0328 EUR 1815 overdue since 18-11, still open.\n");
  const out = await check.run(ctx, h, {});
  assert.equal(out.length, 1);
  assert.match(out[0].what, /790C3101-0328 is described as open/);
});

test("described as paid but still open is a finding", async () => {
  openNumbers = ["790C3101-0319"];
  await write("Invoice 790C3101-0319 paid on 20-11.\n");
  const out = await check.run(ctx, h, {});
  assert.equal(out.length, 1);
  assert.match(out[0].what, /790C3101-0319 is described as paid/);
});

test("a status that matches, no status, and log sections are quiet", async () => {
  openNumbers = ["790C3101-0319"];
  await write("Invoice 790C3101-0319 is still open.\nInvoice 790C3101-0328, see Stripe.\nInvoice 790C3101-0300 not paid yet, open since June, paid 22-11.\n\n## Log\n- 2026-11-23 invoice 790C3101-0328 still open.\n");
  assert.deepEqual(await check.run(ctx, h, {}), []);
});

test("two numbers on one line are judged separately", async () => {
  openNumbers = ["790C3101-0319"];
  await write("790C3101-0319 not paid, 790C3101-0328 paid 23-11.\n");
  assert.deepEqual(await check.run(ctx, h, {}), []);
});

test("without finance data the check stays quiet", async () => {
  h.live = async () => null;
  assert.deepEqual(await check.run(ctx, h, {}), []);
});
