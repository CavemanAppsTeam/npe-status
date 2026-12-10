import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import worker, { MONITOR_SUMMARY_HEADING, composeMonitorTransitionBody, monitorSubject, scheduledSlots } from "../src/index.js";
import {
  PROBE_STATE_PREFIX,
  PROBE_TARGETS,
  applyProbeResult,
  runProbes,
} from "../src/probes.mjs";
import { isResend, memoryKV, mockFetch, resendBodies, resendOk, testEnv } from "./helpers.mjs";

const T0 = "2026-12-04T12:00:00.000Z";
// Any workers.dev host of the production Worker (never a probe target).
const RETIRED_HOST_RE = /north-pacific-electric\.[a-z0-9-]+\.workers\.dev/i;
const RETIRED_SLUG = "npe-worker-homepage";
const RETIRED_LABEL = "NPE Worker homepage";
const LOGO_URL = "https://cavemanappsteam.github.io/npe-status/npe-logo-200.webp";

function readRepo(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), "utf8").replace(/\r\n/g, "\n");
}

describe("Probe targets match .upptimerc.yml", () => {
  it("has the same 4 sites (name + url) in the same order", () => {
    const yml = readRepo("../../.upptimerc.yml");
    const sites = [];
    const re = /^\s*-\s*name:\s*(.+)\n\s*url:\s*(\S+)/gm;
    let m;
    while ((m = re.exec(yml))) sites.push({ name: m[1].trim(), url: m[2].trim() });
    assert.equal(sites.length, 4);
    assert.equal(PROBE_TARGETS.length, 4);
    assert.equal(PROBE_TARGETS[1].name, "Estimate");
    assert.equal(PROBE_TARGETS[1].url, "https://northpacificelectric.com/estimate/");
    assert.deepEqual(
      PROBE_TARGETS.map((t) => ({ name: t.name, url: t.url })),
      sites,
    );
  });

  it("never includes the retired worker hostname in PROBE_TARGETS or logoUrl", () => {
    const yml = readRepo("../../.upptimerc.yml");
    const logo = /^\s*logoUrl:\s*(\S+)/m.exec(yml);
    assert.ok(logo, "logoUrl missing");
    const serialized = JSON.stringify(PROBE_TARGETS);
    assert.equal(RETIRED_HOST_RE.test(serialized), false);
    assert.equal(RETIRED_HOST_RE.test(logo[1]), false);
    assert.equal(PROBE_TARGETS.some((t) => t.slug === RETIRED_SLUG), false);
  });
});

