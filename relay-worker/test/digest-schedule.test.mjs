import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.js";
import { FAKE, isResend, mockFetch, resendBodies, resendOk, testEnv } from "./helpers.mjs";

// Cron is "0 12,17,22 * * *" (3 runs/day). The digest must go out exactly once
// per Seattle day in both PST (17 UTC = 09:00) and PDT (17 UTC = 10:00).
const CRON = "0 12,17,22 * * *";

async function day(y, m, d) {
  const env = testEnv();
  const original = globalThis.fetch;
  globalThis.fetch = mockFetch([
    [isResend, resendOk()],
    [() => true, () => new Response("{}", { status: 200 })],
  ]);
  const digestsAfter = [];
  try {
    for (const h of [12, 17, 22]) {
      await worker.scheduled({ scheduledTime: Date.UTC(y, m, d, h, 0), cron: CRON }, env, {});
      const n = resendBodies(globalThis.fetch.calls).filter((b) => [].concat(b.to).includes(FAKE.digestTo)).length;
      digestsAfter.push(n);
    }
  } finally {
    globalThis.fetch = original;
  }
  return digestsAfter;
}

describe("Daily digest with 3 runs/day", () => {
  it("PST (December): none at 12 UTC, one at 17 UTC, no resend at 22 UTC", async () => {
    assert.deepEqual(await day(2026, 11, 7), [0, 1, 1]);
  });
  it("PDT (July): 17 UTC is 10:00 Seattle and still sends once", async () => {
    assert.deepEqual(await day(2026, 6, 7), [0, 1, 1]);
  });
});
