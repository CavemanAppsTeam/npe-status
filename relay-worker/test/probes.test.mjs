import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker, { monitorSubject, scheduledSlots } from "../src/index.js";
import {
  PROBE_STATE_PREFIX,
  PROBE_TARGETS,
  applyProbeResult,
  runProbes,
} from "../src/probes.mjs";
import { isResend, mockFetch, resendBodies, resendOk, testEnv } from "./helpers.mjs";

const T0 = "2026-12-04T12:00:00.000Z";

describe("Probe targets match .upptimerc.yml", () => {
  it("has the same 5 sites (name + url) in the same order", () => {
    const yml = readFileSync(new URL("../../.upptimerc.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const sites = [];
    const re = /^\s*-\s*name:\s*(.+)\n\s*url:\s*(\S+)/gm;
    let m;
    while ((m = re.exec(yml))) sites.push({ name: m[1].trim(), url: m[2].trim() });
    assert.equal(sites.length, 5);
    assert.deepEqual(
      PROBE_TARGETS.map((t) => ({ name: t.name, url: t.url })),
      sites,
    );
  });
});

describe("Probe state machine (confirm in 2 checks)", () => {
  const step = (state, obs, n = 2) => applyProbeResult(state, obs, n, T0);

  it("first 'up' is a silent baseline", () => {
    const r = step(null, "up");
    assert.equal(r.state.confirmed, "up");
    assert.equal(r.transition, null);
  });

  it("one failure does not alert; second consecutive failure confirms DOWN", () => {
    let s = step(null, "up").state;
    let r = step(s, "down");
    assert.equal(r.transition, null);
    r = step(r.state, "down");
    assert.equal(r.transition, "down");
    assert.equal(r.state.confirmed, "down");
  });

  it("flapping (down, up, down) never alerts", () => {
    let s = step(null, "up").state;
    for (const obs of ["down", "up", "down", "up"]) {
      const r = step(s, obs);
      assert.equal(r.transition, null);
      s = r.state;
    }
  });

  it("stays deduped while down; recovery needs 2 consecutive ups", () => {
    let s = step(null, "up").state;
    s = step(s, "down").state;
    s = step(s, "down").state; // confirmed down
    let r = step(s, "down");
    assert.equal(r.transition, null);
    r = step(r.state, "up");
    assert.equal(r.transition, null);
    r = step(r.state, "down"); // flapped back
    assert.equal(r.transition, null);
    r = step(r.state, "up");
    assert.equal(r.transition, null);
    r = step(r.state, "up");
    assert.equal(r.transition, "up");
  });

  it("site already down at start alerts after 2 down checks", () => {
    let r = step(null, "down");
    assert.equal(r.transition, null);
    r = step(r.state, "down");
    assert.equal(r.transition, "down");
  });

  it("down then up before baseline clears the pending down", () => {
    let r = step(null, "down");
    r = step(r.state, "up");
    assert.equal(r.state.confirmed, "up");
    r = step(r.state, "down");
    assert.equal(r.transition, null);
  });
});

function probeFetch(statusByUrl, resend = resendOk()) {
  return mockFetch([
    [isResend, resend],
    [
      (url) => PROBE_TARGETS.some((t) => t.url === url),
      (url) => new Response("", { status: statusByUrl[url] ?? 200 }),
    ],
  ]);
}

describe("runProbes end to end with mocked fetch/KV", () => {
  it("sends one DOWN after 2 failed runs and one UP after 2 recoveries", async () => {
    const env = testEnv();
    const down = Object.fromEntries(PROBE_TARGETS.map((t) => [t.url, 200]));
    down[PROBE_TARGETS[2].url] = 503;
    const original = globalThis.fetch;
    try {
      // baseline up
      globalThis.fetch = probeFetch({});
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });

      globalThis.fetch = probeFetch(down);
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });
      assert.equal(resendBodies(globalThis.fetch.calls).length, 0, "1st failure: no email");

      globalThis.fetch = probeFetch(down);
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });
      let bodies = resendBodies(globalThis.fetch.calls);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].subject, "[NPE] DOWN / monitor alert");
      assert.match(bodies[0].text, /Monitor: Estimate/);

      // still down: dedupe
      globalThis.fetch = probeFetch(down);
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });
      assert.equal(resendBodies(globalThis.fetch.calls).length, 0);

      // recovery: 2 ups
      globalThis.fetch = probeFetch({});
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });
      assert.equal(resendBodies(globalThis.fetch.calls).length, 0);
      globalThis.fetch = probeFetch({});
      await runProbes(env, { sendTransition: (k, t, i) => sendVia(env, k, t, i) });
      bodies = resendBodies(globalThis.fetch.calls);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].subject, "[NPE] UP / monitor recovered");

      const stored = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}estimate`));
      assert.equal(stored.confirmed, "up");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("network error / timeout counts as down", async () => {
    const env = testEnv();
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch([
      [isResend, resendOk()],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => { throw new Error("timeout"); }],
    ]);
    try {
      await runProbes(env, { sendTransition: async () => ({ ok: true }) });
      await runProbes(env, { sendTransition: async () => ({ ok: true }) });
      const st = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}contact`));
      assert.equal(st.confirmed, "down");
      assert.equal(st.lastHttpStatus, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not advance state if the alert e-mail fails (retries next run)", async () => {
    const env = testEnv();
    let allowSend = false;
    let calls = 0;
    const send = async (_kind, target) => {
      if (target.slug === "services") calls += 1;
      return { ok: allowSend };
    };
    const original = globalThis.fetch;
    globalThis.fetch = probeFetch(Object.fromEntries(PROBE_TARGETS.map((t) => [t.url, 500])));
    try {
      await runProbes(env, { sendTransition: send });
      await runProbes(env, { sendTransition: send }); // confirms down, send fails
      let st = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}services`));
      assert.equal(st.confirmed, null);
      allowSend = true;
      await runProbes(env, { sendTransition: send }); // retries, send ok
      st = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}services`));
      assert.equal(st.confirmed, "down");
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = original;
    }
  });
});