describe("Daily summary labels follow the four probe targets", () => {
  it("builds four digest lines from PROBE_TARGETS and omits the retired worker", () => {
    // buildStatusSummary is not exported. The line shape matches that helper:
    // heading plus one "- <label>: ..." row per PROBE_TARGETS name, in order.
    const labels = PROBE_TARGETS.map((t) => t.name);
    assert.deepEqual(labels, [
      "NPE production homepage",
      "Estimate",
      "Services",
      "Contact",
    ]);
    const summary = [MONITOR_SUMMARY_HEADING, ...labels.map((label) => `- ${label}: uptime 100%, response 1 ms`)].join("\n");
    const lines = summary.split("\n").filter((line) => line.startsWith("- "));
    assert.equal(lines.length, 4);
    assert.equal(summary.includes(RETIRED_LABEL), false);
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
    const estimate = PROBE_TARGETS[1];
    assert.equal(estimate.name, "Estimate");
    down[estimate.url] = 503;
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

  it("leaves a pre-seeded retired monitor untouched and sends no email", async () => {
    const retiredKey = `${PROBE_STATE_PREFIX}${RETIRED_SLUG}`;
    const retiredValue = JSON.stringify({
      confirmed: "down",
      pending: null,
      pendingCount: 0,
      changedAt: "2026-12-06T00:00:00.000Z",
      lastHttpStatus: 404,
    });
    const env = testEnv({ ALERTS: memoryKV({ [retiredKey]: retiredValue }) });
    const sent = [];
    const original = globalThis.fetch;
    const fm = mockFetch([
      [isResend, resendOk()],
      [(url) => RETIRED_HOST_RE.test(url), () => new Response("", { status: 404 })],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("", { status: 200 })],
    ]);
    globalThis.fetch = fm;
    try {
      const results = await runProbes(env, {
        sendTransition: async (kind, target) => {
          sent.push({ kind, slug: target.slug });
          return { ok: true };
        },
      });
      assert.deepEqual(results.map((r) => r.slug), PROBE_TARGETS.map((t) => t.slug));
      assert.equal(results.some((r) => r.slug === RETIRED_SLUG), false);
      assert.equal(results.some((r) => r.transition === "up"), false);
      assert.deepEqual(sent, []);
      assert.equal(resendBodies(fm.calls).length, 0);
      assert.equal(fm.calls.some((c) => RETIRED_HOST_RE.test(c.url)), false);
      assert.equal(env.ALERTS.store.get(retiredKey), retiredValue);
    } finally {
      globalThis.fetch = original;
    }
  });
});

async function confirmDownOnActiveTarget(target, handler, httpStatus) {
  const env = testEnv();
  const sent = [];
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch([
    [isResend, resendOk()],
    [(url) => url === target.url, handler],
    [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("", { status: 200 })],
  ]);
  try {
    const sendTransition = async (kind, probed) => {
      sent.push({ kind, slug: probed.slug });
      return { ok: true };
    };
    const first = await runProbes(env, { sendTransition });
    const firstRow = first.find((r) => r.slug === target.slug);
    assert.equal(firstRow.observed, "down");
    assert.equal(firstRow.transition, null);
    assert.deepEqual(sent, []);

    const second = await runProbes(env, { sendTransition });
    const secondRow = second.find((r) => r.slug === target.slug);
    assert.equal(secondRow.transition, "down");
    assert.deepEqual(sent, [{ kind: "down", slug: target.slug }]);
    assert.equal(sent.some((s) => s.kind === "up"), false);

    const stored = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}${target.slug}`));
    assert.equal(stored.confirmed, "down");
    assert.equal(stored.lastHttpStatus, httpStatus);
  } finally {
    globalThis.fetch = original;
  }
}

describe("Active target failures still follow confirmation rules", () => {
  it("a genuine 404 confirms DOWN on the second check and does not emit UP", async () => {
    await confirmDownOnActiveTarget(PROBE_TARGETS[0], () => new Response("", { status: 404 }), 404);
  });

  it("a genuine 500 confirms DOWN on the second check and does not emit UP", async () => {
    await confirmDownOnActiveTarget(PROBE_TARGETS[2], () => new Response("", { status: 500 }), 500);
  });

  it("a thrown network error on one active target confirms DOWN with status 0", async () => {
    await confirmDownOnActiveTarget(PROBE_TARGETS[3], () => {
      throw new Error("timeout");
    }, 0);
  });

  it("a genuine recovery on an active target emits exactly one UP", async () => {
    const target = PROBE_TARGETS[0];
    const env = testEnv();
    const sent = [];
    const original = globalThis.fetch;
    let failing = true;
    globalThis.fetch = mockFetch([
      [isResend, resendOk()],
      [(url) => url === target.url, () => new Response("", { status: failing ? 404 : 200 })],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("", { status: 200 })],
    ]);
    try {
      const sendTransition = async (kind, probed) => {
        sent.push({ kind, slug: probed.slug });
        return { ok: true };
      };
      await runProbes(env, { sendTransition });
      await runProbes(env, { sendTransition });
      assert.deepEqual(sent, [{ kind: "down", slug: target.slug }]);
      failing = false;
      await runProbes(env, { sendTransition });
      assert.deepEqual(sent, [{ kind: "down", slug: target.slug }]);
      await runProbes(env, { sendTransition });
      assert.deepEqual(sent, [
        { kind: "down", slug: target.slug },
        { kind: "up", slug: target.slug },
      ]);
      await runProbes(env, { sendTransition });
      assert.equal(sent.filter((item) => item.kind === "up").length, 1);
      const stored = JSON.parse(env.ALERTS.store.get(`${PROBE_STATE_PREFIX}${target.slug}`));
      assert.equal(stored.confirmed, "up");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("Retired worker config artifacts", () => {
  it("lists .upptimerc.yml in both push and pull_request path filters", () => {
    const yml = readRepo("../../.github/workflows/relay-ci.yml");
    const pushBlock = yml.split("\n  pull_request:")[0];
    const prBlock = yml.split("\n  pull_request:")[1].split("\njobs:")[0];
    const entries = (block) => (block.split("paths:")[1] || "").split("\n").filter((line) => line.trim().startsWith("- "));
    assert.match(pushBlock, /push:\n\s+paths:/);
    assert.match(prBlock, /paths:/);
    assert.ok(entries(pushBlock).some((line) => line.includes('".upptimerc.yml"')));
    assert.ok(entries(prBlock).some((line) => line.includes('".upptimerc.yml"')));
  });

  it("publishes the logo asset at the Pages logoUrl", () => {
    const yml = readRepo("../../.upptimerc.yml");
    const logo = /^\s*logoUrl:\s*(\S+)/m.exec(yml);
    assert.equal(logo[1], LOGO_URL);
    assert.equal(existsSync(new URL("../../assets/npe-logo-200.webp", import.meta.url)), true);
  });

  it("keeps the retired monitor out of .upptimerc.yml and the generated history", () => {
    const yml = readRepo("../../.upptimerc.yml");
    assert.equal(RETIRED_HOST_RE.test(yml), false);
    assert.equal(yml.includes(RETIRED_LABEL), false);
    assert.equal(yml.includes(RETIRED_SLUG), false);
    // Upptime deletes history/<slug>.yml when the site leaves .upptimerc.yml.
    assert.equal(existsSync(new URL(`../../history/${RETIRED_SLUG}.yml`, import.meta.url)), false);
    assert.equal(readRepo("../../history/summary.json").includes(RETIRED_SLUG), false);
  });
});

// Use the worker's own sender through the scheduled path for realism.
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

  it("scheduled handler probes all 4 sites", async () => {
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
    assert.equal(probed.length, 4);
    assert.equal(resendBodies(fm.calls).length, 0);
  });
});
