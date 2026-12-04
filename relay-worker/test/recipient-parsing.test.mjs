import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import worker, { isValidRecipient, mailConfigFromEnv, parseRecipients } from "../src/index.js";
import { FAKE, isResend, jsonResponse, mockFetch, testEnv } from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";
const AUTH = { Authorization: `Bearer ${FAKE.relay}` };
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

describe("parseRecipients cleans console debris", () => {
  const cases = [
    ["BOM", "\uFEFFa@example.com", ["a@example.com"]],
    ["CRLF", "a@example.com\r\n", ["a@example.com"]],
    ["LF inside list", "a@example.com,\nb@example.com", ["a@example.com", "b@example.com"]],
    ["double quotes", '"a@example.com"', ["a@example.com"]],
    ["single quotes", "'a@example.com'", ["a@example.com"]],
    ["quotes around whole list", '"a@example.com,b@example.com"', ["a@example.com", "b@example.com"]],
    ["zero-width and NBSP", "\u200Ba@example.com\u00A0", ["a@example.com"]],
    ["BOM + quotes + CRLF", '\uFEFF"a@example.com"\r\n', ["a@example.com"]],
    ["display name", "Ops Team <a@example.com>", ["Ops Team <a@example.com>"]],
  ];
  for (const [name, raw, want] of cases) {
    it(name, () => assert.deepEqual(parseRecipients(raw), { valid: want, invalidCount: 0 }));
  }
});

describe("parseRecipients validates every item", () => {
  it("semicolon is not a separator -> invalid", () => {
    assert.deepEqual(parseRecipients("a@example.com;b@example.com"), { valid: [], invalidCount: 1 });
  });
  it("invalid items are counted, never kept", () => {
    for (const bad of ["a@@example.com", "a@example", "a..b@example.com", "plain text", "<a@example.com", "Name <a@example.com> extra", 'Na"me <a@example.com>']) {
      assert.deepEqual(parseRecipients(bad), { valid: [], invalidCount: 1 }, bad);
      assert.equal(isValidRecipient(bad), false, bad);
    }
  });
  it("mixed list keeps only the valid ones", () => {
    assert.deepEqual(parseRecipients(" a@example.com , nope, b@example.com;c@example.com ,"), {
      valid: ["a@example.com"],
      invalidCount: 2,
    });
    assert.deepEqual(parseRecipients("a@example.com, x , b@example.com"), { valid: ["a@example.com", "b@example.com"], invalidCount: 1 });
  });
  it("empty / missing", () => {
    for (const v of [undefined, null, "", "  ", ",", '""', "\uFEFF\r\n"]) {
      assert.deepEqual(parseRecipients(v), { valid: [], invalidCount: 0 });
    }
  });
  it("same parser for both channels", () => {
    const env = { ALERT_TO: '\uFEFF"a@example.com"\r\n', DIGEST_TO: "b@example.com, junk" };
    assert.deepEqual(mailConfigFromEnv(env, "alert").to, ["a@example.com"]);
    assert.deepEqual(mailConfigFromEnv(env, "digest").to, ["b@example.com"]);
    assert.equal(mailConfigFromEnv(env, "digest").invalidCount, 1);
  });
});

async function testAlert(env) {
  const fetchMock = mockFetch([[isResend, () => jsonResponse({ id: "x" })]]);
  globalThis.fetch = fetchMock;
  const res = await worker.fetch(new Request(`${BASE}/test-alert`, { method: "POST", headers: AUTH, body: JSON.stringify({ kind: "down" }) }), env);
  const sent = fetchMock.calls.filter((c) => isResend(c.url, c.init)).map((c) => JSON.parse(c.init.body));
  return { status: res.status, sent };
}

describe("sending with dirty secrets", () => {
  it("BOM/quotes/CRLF value is cleaned before reaching Resend", async () => {
    capture();
    const r = await testAlert(testEnv({ ALERT_TO: '\uFEFF"ops@example.com"\r\n' }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.sent[0].to, ["ops@example.com"]);
  });
  it("mixed list sends to valid ones and logs invalid_recipient with channel+count only", async () => {
    const lines = capture();
    const r = await testAlert(testEnv({ ALERT_TO: "ops@example.com, secret-junk-value" }));
    assert.equal(r.status, 200);
    assert.deepEqual(r.sent[0].to, ["ops@example.com"]);
    const inv = lines.filter((l) => l.includes("invalid_recipient"));
    assert.equal(inv.length, 1);
    assert.deepEqual(JSON.parse(inv[0]), { channel: "alert", count: 1, event: "invalid_recipient" });
    assert.ok(!lines.join("\n").includes("secret-junk-value"));
    assert.ok(!lines.join("\n").includes("ops@example.com"));
  });
  it("only invalid items -> nothing sent, fail closed", async () => {
    const lines = capture();
    const r = await testAlert(testEnv({ ALERT_TO: "a@example.com;b@example.com" }));
    assert.equal(r.status, 502);
    assert.equal(r.sent.length, 0);
    assert.ok(lines.some((l) => l.includes('"invalid_recipient"')));
    assert.ok(lines.some((l) => l.includes('"missing_recipient"')));
    assert.ok(!lines.join("\n").includes("@example.com"));
  });
});

describe("/health validity flags", () => {
  async function health(env) {
    const res = await worker.fetch(new Request(`${BASE}/health`), env);
    const text = await res.text();
    assert.ok(!text.includes("@"));
    return JSON.parse(text);
  }
  it("both valid", async () => {
    const b = await health(testEnv());
    assert.equal(b.alertToValid, true);
    assert.equal(b.digestToValid, true);
    assert.equal(b.recipientCount, 2);
    assert.equal(b.digestRecipientCount, 1);
  });
  it("any invalid item -> false, counts show only valid", async () => {
    const b = await health(testEnv({ ALERT_TO: "ops@example.com,bad", DIGEST_TO: "x;y" }));
    assert.equal(b.alertToValid, false);
    assert.equal(b.recipientCount, 1);
    assert.equal(b.digestToValid, false);
    assert.equal(b.digestRecipientCount, 0);
  });
  it("missing -> false", async () => {
    const b = await health(testEnv({ ALERT_TO: undefined, DIGEST_TO: "" }));
    assert.equal(b.alertToValid, false);
    assert.equal(b.digestToValid, false);
  });
});