// Use the worker's own sender through the scheduled path for realism.
import { composeMonitorTransitionBody } from "../src/index.js";
async function sendVia(env, kind, target, info) {
  // replicate scheduled wiring: subject + body via Resend
  const { RESEND } = { RESEND: true };
  void RESEND;
  const subject = monitorSubject(kind);
  const text = composeMonitorTransitionBody(kind, target, info);
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subject, text }),
  });
  return { ok: res.ok };
}

describe("Scheduled dispatch", () => {
  it("runs security only when the UTC minute is a multiple of 15", () => {
    assert.deepEqual(scheduledSlots(Date.UTC(2026, 11, 4, 12, 0)), { probes: true, security: true });
    assert.deepEqual(scheduledSlots(Date.UTC(2026, 11, 4, 12, 5)), { probes: true, security: false });
    assert.deepEqual(scheduledSlots(Date.UTC(2026, 11, 4, 12, 15)), { probes: true, security: true });
    assert.deepEqual(scheduledSlots(Date.UTC(2026, 11, 4, 12, 45)), { probes: true, security: true });
  });

  it("scheduled handler probes all 5 sites", async () => {
    const env = testEnv();
    const original = globalThis.fetch;
    const fm = probeFetch({});
    globalThis.fetch = fm;
    const pending = [];
    try {
      await worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime: Date.UTC(2026, 11, 4, 12, 5) },
        env,
        { waitUntil: (p) => pending.push(p) },
      );
      await Promise.all(pending);
    } finally {
      globalThis.fetch = original;
    }
    const probed = fm.calls.filter((c) => PROBE_TARGETS.some((t) => t.url === c.url));
    assert.equal(probed.length, 5);
    assert.equal(resendBodies(fm.calls).length, 0);
  });
});
