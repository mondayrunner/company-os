import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, copyFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import paraspeech from "../connectors/paraspeech.mjs";

const ROW = "INSERT INTO ZTRANSCRIPTENTITY VALUES (?, ?, 900, 'mic', 'Zoom', NULL, NULL, NULL, ?)";
const talk = "word ".repeat(200);

test("a source that no longer has a -wal is read whole, and no copy stays behind", async () => {
  const root = mkdtempSync(join(tmpdir(), "cos-para-"));
  const temp = join(root, "tmp");
  mkdirSync(temp);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  try {
    const live = join(root, "live.sqlite"), src = join(root, "p.sqlite");
    const db = new DatabaseSync(live);
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE ZTRANSCRIPTENTITY (ZID BLOB, ZCREATEDAT REAL, ZAUDIODURATION REAL, ZORIGIN TEXT, ZTARGETAPPNAME TEXT, ZMEETINGNOTESMARKDOWN TEXT, ZSPEAKERLABELEDTRANSCRIPTTEXT TEXT, ZCLEANEDTEXT TEXT, ZTEXT TEXT)`);
    db.prepare(ROW).run(Buffer.from("aaaaaaaa"), 8e8, talk);
    for (const ext of ["", "-wal"]) copyFileSync(live + ext, src + ext);

    const ctx = {
      home: root, path: (p) => (p.startsWith("/") ? p : join(root, p)), short: (p) => p,
      config: { language: "en", frontmatter: {}, transcripts: { inbox: "transcripts/_inbox" }, accounts: { root: "accounts" } },
    };
    assert.equal((await paraspeech.scan(ctx, { database: src })).added, 1);

    // The same database as one file, with a recording more: what a snapshot gives.
    db.prepare(ROW).run(Buffer.from("bbbbbbbb"), 8.1e8, talk);
    db.close();
    rmSync(src + "-wal");
    copyFileSync(live, src);
    const second = await paraspeech.scan(ctx, { database: src });
    assert.equal(second.count, 2);
    assert.equal(second.added, 1);
    assert.deepEqual(readdirSync(temp), []);
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(root, { recursive: true, force: true });
  }
});
