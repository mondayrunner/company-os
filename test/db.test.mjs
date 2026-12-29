import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { openDb } from "../core/db.mjs";

test("opening the database waits for another process that holds it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "company-os-db-"));
  const dbPath = join(dir, "brain.db");
  const child = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("CREATE TABLE t (x)");
    db.exec("BEGIN EXCLUSIVE");
    process.stdout.write("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 700);
  `, dbPath], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await once(child.stdout, "data");
    const db = openDb({ dbPath });
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox").get().n, 0);
    db.close();
  } finally {
    if (child.exitCode === null) await once(child, "exit");
    rmSync(dir, { recursive: true, force: true });
  }
});
