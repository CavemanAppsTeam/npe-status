import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.js";
import { PROBE_TARGETS } from "../src/probes.mjs";
import { safeFields, scrubString } from "../src/safe-log.mjs";
import {
  FAKE,
  captureConsole,
  isGraphql,
  isResend,
  jsonResponse,
  mockFetch,
  testEnv,
  graphqlFixture,
} from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";

function assertClean(lines) {
  const all = lines.join("\n");
  assert.ok(!/\?[^\s"\]]/.test(all.replace(/\?\[redacted\]/g, "")), `query string in logs: ${all}`);
  assert.ok(!/bearer\s+(?!\[redacted\])/i.test(all), `bearer in logs: ${all}`);
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(all), `email in logs: ${all}`);
  for (const secret of [FAKE.relay, FAKE.resend, FAKE.cf]) {
    assert.ok(!all.includes(secret), "secret value in logs");
  }
  assert.ok(!all.includes("provider-internal-detail"), "provider response in logs");
}

describe("scrubString", () => {
  it("redacts query, token param, bearer and e-mails", () => {
    const s = scrubString(`GET https://x.example/?token=abc Authorization: Bearer zzz to ops@example.com`);
    assert.ok(!s.includes("abc"));
    assert.ok(!s.includes("zzz"));
    assert.ok(!s.includes("ops@example.com"));
  });

  it("drops non-allowlisted fields", () => {
    assert.deepEqual(safeFields({ url: "https://x/?token=1", authorization: "Bearer x", slug: "a" }), { slug: "a" });
  });
});

describe("Console output never leaks sensitive data", () => {
  it("ingest with ?token=, provider error containing details", async () => {
    const cap = captureConsole();
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch([
      [isResend, () => jsonResponse({ message: "provider-internal-detail ops@example.com" }, 500)],
    ]);
    try {
      await worker.fetch(
        new Request(`${BASE}/ingest?token=${FAKE.relay}`, { method: "POST", body: "down" }),
        testEnv(),
      );
      await worker.fetch(
        new Request(`${BASE}/ingest`, {
          method: "POST",
          headers: { Authorization: `Bearer ${FAKE.relay}` },
          body: "down",
        }),
        testEnv(),
      );
    } finally {
      globalThis.fetch = original;
      cap.restore();
    }
    assertClean(cap.lines);
  });

  it("scheduled probes + security with failures", async () => {
    const cap = captureConsole();
    const original = globalThis.fetch;
    globalThis.fetch = mockFetch([
      [isResend, () => jsonResponse({ message: "provider-internal-detail" }, 500)],
      [isGraphql, () => jsonResponse(graphqlFixture({
        firewall: Array.from({ length: 60 }, () => ({ action: "block", clientCountryName: "US", clientRequestPath: "/x?y=ops@example.com" })),
        blocked: [],
      }))],
      [(url) => PROBE_TARGETS.some((t) => t.url === url), () => new Response("", { status: 503 })],
    ]);
    const env = testEnv({ CF_ANALYTICS_TOKEN: FAKE.cf, CF_ZONE_TAG: "zone-id-test", SECURITY_FIREWALL_EVENTS_THRESHOLD: "10" });
    try {
      for (const minute of [0, 5, 15]) {
        await worker.scheduled(
          { cron: "*/5 * * * *", scheduledTime: Date.UTC(2026, 11, 4, 12, minute) },
          env,
          { waitUntil() {} },
        );
      }
    } finally {
      globalThis.fetch = original;
      cap.restore();
    }
    assert.ok(cap.lines.length > 0, "expected some structured logs");
    assertClean(cap.lines);
    assert.ok(!cap.lines.join("\n").includes("y=ops"), "path query leaked");
  });
});
