import { readFileSync } from "node:fs";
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
  it("an outage with fluctuating HTTP codes writes only on pending/confirm steps", async () => {
    const { env, counts } = countingEnv();
    const original = globalThis.fetch;
    const codes = [500, 503, 0, 502, 500, 503];
    let i = 0;
    globalThis.fetch = mockFetch([
      [isResend, resendOk()],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("x", { status: codes[i % codes.length] })],
    ]);
    try {
      for (; i < codes.length; i += 1) await runProbes(env, { sendTransition: async () => ({ ok: true }) });
      // tick1: pending down (1), tick2: confirmed down (1), ticks 3-6: steady -> 0
      assert.equal(counts.put, PROBE_TARGETS.length * 2);
    } finally {
      globalThis.fetch = original;
    }
  });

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
      for (const t of PROBE_TARGETS) {
        const stored = JSON.parse(env.ALERTS.store.get(`monitor:v1:${t.slug}`));
        assert.equal("lastCheckedAt" in stored, false);
      }
    } finally {
      globalThis.fetch = original;
    }
  });

  it("probeStateChanged compares only confirmed/pending/pendingCount", () => {
    const a = { confirmed: "up", pending: null, pendingCount: 0, changedAt: "t0", lastCheckedAt: "t1", lastHttpStatus: 200 };
    assert.equal(probeStateChanged(a, { ...a, lastCheckedAt: "t2" }), false);
    assert.equal(probeStateChanged(a, { ...a, pending: "down", pendingCount: 1 }), true);
    assert.equal(probeStateChanged(a, { ...a, lastHttpStatus: 503 }), false);
    assert.equal(probeStateChanged(a, { ...a, confirmed: "down" }), true);
    assert.equal(probeStateChanged(null, a), true);
  });

  for (const n of [1, 3]) {
    it(`runProbes with PROBE_CONFIRMATIONS=${n}: DOWN confirmed exactly on check ${n}`, async () => {
      const env = testEnv({ PROBE_CONFIRMATIONS: String(n) });
      const original = globalThis.fetch;
      let up = true;
      globalThis.fetch = mockFetch([
        [isResend, resendOk()],
        [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("x", { status: up ? 200 : 500 })],
      ]);
      const sent = [];
      const send = async (kind, target) => {
        if (target.slug === "estimate") sent.push(kind);
        return { ok: true };
      };
      try {
        await runProbes(env, { sendTransition: send }); // baseline up
        up = false;
        for (let i = 1; i <= n; i += 1) {
          await runProbes(env, { sendTransition: send });
          assert.deepEqual(sent, i < n ? [] : ["down"], `after down check ${i}`);
        }
        await runProbes(env, { sendTransition: send }); // still down: no resend
        assert.deepEqual(sent, ["down"]);
      } finally {
        globalThis.fetch = original;
      }
    });
  }

  it("runProbes with PROBE_CONFIRMATIONS=1: UP recovery on the first good check, one write per transition", async () => {
    const env = testEnv({ PROBE_CONFIRMATIONS: "1" });
    const original = globalThis.fetch;
    let up = true;
    globalThis.fetch = mockFetch([
      [isResend, resendOk()],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("x", { status: up ? 200 : 500 })],
    ]);
    const sent = [];
    const send = async (kind, target) => {
      if (target.slug === "estimate") sent.push(kind);
      return { ok: true };
    };
    const puts = [];
    const realPut = env.ALERTS.put.bind(env.ALERTS);
    env.ALERTS.put = async (k, ...rest) => { if (k === "monitor:v1:estimate") puts.push(k); return realPut(k, ...rest); };
    try {
      await runProbes(env, { sendTransition: send }); // baseline up
      up = false;
      await runProbes(env, { sendTransition: send });
      up = true;
      await runProbes(env, { sendTransition: send });
      assert.deepEqual(sent, ["down", "up"]);
      await runProbes(env, { sendTransition: send }); // steady up: no write, no mail
      assert.deepEqual(sent, ["down", "up"]);
      assert.equal(puts.length, 3, "baseline + down + up");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("wrangler.toml ships PROBE_CONFIRMATIONS = \"1\" (Gabriel 05/12/2026)", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(toml, /^PROBE_CONFIRMATIONS = "1"$/m);
  });
});
