import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import worker, { mailConfigFromEnv } from "../src/index.js";
import { FAKE, isResend, jsonResponse, mockFetch, testEnv } from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";
const AUTH = { Authorization: `Bearer ${FAKE.relay}` };
const ALERT_LIST = ["ops@example.com", "alerts@example.com"];
const DIGEST_LIST = ["digest-only@example.com"];

const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realLog = console.log;
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  console.log = realLog;
});

function capture() {
  const lines = [];
  console.warn = (l) => lines.push(String(l));
  console.log = (l) => lines.push(String(l));
  return lines;
}

async function call(path, { method = "POST", body = "", env = testEnv() } = {}) {
  const fetchMock = mockFetch([[isResend, () => jsonResponse({ id: "prov-id" })]]);
  globalThis.fetch = fetchMock;
  const res = await worker.fetch(new Request(`${BASE}${path}`, { method, headers: AUTH, body: method === "GET" ? undefined : body }), env);
  const sent = fetchMock.calls.filter((c) => isResend(c.url, c.init)).map((c) => JSON.parse(c.init.body));
  return { status: res.status, text: await res.text(), sent };
}

describe("mailConfigFromEnv separates channels", () => {
  it("alert reads ALERT_TO only; digest reads DIGEST_TO only", () => {
    const env = testEnv();
    assert.deepEqual(mailConfigFromEnv(env, "alert").to, ALERT_LIST);
    assert.deepEqual(mailConfigFromEnv(env, "digest").to, DIGEST_LIST);
    assert.deepEqual(mailConfigFromEnv(env).to, ALERT_LIST);
  });
  it("no fallback in either direction and no default address", () => {
    assert.deepEqual(mailConfigFromEnv(testEnv({ ALERT_TO: undefined }), "alert").to, []);
    assert.deepEqual(mailConfigFromEnv(testEnv({ DIGEST_TO: undefined }), "digest").to, []);
    assert.deepEqual(mailConfigFromEnv({}, "alert").to, []);
    assert.deepEqual(mailConfigFromEnv({}, "digest").to, []);
    assert.deepEqual(mailConfigFromEnv(testEnv(), "unknown").to, []);
  });
});

describe("alerts never use DIGEST_TO", () => {
  for (const kind of ["down", "up", "security"]) {
    it(`/test-alert ${kind} goes to ALERT_TO`, async () => {
      const r = await call("/test-alert", { body: JSON.stringify({ kind }) });
      assert.equal(r.status, 200);
      assert.equal(r.sent.length, 1);
      assert.deepEqual(r.sent[0].to, ALERT_LIST);
      assert.ok(!r.sent[0].to.includes(DIGEST_LIST[0]));
    });
  }
  for (const path of ["/", "/ingest"]) {
    it(`POST ${path} alert goes to ALERT_TO`, async () => {
      const r = await call(path, { body: "Monitor DOWN" });
      assert.deepEqual(r.sent[0].to, ALERT_LIST);
    });
  }
  it("POST /email goes to ALERT_TO", async () => {
    const r = await call("/email", { body: JSON.stringify({ text: "down" }) });
    assert.deepEqual(r.sent[0].to, ALERT_LIST);
  });
  it("alerts still go to ALERT_TO when DIGEST_TO is unset", async () => {
    const r = await call("/test-alert", { body: JSON.stringify({ kind: "down" }), env: testEnv({ DIGEST_TO: undefined }) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.sent[0].to, ALERT_LIST);
  });
});

describe("Daily status uses DIGEST_TO only", () => {
  it("POST /digest goes to DIGEST_TO, never ALERT_TO", async () => {
    const r = await call("/digest");
    assert.equal(r.status, 200);
    assert.deepEqual(r.sent[0].to, DIGEST_LIST);
    assert.ok(!r.sent[0].to.some((a) => ALERT_LIST.includes(a)));
  });
  it("POST /digest without DIGEST_TO sends nothing (no fallback to ALERT_TO)", async () => {
    const lines = capture();
    const r = await call("/digest", { env: testEnv({ DIGEST_TO: undefined }) });
    assert.equal(r.status, 502);
    assert.equal(r.sent.length, 0);
    assert.ok(lines.some((l) => l.includes('"missing_recipient"')));
  });
});

describe("missing ALERT_TO fails closed", () => {
  for (const kind of ["down", "up", "security"]) {
    it(`/test-alert ${kind} without ALERT_TO sends nothing and logs only missing_recipient`, async () => {
      const lines = capture();
      const r = await call("/test-alert", { body: JSON.stringify({ kind }), env: testEnv({ ALERT_TO: undefined }) });
      assert.equal(r.status, 502);
      assert.equal(r.sent.length, 0);
      assert.deepEqual(JSON.parse(r.text), { ok: false, kind, test: true, provider: "resend" });
      const mine = lines.filter((l) => l.includes("missing_recipient"));
      assert.equal(mine.length, 1);
      assert.deepEqual(JSON.parse(mine[0]), { channel: "alert", event: "missing_recipient" });
    });
  }
  it("blank/whitespace ALERT_TO also fails closed even when DIGEST_TO is set", async () => {
    capture();
    const r = await call("/ingest", { body: "Monitor DOWN", env: testEnv({ ALERT_TO: "  , ", DIGEST_TO: DIGEST_LIST[0] }) });
    assert.equal(r.status, 502);
    assert.equal(r.sent.length, 0);
  });
  it("cron-driven probe transition without ALERT_TO sends nothing", async () => {
    capture();
    const env = testEnv({ ALERT_TO: undefined });
    const fetchMock = mockFetch([
      [isResend, () => jsonResponse({ id: "x" })],
      [() => true, () => new Response("err", { status: 500 })],
    ]);
    globalThis.fetch = fetchMock;
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 4, 12, 5), cron: "*/5 * * * *" }, env, {});
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 4, 12, 10), cron: "*/5 * * * *" }, env, {});
    assert.equal(fetchMock.calls.filter((c) => isResend(c.url, c.init)).length, 0);
  });
});

describe("/health exposes counts only", () => {
  it("returns counts, no addresses", async () => {
    const r = await call("/health", { method: "GET" });
    const b = JSON.parse(r.text);
    assert.equal(b.recipientCount, 2);
    assert.equal(b.digestRecipientCount, 1);
    assert.ok(!r.text.includes("@"));
  });
});
