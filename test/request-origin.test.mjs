import { test } from "node:test";
import assert from "node:assert/strict";
import { fromOwnPage } from "../core/request-origin.mjs";

const post = (headers) => fromOwnPage({ method: "POST", headers: { host: "localhost:4320", ...headers } });

test("the dashboard's own page may write, also behind a proxy that rewrites Host", () => {
  assert.equal(post({ "sec-fetch-site": "same-origin", origin: "http://localhost:4320" }), true);
  assert.equal(post({ host: "localhost", "sec-fetch-site": "same-origin", origin: "https://os.example.internal" }), true);
});

test("another site, another port and an opaque origin may not", () => {
  assert.equal(post({ "sec-fetch-site": "cross-site", origin: "https://other.example" }), false);
  assert.equal(post({ "sec-fetch-site": "same-site", origin: "http://localhost:3000" }), false);
  assert.equal(post({ "sec-fetch-site": "cross-site", origin: "null" }), false);
});

test("without Sec-Fetch-Site the Origin has to match the host", () => {
  assert.equal(post({ origin: "http://localhost:4320" }), true);
  assert.equal(post({ host: "localhost", "x-forwarded-host": "os.example.internal", origin: "https://os.example.internal" }), true);
  assert.equal(post({ origin: "https://other.example" }), false);
  assert.equal(post({ origin: "null" }), false);
});

test("scripts without browser headers may write, and reading is always allowed", () => {
  assert.equal(post({}), true);
  assert.equal(fromOwnPage({ method: "GET", headers: { "sec-fetch-site": "cross-site" } }), true);
});
