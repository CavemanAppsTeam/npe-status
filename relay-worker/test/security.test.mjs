import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.js";
import {
  SECURITY_COOLDOWN_KEY,
  SECURITY_QUERY,
  aggregateFirewallEvents,
  aggregateHttpGroups,
  evaluateSecurityThresholds,
  runSecurityCheck,
  sanitizePath,
  securityConfig,
} from "../src/security.mjs";
import { FAKE, isGraphql, isResend, jsonResponse, mockFetch, resendBodies, resendOk, testEnv, graphqlFixture } from "./helpers.mjs";

const FW = [
  { action: "block", clientCountryName: "US", clientRequestPath: "/wp-login.php?redirect=/x" },
  { action: "block", clientCountryName: "BR", clientRequestPath: "/wp-login.php" },
  { action: "managed_challenge", clientCountryName: "US", clientRequestPath: "/admin" },
];
const BLOCKED = [
  { count: 7, dimensions: { edgeResponseStatus: 403, clientRequestPath: "/api/cms/login", clientCountryName: "US" } },
  { count: 3, dimensions: { edgeResponseStatus: 429, clientRequestPath: "/api/booking", clientCountryName: "BR" } },
];

const secEnv = (o = {}) =>
  testEnv({ CF_ANALYTICS_TOKEN: FAKE.cf, CF_ZONE_TAG: "zone-id-test", SECURITY_FIREWALL_EVENTS_THRESHOLD: "3", SECURITY_HTTP_403_429_THRESHOLD: "10", ...o });

const sender = (env) => async (_e, subject, text) => {
  const res = await fetch("https://api.resend.com/emails", { method: "POST", body: JSON.stringify({ subject, text }) });
  return { ok: res.ok };
};

describe("Security query shape", () => {
  it("uses documented datasets and fields", () => {
    for (const s of ["firewallEventsAdaptive(", "httpRequestsAdaptiveGroups(", "action", "clientCountryName", "clientRequestPath", "edgeResponseStatus", "count", "zoneTag: $zoneTag"]) {
      assert.ok(SECURITY_QUERY.includes(s), s);
    }
    assert.ok(!SECURITY_QUERY.includes("firewallEventsAdaptiveGroups"));
    assert.ok(!SECURITY_QUERY.includes("clientIP"));
    assert.ok(!SECURITY_QUERY.includes("clientRequestQuery"));
  });
});

describe("Aggregation (aggregates only)", () => {
  it("counts firewall events by action, path (query stripped), country", () => {
    const a = aggregateFirewallEvents(FW, 5);
    assert.equal(a.count, 3);
    assert.deepEqual(a.actions, [{ key: "block", count: 2 }, { key: "managed_challenge", count: 1 }]);
    assert.deepEqual(a.paths[0], { key: "/wp-login.php", count: 2 });
    assert.ok(!JSON.stringify(a).includes("redirect"));
  });

  it("sums http 403/429 groups", () => {
    const a = aggregateHttpGroups(BLOCKED, 5);
    assert.equal(a.count, 10);
    assert.deepEqual(a.statuses, [{ key: "403", count: 7 }, { key: "429", count: 3 }]);
  });

  it("sanitizes hostile paths", () => {
    assert.equal(sanitizePath("/a?b=c"), "/a");
    assert.equal(sanitizePath("/<script>\n"), "/<script>?");
    assert.equal(sanitizePath(""), "/");
  });

  it("thresholds", () => {
    const cfg = { firewallThreshold: 3, httpThreshold: 10 };
    assert.deepEqual(evaluateSecurityThresholds({ firewall: { count: 3 }, http: { count: 9 } }, cfg), { triggered: true, reasons: ["firewall-events"] });
    assert.deepEqual(evaluateSecurityThresholds({ firewall: { count: 2 }, http: { count: 9 } }, cfg), { triggered: false, reasons: [] });
  });

  it("placeholder zone tag is treated as unset", () => {
    assert.equal(securityConfig({ CF_ZONE_TAG: "REPLACE_WITH_NPE_ZONE_ID" }).zoneTag, "");
  });
});

