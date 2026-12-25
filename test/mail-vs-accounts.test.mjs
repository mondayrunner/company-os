import { test, before } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, mkdtempSync, readdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadContext } from "../core/config.mjs";
import { openDb } from "../core/db.mjs";
import { makeHelpers } from "../core/checks.mjs";
import check, { mailReadUntil } from "../checks/mail-vs-accounts.mjs";
import { fetchHeaders } from "../connectors/imap.mjs";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "company");
const lead = "accounts/leads/2026-01-15-acme-website";
const touched = new Date("2026-09-04T14:00:00Z");

let ctx, h, mails;

before(() => {
  const root = mkdtempSync(join(tmpdir(), "company-os-mail-check-"));
  cpSync(fixture, root, { recursive: true });
  // The folder knows Jane's address from the proposal that was mailed, and our own from the signature.
  writeFileSync(join(root, lead, "mail-2026-09-04-proposal.txt"), "To: jane@harper.example\nFrom: studio@acme.example\n\nHi Jane, the proposal.\n");
  for (const f of ["STATUS.md", "mail-2026-09-04-proposal.txt"]) utimesSync(join(root, lead, f), touched, touched);
  ctx = loadContext({ root });
  ctx.config.connectors = { imap: { from: "Acme Studio <studio@acme.example>" } };
  const db = openDb(ctx);
  h = makeHelpers(ctx, db, []);
  h.live = async (kind, q) => ({ items: mails[q.mailbox] ?? [] });
});

test("a reply newer than the folder is a finding, one per folder, naming the mail", async () => {
  mails = {
    INBOX: [
      { uid: 1, subject: "Re: Proposal", from: "Jane Harper", address: "jane@harper.example", to: "studio@acme.example", date: "2026-09-08T09:42:00Z" },
      { uid: 2, subject: "Newsletter", from: "Someone", address: "news@other.example", to: "studio@acme.example", date: "2026-09-08T10:00:00Z" },
    ],
    Sent: [{ uid: 3, subject: "Proposal", from: "Acme Studio", address: "studio@acme.example", to: "Jane <jane@harper.example>", date: "2026-09-04T16:04:00Z" }],
  };
  const out = await check.run(ctx, h, {});
  assert.equal(out.length, 1);
  assert.equal(out[0].where, `${lead}/STATUS.md`);
  assert.match(out[0].what, /2 mails newer than the folder \(last touched 2026-09-04\)/);
  assert.match(out[0].what, /from Jane Harper 2026-09-08 "Re: Proposal"/);
  assert.match(out[0].what, /to jane@harper.example 2026-09-04 "Proposal"/);
});

test("mail older than the folder, or from an unknown address, is quiet", async () => {
  mails = {
    INBOX: [
      { uid: 1, subject: "Old", from: "Jane Harper", address: "jane@harper.example", date: "2026-09-01T09:00:00Z" },
      { uid: 2, subject: "New but unknown", from: "Stranger", address: "x@stranger.example", date: "2026-09-08T09:00:00Z" },
    ],
    Sent: [],
  };
  assert.deepEqual(await check.run(ctx, h, {}), []);
});

test("the calendar's own notices are traffic, not contact", async () => {
  mails = { INBOX: [], Sent: [{ uid: 1, subject: "Invitation for an event starting on Thursday October 15th, 2026", from: "Acme Studio", address: "studio@acme.example", to: "jane@harper.example", date: "2026-09-08T09:00:00Z" }] };
  assert.deepEqual(await check.run(ctx, h, {}), []);
});

test("our own address never counts as a contact", async () => {
  mails = { INBOX: [{ uid: 1, subject: "Note to self", from: "Acme Studio", address: "studio@acme.example", date: "2026-09-08T09:00:00Z" }], Sent: [] };
  assert.deepEqual(await check.run(ctx, h, {}), []);
});

test("sent mail counts on Cc, and to an info@ address the folder names", async () => {
  writeFileSync(join(ctx.root, lead, "mail-2026-09-04-proposal.txt"), "To: info@harper.example\nCc: jane@harper.example\nFrom: studio@acme.example\n\nHi Jane.\n");
  utimesSync(join(ctx.root, lead, "mail-2026-09-04-proposal.txt"), touched, touched);
  mails = { INBOX: [{ uid: 1, subject: "Newsletter", from: "Harper", address: "info@harper.example", date: "2026-09-08T09:00:00Z" }],
    Sent: [{ uid: 2, subject: "Follow-up", from: "Acme Studio", address: "studio@acme.example", to: "info@harper.example", cc: null, date: "2026-09-08T10:00:00Z" },
      { uid: 3, subject: "Cc only", from: "Acme Studio", address: "studio@acme.example", to: "other@else.example", cc: "Jane <jane@harper.example>", date: "2026-09-08T11:00:00Z" }] };
  // fresh helpers: the read cache of the earlier tests still holds the old file
  const h2 = makeHelpers(ctx, null, []);
  h2.live = h.live;
  const out = await check.run(ctx, h2, { bodies: false });
  assert.equal(out.length, 1);
  assert.match(out[0].what, /^2 mails newer/);
  assert.match(out[0].what, /to info@harper.example 2026-09-08 "Follow-up"/);
  assert.match(out[0].what, /to jane@harper.example 2026-09-08 "Cc only"/);
  assert.doesNotMatch(out[0].what, /Newsletter/, "mail *from* info@ stays traffic");
});

