/**
 * `company-os check`: deterministic checks over the markdown and, when a live
 * source is configured, against reality. No AI: these are the controls you
 * want debuggable and free. Findings carry a severity, a place and a line;
 * a finding on a line a human already marked (config.markers) is dropped.
 *
 * A check is a module:  export default { name, description, needs?: ["finance"], run(ctx, h, options) -> findings[] }
 * A finding: { severity, where, what, line?, action?, kind?, hint? }. `kind` is
 * the inbox item it becomes (drift by default; proposal when an `action` is
 * ready to run on approval; report for news that expires on its own), `hint`
 * the one sentence under it that says what approving or replying does.
 * `options` is `config.checks.<name>` — its own settings, handed to it instead
 * of every check reaching into the whole config for its own corner of it.
 * Built-ins live in ../checks; private ones in <root>/checks/*.mjs.
 */
import { readdir, readFile, stat, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConnectors, byKind, readLive } from "./connectors.mjs";
import { clean, slug, tableUnder, hashOf } from "./markdown.mjs";
import { writeStatus } from "./status.mjs";
import { postItem, resolveStale, expireReports, archiveDone, reply, runApproved } from "./inbox.mjs";
import { findBallLine } from "./markdown.mjs";

const BUILTIN = join(dirname(fileURLToPath(import.meta.url)), "..", "checks");

async function loadChecks(ctx, only) {
  const out = [];
  for (const dir of [BUILTIN, join(ctx.root, "checks")]) {
    if (!existsSync(dir)) continue;
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".mjs")).sort()) {
      const mod = await import(pathToFileURL(join(dir, f)).href);
      const c = mod.default;
      if (!c?.run) continue;
      if (only && !only.includes(c.name)) continue;
      const enabled = ctx.config.checks?.[c.name];
      if (enabled === false) continue;
      out.push(c);
    }
  }
  return out;
}

const STOP = new Set(["the", "and", "van", "der", "den", "de", "het", "een", "voor", "with", "from", "team", "studio", "unknown", "onbekend"]);

