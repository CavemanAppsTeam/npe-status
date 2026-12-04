import assert from "node:assert/strict";
import { describe, it } from "node:test";
import worker from "../src/index.js";
import { FAKE, isResend, jsonResponse, mockFetch, testEnv } from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";
const AUTH = { Authorization: `Bearer ${FAKE.relay}` };

// Provider response deliberately contains addresses and an error message.
const PROVIDER_OK = { id: "prov-id-1", from: "alerts@example.com", to: ["ops@example.com"] };
const PROVIDER_ERR = { statusCode: 422, message: "Invalid `to` field: ops@example.com", name: "validation_error" };

async function post(path, resendHandler, body = "Monitor DOWN") {
  const original = globalThis.fetch;
  const fetchMock = mockFetch([[isResend, resendHandler]]);
  globalThis.fetch = fetchMock;
  try {
    const res = await worker.fetch(new Request(`${BASE}${path}`, { method: "POST", headers: AUTH, body }), testEnv());
    return { status: res.status, text: await res.text() };
  } finally {
    globalThis.fetch = original;
  }
}

describe("HTTP responses expose only {ok,id,provider} (M1)", () => {
  for (const path of ["/", "/ingest"]) {
    it(`POST ${path} success returns exactly ok,id,provider`, async () => {
      const r = await post(path, () => jsonResponse(PROVIDER_OK));
      const body = JSON.parse(r.text);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(body).sort(), ["id", "ok", "provider"]);
      assert.equal(body.ok, true);
      assert.equal(body.provider, "resend");
      assert.ok(!r.text.includes("@example.com"));
      assert.ok(!r.text.includes("prov-id-1"));
    });
  }

  it("POST /ingest provider failure returns 502 with ok:false and no provider detail", async () => {
    const r = await post("/ingest", () => jsonResponse(PROVIDER_ERR, 422));
    const body = JSON.parse(r.text);
    assert.equal(r.status, 502);
    assert.deepEqual(Object.keys(body).sort(), ["id", "ok", "provider"]);
    assert.equal(body.ok, false);
    assert.ok(!r.text.includes("Invalid"));
    assert.ok(!r.text.includes("@example.com"));
  });

  it("POST /email returns only ok,provider", async () => {
    const r = await post("/email", () => jsonResponse(PROVIDER_OK), JSON.stringify({ text: "down" }));
    assert.deepEqual(Object.keys(JSON.parse(r.text)).sort(), ["ok", "provider"]);
    assert.ok(!r.text.includes("@example.com"));
  });

  it("POST /digest returns only ok,provider", async () => {
    const r = await post("/digest", () => jsonResponse(PROVIDER_OK), "");
    assert.deepEqual(Object.keys(JSON.parse(r.text)).sort(), ["ok", "provider"]);
    assert.ok(!r.text.includes("@example.com"));
  });
});