// --- with `since`: a read marker instead of file dates ---

const status = `${lead}/STATUS.md`;
const jane = (uid, date) => ({ uid, subject: `Mail ${uid}`, from: "Jane Harper", address: "jane@harper.example", date });
/** A fresh vault whose status file was edited just now, long after the mails came in. */
function vault(append = "") {
  const root = mkdtempSync(join(tmpdir(), "company-os-mail-marker-"));
  cpSync(fixture, root, { recursive: true });
  writeFileSync(join(root, lead, "mail.txt"), "To: jane@harper.example\n");
  if (append) appendFileSync(join(root, status), `\n${append}\n`);
  const c = loadContext({ root });
  const make = (boxes) => {
    const hh = makeHelpers(c, null, []);
    hh.live = async (kind, q) => {
      if (q.what === "read") return { item: { body: `body ${q.uid}` } };
      const v = boxes[q.mailbox] ?? [];
      if (v instanceof Error) throw v;
      return Array.isArray(v) ? { found: v.length, items: v } : v;
    };
    return hh;
  };
  return { c, make, root };
}
const five = [5, 4, 3, 2, 1].map((n) => jane(n, `2026-09-0${n}T09:00:00.000Z`));

test("without since an edit to the folder closes the finding; with since it does not", async () => {
  const { c, make } = vault();
  assert.deepEqual(await check.run(c, make({ INBOX: five }), {}), []);
  const [f] = await check.run(c, make({ INBOX: five }), { since: "2026-09-01" });
  assert.match(f.what, /^5 mails not processed yet \(read up to 2026-09-01\)/);
});

test("following the marker shows every mail once, oldest first, and then goes quiet", async () => {
  const { c, make, root } = vault();
  const seen = [];
  for (let i = 0; i < 5; i++) {
    const [f] = await check.run(c, make({ INBOX: five }), { since: "2026-09-01", max: 2 });
    if (!f) break;
    seen.push(...[...f.action.instruction.matchAll(/^body (\d)$/gm)].map((m) => Number(m[1])));
    const marker = f.hint.match(/<!-- mail-read: \S+ -->/)[0];
    assert.ok(f.action.instruction.includes(marker));
    appendFileSync(join(root, status), `\n${marker}\n`);
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test("mails of the same second are not split over two runs", async () => {
  const { c, make } = vault();
  const same = [jane(1, "2026-09-02T09:00:00.000Z"), jane(2, "2026-09-03T09:00:00.000Z"), jane(3, "2026-09-03T09:00:00.000Z"), jane(4, "2026-09-04T09:00:00.000Z")];
  const [f] = await check.run(c, make({ INBOX: same }), { since: "2026-09-01", max: 2 });
  assert.match(f.what, /Mail 1.*Mail 2.*Mail 3"; \+1 more$/);
});

test("a folder untouched since before `since` keeps its older mails", async () => {
  const { c, make, root } = vault();
  for (const f of readdirSync(join(root, lead))) utimesSync(join(root, lead, f), new Date("2026-08-01"), new Date("2026-08-01"));
  const [f] = await check.run(c, make({ INBOX: five }), { since: "2026-09-04" });
  assert.match(f.what, /^5 mails/);
});

test("a mailbox that fails or is cut short skips the check, so its items stay open", async () => {
  const { c, make } = vault();
  for (const Sent of [new Error("down"), { found: 9999, items: [] }]) {
    await assert.rejects(check.run(c, make({ INBOX: five, Sent }), { since: "2026-09-01" }), (e) => e.skip === true && /Sent/.test(e.message));
  }
  await assert.rejects(check.run(c, make({}), { since: "soon" }), /not a date/);
});

test("the latest usable marker counts; nonsense and the future do not", () => {
  const now = Date.parse("2026-09-10");
  assert.equal(mailReadUntil("<!-- mail-read: 2026-09-01T00:00:00Z -->\n<!--mail-read: 2026-09-05T00:00:00Z-->", now), Date.parse("2026-09-05T00:00:00Z"));
  assert.equal(mailReadUntil("<!-- mail-read: 2027-09-05 --> <!-- mail-read: soon -->", now), null);
});

test("headers of a large mailbox are fetched in batches and none is lost", async () => {
  const sizes = [];
  const imap = { cmd: async (c) => {
    const uids = c.match(/FETCH (\S+)/)[1].split(",");
    sizes.push(uids.length);
    return uids.map((u) => { const head = `From: a@b.example\r\nSubject: s${u}\r\nDate: Tue, 01 Sep 2026 09:00:00 +0000\r\n`; return `* 1 FETCH (UID ${u} BODY[HEADER.FIELDS (FROM TO CC SUBJECT DATE)] {${head.length}}\r\n${head}\r\n)\r\n`; }).join("");
  } };
  const items = await fetchHeaders(imap, Array.from({ length: 650 }, (_, i) => i + 1));
  assert.deepEqual(sizes, [300, 300, 50]);
  assert.equal(new Set(items.map((i) => i.uid)).size, 650);
});
