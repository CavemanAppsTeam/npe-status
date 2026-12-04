import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.js";
import { bearerFromHeader, timingSafeEqualStrings } from "../src/auth.mjs";
import { FAKE, isResend, mockFetch, resendOk, testEnv } from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";

async function call(path, { headers = {}, method = "POST", body } = {}, env = testEnv()) {
  if (body === undefined && method !== "GET") body = "Site is DOWN";
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch([[isResend, resendOk()]]);
  try {
    const res = await worker.fetch(new Request(`${BASE}${path}`, { method, headers, body }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    globalThis.fetch = original;
  }
}

describe("Relay auth: Bearer header only", () => {
  it("accepts Authorization: Bearer <token>", async () => {
    const r = await call("/ingest", { headers: { Authorization: `Bearer ${FAKE.relay}` } });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  });

  it("NEGATIVE: ?token=<correct token> without header is rejected", async () => {
    const r = await call(`/ingest?token=${FAKE.relay}`);
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: "unauthorized" });
  });

  it("NEGATIVE: ?token= on POST / is rejected", async () => {
    const r = await call(`/?token=${encodeURIComponent(FAKE.relay)}`);
    assert.equal(r.status, 401);
  });

  it("NEGATIVE: wrong Bearer is rejected", async () => {
    const r = await call("/ingest", { headers: { Authorization: "Bearer wrong-token" } });
    assert.equal(r.status, 401);
  });

  it("NEGATIVE: empty configured token never authenticates", async () => {
    const r = await call("/ingest", { headers: { Authorization: "Bearer " } }, testEnv({ UPTIME_RELAY_TOKEN: "" }));
    assert.equal(r.status, 401);
  });

  it("GET /health stays public", async () => {
    const r = await call("/health", { method: "GET", body: undefined });
    assert.equal(r.status, 200);
  });
});

describe("Constant-time compare helpers", () => {
  it("compares equal and unequal strings", async () => {
    assert.equal(await timingSafeEqualStrings("abc", "abc"), true);
    assert.equal(await timingSafeEqualStrings("abc", "abd"), false);
    assert.equal(await timingSafeEqualStrings("abc", "abcd"), false);
  });

  it("parses only well-formed Bearer headers", () => {
    assert.equal(bearerFromHeader("Bearer xyz"), "xyz");
    assert.equal(bearerFromHeader("bearer xyz"), "xyz");
    assert.equal(bearerFromHeader("Basic xyz"), "");
    assert.equal(bearerFromHeader("Bearer"), "");
    assert.equal(bearerFromHeader(""), "");
  });
});
