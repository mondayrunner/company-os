/**
 * Does a request that changes something come from the dashboard's own page?
 *
 * The browser says so itself in Sec-Fetch-Site, a header a page cannot set.
 * "same-site" is not enough: that is any other port on localhost. Without that
 * header (an older browser), Origin has to match the host the page was asked
 * on; behind a reverse proxy that host is in X-Forwarded-Host. Neither header
 * means it is not a web page: curl, a script, another tool on this machine.
 */
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export function fromOwnPage({ method = "GET", headers = {} }) {
  if (READS.has(method.toUpperCase())) return true;
  const site = headers["sec-fetch-site"];
  if (site) return site === "same-origin" || site === "none";
  const origin = headers.origin;
  if (!origin) return true;
  let host;
  try { host = new URL(origin).host; } catch { return false; }   // "null", or not a url
  return host === headers.host || host === headers["x-forwarded-host"];
}
