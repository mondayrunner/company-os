/**
 * An invoice's status lives in the finance system, not in markdown: a copy is
 * a second system that starts ageing the moment it is written (an invoice
 * described as "still open" in a status file was paid the same day). This check
 * reads the open invoices live and flags every line outside the log sections
 * that states a status next to an invoice number and contradicts the finance
 * system: described as open (open, overdue, unpaid) but not open any more, or
 * described as paid while it is still open. The fix is to keep the number and
 * drop the status ("status: see Stripe").
 *
 * Needs a connector of kind "finance" with live({ what: "open-invoices" }) →
 * { items: [{ number }] }. Skips when there is none.
 * Only status files and the pipeline are read: a dated mail or note records
 * what was true that day.
 * Configure: checks["invoices-vs-accounts"] = { kinds, excludeHeadings,
 * numberPattern, window }.
 */
import { sections } from "../core/markdown.mjs";

const OPEN = /\b(nog open|openstaand\w*|onbetaald|niet betaald|nog niet betaald|vervallen|open|overdue|unpaid|not paid|past due)\b/i;
const NOT_PAID = /\b(nog niet betaald|niet betaald|onbetaald|unpaid|not paid)\b/gi;
const PAID = /\b(betaald|paid)\b/i;

export default {
  name: "invoices-vs-accounts",
  description: "invoice status written in markdown ↔ the finance system",
  needs: ["finance"],
  async run(ctx, h, options = {}) {
    const cfg = Object.keys(options).length ? options : ctx.config.checks?.["invoices-vs-accounts"] ?? {};
    const r = await h.live("finance", { what: "open-invoices" });
    if (!r?.items) return [];
    const open = new Set(r.items.map((i) => String(i.number ?? "").trim()).filter(Boolean));
    const numberRe = new RegExp(cfg.numberPattern ?? "\\b[0-9A-Z]{8}-\\d{3,4}\\b", "g");
    const window = cfg.window ?? 90;
    const exclude = (cfg.excludeHeadings ?? ["Log", "Changelog", "History"]).map((s) => s.toLowerCase());
    const kinds = cfg.kinds ?? ["pipeline", "account"];
    const docs = h.db.prepare(`SELECT path, kind FROM documents WHERE kind IN (${kinds.map(() => "?").join(",")})`).all(...kinds);
    const out = [];
    const statusFile = ctx.config.accounts?.statusFile ?? "STATUS.md";
    for (const { path, kind } of docs) {
      // A dated mail or note inside an account folder records what was true that day; only the status file claims a current state.
      if (kind === "account" && path.split("/").pop() !== statusFile) continue;
      const text = await h.read(path).catch(() => null);
      if (!text) continue;
      if (text.search(numberRe) === -1) continue;
      for (const s of sections(text)) {
        if (exclude.some((x) => s.heading.toLowerCase().startsWith(x))) continue;
        s.lines.forEach((line, i) => {
          const hits = [...line.matchAll(numberRe)];
          hits.forEach((m, k) => {
            const from = m.index + m[0].length;
            const to = Math.min(hits[k + 1]?.index ?? line.length, from + window);
            const seg = line.slice(from, to);
            const claimsOpen = OPEN.test(seg);
            const claimsPaid = PAID.test(seg.replace(NOT_PAID, ""));
            if (claimsOpen === claimsPaid) return;   // no claim, or both: ambiguous
            const isOpen = open.has(m[0]);
            if (claimsOpen && !isOpen) out.push({ severity: "warn", where: path, line: s.start + i, what: `${m[0]} is described as open, but the finance system no longer has it open. Keep the number, drop the status.`, text: line });
            if (claimsPaid && isOpen) out.push({ severity: "warn", where: path, line: s.start + i, what: `${m[0]} is described as paid, but the finance system still has it open. Keep the number, drop the status.`, text: line });
          });
        });
      }
    }
    return out;
  },
};