describe("runSecurityCheck", () => {
  it("sends [NPE] SECURITY email on spike, then respects cooldown", async () => {
    const env = secEnv();
    const original = globalThis.fetch;
    const fm = mockFetch([
      [isResend, resendOk()],
      [isGraphql, () => jsonResponse(graphqlFixture({ firewall: FW, blocked: BLOCKED }))],
    ]);
    globalThis.fetch = fm;
    try {
      const now = new Date("2026-12-04T12:15:00Z");
      const r1 = await runSecurityCheck(env, { sendEmail: sender(env), now });
      assert.equal(r1.sent, true);
      const bodies = resendBodies(fm.calls);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].subject, "[NPE] SECURITY / firewall-events, http-403-429");
      assert.match(bodies[0].text, /Firewall events: 3/);
      assert.match(bodies[0].text, /HTTP 403\/429 responses: 10/);
      assert.ok(env.ALERTS.store.has(SECURITY_COOLDOWN_KEY));

      const gql = fm.calls.find((c) => isGraphql(c.url));
      assert.equal(gql.init.headers.Authorization, `Bearer ${FAKE.cf}`);
      const vars = JSON.parse(gql.init.body).variables;
      assert.equal(vars.end, "2026-12-04T12:15:00.000Z");
      assert.equal(vars.start, "2026-12-04T12:00:00.000Z");

      const r2 = await runSecurityCheck(env, { sendEmail: sender(env), now: new Date("2026-12-04T12:30:00Z") });
      assert.equal(r2.cooldown, true);
      assert.equal(resendBodies(fm.calls).length, 1);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("no email below thresholds", async () => {
    const env = secEnv({ SECURITY_FIREWALL_EVENTS_THRESHOLD: "50" });
    const original = globalThis.fetch;
    const fm = mockFetch([
      [isResend, resendOk()],
      [isGraphql, () => jsonResponse(graphqlFixture({ firewall: FW.slice(0, 1), blocked: [] }))],
    ]);
    globalThis.fetch = fm;
    try {
      const r = await runSecurityCheck(env, { sendEmail: sender(env) });
      assert.equal(r.triggered, false);
      assert.equal(resendBodies(fm.calls).length, 0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("skips without calling Cloudflare when token or zone is missing", async () => {
    for (const o of [{ CF_ANALYTICS_TOKEN: "" }, { CF_ZONE_TAG: "REPLACE_WITH_NPE_ZONE_ID" }]) {
      const env = secEnv(o);
      const original = globalThis.fetch;
      const fm = mockFetch([]);
      globalThis.fetch = fm;
      try {
        const r = await runSecurityCheck(env, { sendEmail: sender(env) });
        assert.equal(r.ran, false);
        assert.equal(fm.calls.length, 0);
      } finally {
        globalThis.fetch = original;
      }
    }
  });

  it("GraphQL errors -> generic reason, no provider text leaked", async () => {
    const env = secEnv();
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch([[isGraphql, () => jsonResponse({ data: null, errors: [{ message: "secret-ish detail" }] })]]);
    try {
      const r = await runSecurityCheck(env, { sendEmail: sender(env) });
      assert.deepEqual(r, { ran: false, reason: "graphql-error" });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("POST /test-alert (manual '(test)' emails)", () => {
  const BASE = "https://relay.example.workers.dev";
  async function post(kind, headers = { Authorization: `Bearer ${FAKE.relay}` }) {
    const original = globalThis.fetch;
    const fm = mockFetch([[isResend, resendOk()]]);
    globalThis.fetch = fm;
    try {
      const res = await worker.fetch(
        new Request(`${BASE}/test-alert`, { method: "POST", headers, body: JSON.stringify({ kind }) }),
        secEnv(),
      );
      return { status: res.status, body: await res.json(), bodies: resendBodies(fm.calls), calls: fm.calls };
    } finally {
      globalThis.fetch = original;
    }
  }

  it("sends DOWN (test)", async () => {
    const r = await post("down");
    assert.equal(r.status, 200);
    assert.equal(r.bodies[0].subject, "[NPE] DOWN / monitor alert (test)");
    assert.match(r.bodies[0].text, /^TEST:/);
  });

  it("sends UP (test)", async () => {
    const r = await post("up");
    assert.equal(r.bodies[0].subject, "[NPE] UP / monitor recovered (test)");
  });

  it("sends SECURITY (test) with synthetic data and no GraphQL call", async () => {
    const r = await post("security");
    assert.equal(r.bodies[0].subject, "[NPE] SECURITY / firewall-events, http-403-429 (test)");
    assert.match(r.bodies[0].text, /TEST: synthetic data/);
    assert.equal(r.calls.filter((c) => isGraphql(c.url)).length, 0);
  });

  it("NEGATIVE: requires Bearer; ?token= rejected", async () => {
    const r = await post("down", {});
    assert.equal(r.status, 401);
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch([[isResend, resendOk()]]);
    try {
      const res = await worker.fetch(new Request(`${BASE}/test-alert?token=${FAKE.relay}`, { method: "POST", body: "{}" }), secEnv());
      assert.equal(res.status, 401);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("rejects unknown kind", async () => {
    const r = await post("digest");
    assert.equal(r.status, 400);
  });
});