/** Words (4+ chars) from a display name that could identify a folder. */
export function nameWords(s) {
  return slug(clean(s).split(/[(—–-]/)[0]).split("-").filter((w) => w.length >= 4 && !STOP.has(w));
}

/** Folder whose slug contains a word from the name; prefers the most words matched. */
export function matchFolder(name, folders) {
  const words = nameWords(name);
  let best = null, bestN = 0;
  for (const f of folders) {
    const n = words.filter((w) => f.toLowerCase().includes(w)).length;
    if (n > bestN) { best = f; bestN = n; }
  }
  return best;
}

/**
 * The account folder a table row is about. A path in backticks wins
 * (`leads/2026-01-15-acme-website/` or just the folder name): the human wrote
 * down which folder, so no name has to be guessed. Without one, the best name
 * match across *all* folders. Asking `matchFolder(who, [folder])` for one
 * folder at a time says yes to the first row that shares a single word with
 * it, so "Samuel van den Berg" became the row of "boatyard-vandenberg", and
 * three folders with "globex" in their name all got the first Globex row.
 */
export function rowFolder(row, who, folders) {
  const text = Object.values(row ?? {}).join(" ");
  let best = null, at = Infinity;
  for (const m of text.matchAll(/`([^`]+)`/g)) {
    const parts = m[1].split("/").filter(Boolean);
    for (const f of folders) {
      const name = f.split("/").pop();
      if (parts.includes(name) && m.index < at) { best = f; at = m.index; }
    }
  }
  return best ?? matchFolder(who, folders);
}

export function makeHelpers(ctx, db, connectors) {
  const cache = new Map();
  const h = {
    db,
    // Checks read the same handful of files: the pipeline, every status file.
    // One run, one read per file — the cache lives exactly as long as the run.
    read: (rel) => {
      const key = `read:${rel}`;
      if (!cache.has(key)) cache.set(key, readFile(ctx.path(rel), "utf8"));
      return cache.get(key);
    },
    exists: async (rel) => !!(await stat(ctx.path(rel)).catch(() => null)),
    isDir: async (rel) => !!(await stat(ctx.path(rel)).catch(() => null))?.isDirectory(),
    list: async (rel) => (await readdir(ctx.path(rel)).catch(() => [])).filter((n) => !n.startsWith(".") && !n.startsWith("_")),
    suppressed: (line) => ctx.config.markers.some((m) => line.includes(m)),
    matchFolder, rowFolder, clean,
    /** Account folders, grouped per side. */
    accountFolders: async () => {
      if (cache.has("accounts")) return cache.get("accounts");
      const { root, sides } = ctx.config.accounts;
      const out = {};
      for (const side of sides.length ? sides : [""]) out[side] = (await h.list(side ? `${root}/${side}` : root)).map((m) => (side ? `${root}/${side}/${m}` : `${root}/${m}`));
      cache.set("accounts", out);
      return out;
    },
    /** Rows of the leads table in the pipeline file, per config.pipeline.leads. */
    pipelineLeads: async () => {
      if (cache.has("leads")) return cache.get("leads");
      const p = ctx.config.pipeline;
      if (!p?.file || !p.leads) return [];
      const text = await h.read(p.file).catch(() => "");
      const rows = tableUnder(text, new RegExp(`^${p.leads.heading}`, "i"), p.leads.columns).filter((r) => clean(r[p.leads.who ?? "who"]));
      cache.set("leads", rows);
      return rows;
    },
    /** The knowledge folder: from the checks config, else from the `knowledge` kind. */
    knowledgeDir: () => ctx.config.checks?.knowledge?.dir ?? ctx.config.kinds.find((k) => k.kind === "knowledge")?.prefix?.replace(/\/$/, "") ?? null,
    /** First cell of every table row in the pipeline file: who each row is about. */
    pipelineNames: async () => {
      if (cache.has("names")) return cache.get("names");
      const p = ctx.config.pipeline;
      const text = p?.file ? await h.read(p.file).catch(() => "") : "";
      const names = [];
      for (const line of text.split("\n")) {
        if (!line.trim().startsWith("|") || /^\s*\|?[\s:|-]+\|?\s*$/.test(line)) continue;
        const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(clean);
        // the "who" cell is the first one that is not a date or a number
        const who = cells.find((c) => c && !/^\d{4}-\d\d(-\d\d)?$/.test(c) && !/^[\d.,€ ]+$/.test(c));
        if (who) names.push(who);
      }
      cache.set("names", names);
      return names;
    },
    live: (kind, query) => readLive(ctx, kind, query),
    /**
     * When a folder last changed: the newest mtime of any file in it, or 0.
     * "The folder knows about it" means someone wrote it down there, and this
     * is the cheapest honest proxy for that. Several checks compare a live
     * source (a mail, a recording, an appointment) against it.
     */
    touched: async (rel) => {
      const key = `touched:${rel}`;
      if (cache.has(key)) return cache.get(key);
      const p = (async () => {
        let t = 0;
        for (const f of await h.list(rel)) {
          const s = await stat(ctx.path(`${rel}/${f}`)).catch(() => null);
          if (s && s.mtimeMs > t) t = s.mtimeMs;
        }
        return t;
      })();
      cache.set(key, p);
      return p;
    },
    /** Account folders on the open and won sides (or the sides given), flat. */
    openAccounts: async (sides = null) => {
      const a = ctx.config.accounts;
      const wanted = sides ?? [...(a.openSides ?? []), ...(a.wonSides ?? [])];
      const all = await h.accountFolders();
      return Object.entries(all).filter(([side]) => !wanted.length || wanted.includes(side)).flatMap(([, fs]) => fs);
    },
  };
  return h;
}

/** `job` names the status file: a scheduled subset (`--only mail-vs-accounts --job mail-check`) must not overwrite the weekly run's status. */
export async function runChecks(ctx, db, { live = true, only = null, job = "check", quiet = false } = {}) {
  const connectors = live ? await loadConnectors(ctx) : [];
  const checks = await loadChecks(ctx, only);
  const h = makeHelpers(ctx, db, connectors);
  const findings = [];
  const skipped = [];
  const crashed = new Set();
  for (const c of checks) {
    const missing = (c.needs ?? []).filter((k) => !byKind(connectors, k).some((x) => x.live));
    if (missing.length) { skipped.push({ check: c.name, reason: `needs a live connector of kind ${missing.join(", ")}` }); continue; }
    try {
      const options = ctx.config.checks?.[c.name];
      for (const f of (await c.run(ctx, h, options && typeof options === "object" ? options : {})) ?? []) {
        if (f.text && h.suppressed(f.text)) continue;
        findings.push({ check: c.name, severity: f.severity ?? "warn", where: f.where, line: f.line ?? null, what: f.what, action: f.action ?? null, kind: f.kind ?? "drift", hint: f.hint ?? null, auto: f.auto ?? null });
      }
    } catch (e) {
      // A check that throws `{ skip: true }` could not look (the mail server is
      // not running, say). That is not a finding and not a crash: it is skipped,
      // so its open items stay open instead of closing "on their own".
      if (e?.skip) { skipped.push({ check: c.name, reason: e.message }); continue; }
      crashed.add(c.name);
      findings.push({ check: c.name, severity: "error", where: c.name, what: `check crashed: ${e.message}` });
    }
  }
  const rank = { error: 0, warn: 1, info: 2 };
  findings.sort((a, b) => ((rank[a.severity] ?? 1) - (rank[b.severity] ?? 1)) || a.where.localeCompare(b.where));
  const errors = findings.filter((f) => f.severity === "error").length;
  const date = new Date().toISOString().slice(0, 10);
  // `quiet`: a frequent poll (every 15 minutes) writes no report file and no
  // run summary; it would bury the daily ones. Its findings still go to the inbox.
  let file = null;
  if (!quiet) {
    const report = renderReport(ctx, { date, checks, findings, skipped, errors });
    await mkdir(ctx.outputs, { recursive: true });
    file = join(ctx.outputs, `check-${date}.md`);
    await writeFile(file, report);
  }
  // Every finding becomes an inbox item once: same finding next week → same fingerprint → no new item.
  // And a finding that stopped appearing closes its own item.
  let posted = 0;
  let closed = [];
  let autoApplied = [];
  let archived = [];
  if (ctx.config.inbox?.fromChecks !== false) {
    // One fingerprint per finding: the same value decides whether an old item
    // closes and whether a new one is posted.
    const stamped = findings.map((f) => ({ ...f, fingerprint: hashOf(`${f.check}|${f.where}|${f.what}`).slice(0, 8) }));
    // A crashed check looked at nothing either: it reports the crash, and its
    // earlier items wait for a run that finishes.
    const ran = new Set(checks.filter((c) => !crashed.has(c.name) && !skipped.some((s) => s.check === c.name)).map((c) => c.name));
    closed = await resolveStale(ctx, "check", stamped.map((f) => f.fingerprint), { within: (item, text) => [...ran].some((name) => text.includes(`check \`${name}\``)) });
    closed = closed.concat(await expireReports(ctx));
    // Opt-in twice: a number of days, and `brain-hygiene` in `inbox.autoApprove`.
    // Not in a quiet run: the run summary is where the move is logged.
    if (!quiet && ctx.config.inbox?.archiveDays && (ctx.config.inbox?.autoApprove ?? []).includes("brain-hygiene")) archived = await archiveDone(ctx, { days: ctx.config.inbox.archiveDays });
    const news = [], fresh = [], refreshed = [], auto = [];
    for (const f of stamped) {
      // A finding says what it is (drift by default), and can say what approving
      // does: a proposal carries an action, a question waits for a reply. Both
      // become an item. A report is news ("9 cards made") and goes into the
      // run's summary instead of taking a slot of its own.
      if (f.kind === "report") { news.push(f); continue; }
      const tail = `\n\n${f.hint ?? "Reply with what to do (and approve), or reject to silence this finding."}`;
      const r = await postItem(ctx, { kind: f.kind, from: "check", title: f.what.replace(/\n/g, " ").slice(0, 120), where: `${f.where}${f.line ? `:${f.line}` : ""}`, fingerprint: f.fingerprint,
        body: `**${f.severity}** · check \`${f.check}\` · \`${f.where}${f.line ? `:${f.line}` : ""}\`\n\n${f.what}${tail}`, action: f.action ?? null });
      if (r.created) { posted++; fresh.push(f); } else if (r.updated) refreshed.push(f);
      // Auto-approve: only for a finding whose check names an `auto` type that
      // the config lists in `inbox.autoApprove`, and only when the action is
      // the narrow shape that type promises (see autoApprovable). Everything
      // else waits for a human, as always.
      if (f.auto && r.status === "open" && autoApprovable(ctx, f)) {
        await reply(ctx, r.id, `auto-approved: \`${f.auto}\` is listed in inbox.autoApprove`, { status: "approved" });
        const [res] = await runApproved(ctx, { only: r.id });
        if (res) auto.push({ ...f, id: r.id, ok: res.ok, message: res.message, trashed: res.trashed ?? null });
      }
    }
    // One summary per run that did something: what was made, what is new, what
    // closed. The human reads one item instead of counting tickets.
    autoApplied = auto;
    if (!quiet && (news.length || fresh.length || closed.length || refreshed.length || auto.length || archived.length)) {
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
      const lines = [`Ran ${checks.length - skipped.length} checks (\`${job}\`). ${findings.length} finding${findings.length === 1 ? "" : "s"}, ${posted} new in the inbox, ${closed.length} closed on their own${refreshed.length ? `, ${refreshed.length} rewritten with an action` : ""}.`];
      if (news.length) lines.push("", "**Done by the checks**", ...news.map((f) => `- ${f.what}`));
      if (auto.length) lines.push("", "**Auto-approved (inbox.autoApprove)**", ...auto.map((f) => `- ${f.ok ? "✓" : "✗"} ${f.what.replace(/\n/g, " ").slice(0, 160)}`));
      if (archived.length) lines.push("", "**Archived (brain-hygiene)**", `- ${archived.length} done item${archived.length === 1 ? "" : "s"} moved to \`_done/<yyyy-mm>/\` (not touched for ${ctx.config.inbox.archiveDays} days): ${archived.slice(0, 20).join(", ")}${archived.length > 20 ? ", …" : ""}`);
      if (fresh.length) lines.push("", "**New, waiting for you**", ...fresh.map((f) => `- ${f.kind === "proposal" ? "approve" : f.kind === "question" ? "answer" : "look"}: ${f.what.replace(/\n/g, " ").slice(0, 160)}`));
      if (closed.length) lines.push("", `**Closed on their own:** ${closed.length}`);
      await postItem(ctx, { kind: "report", from: "check", title: `Check run ${stamp}: ${news.length ? `${news.length} done, ` : ""}${posted} new, ${closed.length} closed`, fingerprint: `r${hashOf(`${job}|${stamp}`).slice(0, 7)}`, body: lines.join("\n") });
    }
  }
  // Every check skipped (the mail server was down) is "skipped", not "ok over
  // zero work": silent-jobs must not read a quiet skip as a broken job.
  const ranCount = checks.length - skipped.length;
  await writeStatus(ctx, job, { result: errors ? "partial" : !ranCount && skipped.length ? "skipped" : "ok", done: ranCount, failed: errors, message: `${errors} errors, ${findings.length - errors} warnings, ${posted} new in inbox${closed.length ? `, ${closed.length} closed` : ""}`, findings: findings.length, inbox_new: posted, inbox_closed: closed.length, inbox_auto: autoApplied.length, drafts_trashed: autoApplied.filter((f) => f.auto === "draft-cleanup" && f.ok).length, report: file ? ctx.short(file) : null });
  return { findings, skipped, errors, warnings: findings.length - errors, report: file, checks: checks.map((c) => c.name), inbox: { posted, closed: closed.length, archived: archived.length, auto: autoApplied.length, applied: autoApplied.map((f) => ({ type: f.auto, ok: f.ok, where: f.where, what: f.what, message: f.message })), trashed: autoApplied.filter((f) => f.auto === "draft-cleanup" && f.ok && f.trashed).map((f) => f.trashed) } };
}

