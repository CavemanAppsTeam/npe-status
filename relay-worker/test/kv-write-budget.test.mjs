import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PROBE_TARGETS, probeStateChanged, runProbes } from "../src/probes.mjs";
import { isResend, mockFetch, resendOk, testEnv } from "./helpers.mjs";

function countingEnv() {
  const env = testEnv();
  const kv = env.ALERTS;
  const counts = { put: 0, get: 0 };
  const put = kv.put.bind(kv);
  const get = kv.get.bind(kv);
  kv.put = async (...a) => { counts.put += 1; return put(...a); };
  kv.get = async (...a) => { counts.get += 1; return get(...a); };
  return { env, counts };
}

const allUp = () =>
  mockFetch([
    [isResend, resendOk()],
    [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("ok", { status: 200 })],
  ]);

describe("KV write budget (free plan: 1,000 writes/day)", () => {
  it("steady 'up' ticks cost zero writes after the baseline", async () => {
    const { env, counts } = countingEnv();
    const original = globalThis.fetch;
    globalThis.fetch = allUp();
    try {
      await runProbes(env, { sendTransition: async () => ({ ok: true }) });
      assert.equal(counts.put, PROBE_TARGETS.length, "baseline writes once per target");
      counts.put = 0;
      for (let i = 0; i < 10; i += 1) {
        await runProbes(env, { sendTransition: async () => ({ ok: true }) });
      }
      assert.equal(counts.put, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("probeStateChanged ignores lastCheckedAt only", () => {
    const a = { confirmed: "up", pending: null, pendingCount: 0, changedAt: "t0", lastCheckedAt: "t1", lastHttpStatus: 200 };
    assert.equal(probeStateChanged(a, { ...a, lastCheckedAt: "t2" }), false);
    assert.equal(probeStateChanged(a, { ...a, pending: "down", pendingCount: 1 }), true);
    assert.equal(probeStateChanged(a, { ...a, lastHttpStatus: 503 }), true);
    assert.equal(probeStateChanged(null, a), true);
  });
});