function renderReport(ctx, { date, checks, findings, skipped, errors }) {
  const lines = [`# Check — ${date}`, "", `Ran ${checks.length - skipped.length} checks${skipped.length ? ` (${skipped.length} skipped)` : ""}. Result: **${errors} errors**, ${findings.length - errors} warnings.`, ""];
  if (!findings.length) lines.push("Nothing found.");
  else {
    lines.push("| Severity | Check | Where | What |", "|---|---|---|---|");
    for (const f of findings) lines.push(`| ${f.severity} | ${f.check} | \`${f.where}${f.line ? `:${f.line}` : ""}\` | ${f.what.replace(/\|/g, "\\|")} |`);
  }
  for (const s of skipped) lines.push("", `Skipped \`${s.check}\`: ${s.reason}.`);
  lines.push("", "Generated by `company-os check`.", "");
  return lines.join("\n");
}

/**
 * May this finding be approved without a human? Two keys, both required:
 * the config lists the finding's `auto` type in `inbox.autoApprove`, and the
 * action has exactly the shape that type stands for. The shape is checked
 * here, in the engine, so a check cannot widen what an approved type does.
 *
 *   "ball-line-sent" (drafts-vs-sent): an inward edit-markdown on one
 *   account's status file that replaces its one ball line with one other
 *   ball line, plus at most one dated line under a heading. Nothing else.
 *
 *   "brain-hygiene" (stale-accounts): a move-file of one account folder from
 *   an open side to `checks.stale-accounts.parkSide`, keeping its name. The
 *   same key lets `inbox.archiveDays` move done inbox items to `_done/`.
 */
export function autoApprovable(ctx, f) {
  const allowed = ctx.config.inbox?.autoApprove ?? [];
  if (!f?.auto || !allowed.includes(f.auto)) return false;
  const a = f.action;
  if (f.auto === "ball-line-sent") {
    const acc = ctx.config.accounts ?? {};
    if (!a || a.type !== "edit-markdown" || !a.inward || a.outward || a.append || a.appendReply || a.create) return false;
    if (!acc.statusFile || !String(a.file ?? "").endsWith(`/${acc.statusFile}`) || String(a.file).includes("..")) return false;
    if (!Array.isArray(a.replace) || a.replace.length !== 1) return false;
    const { from, to } = a.replace[0] ?? {};
    if (typeof from !== "string" || typeof to !== "string" || /\n/.test(from) || /\n/.test(to)) return false;
    if (!findBallLine(from, acc) || !findBallLine(to, acc)) return false;
    if (a.log && (typeof a.log.line !== "string" || /\n/.test(a.log.line))) return false;
    const extra = Object.keys(a).filter((k) => !["type", "file", "replace", "log", "inward"].includes(k));
    return extra.length === 0;
  }
  if (f.auto === "brain-hygiene") {
    // stale-accounts only: one account folder from an open side to the park
    // side named in its own config, same folder name, nothing else. A rename
    // inside the vault, undone by the reverse rename.
    const acc = ctx.config.accounts ?? {};
    const park = ctx.config.checks?.["stale-accounts"]?.parkSide;
    if (f.check !== "stale-accounts" || !park) return false;
    if (!(acc.sides ?? []).includes(park) || (acc.openSides ?? []).includes(park)) return false;
    if (!a || a.type !== "move-file" || !a.inward || a.outward) return false;
    const extra = Object.keys(a).filter((k) => !["type", "inward", "from", "to"].includes(k));
    if (extra.length) return false;
    const prefix = acc.root ? `${acc.root}/` : "";
    const from = String(a.from ?? ""), to = String(a.to ?? "");
    if ([from, to].some((p) => p.includes("..") || p.startsWith("/") || !p.startsWith(prefix))) return false;
    const [side, name, ...more] = from.slice(prefix.length).split("/");
    if (more.length || !name || !(acc.openSides ?? []).includes(side)) return false;
    return to === `${prefix}${park}/${name}`;
  }
  if (f.auto === "draft-cleanup") {
    const opts = ctx.config.checks?.["drafts-vs-sent"] ?? {};
    const drafts = opts.mailboxes?.drafts ?? "Drafts";
    const imapDrafts = Object.entries(ctx.config.connectors ?? {}).find(([n, o]) => n === "imap" || o?.kind === "mail")?.[1]?.drafts ?? "Drafts";
    if (f.check && f.check !== "drafts-vs-sent") return false;
    if (opts.cleanupDrafts !== true) return false;
    if (!a || a.type !== "trash-draft" || !a.inward || a.outward) return false;
    if (a.mailbox !== drafts || a.mailbox !== imapDrafts) return false;
    if (!Number.isInteger(a.uid) || a.uid <= 0) return false;
    const e = a.expect;
    if (!e || typeof e.subject !== "string" || typeof e.to !== "string" || !e.to || typeof e.date !== "string") return false;
    const extra = Object.keys(a).filter((k) => !["type", "inward", "mailbox", "uid", "expect"].includes(k));
    return extra.length === 0;
  }
  return false;
}
