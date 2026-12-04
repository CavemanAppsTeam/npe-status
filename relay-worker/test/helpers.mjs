// Test doubles. No network: globalThis.fetch is replaced per test.
export const FAKE = {
  relay: "relay-test-token-0123456789abcdef",
  resend: "resend-test-key-not-real",
  cf: "cf-analytics-test-token-not-real",
  to: "ops@example.com,alerts@example.com",
  digestTo: "digest-only@example.com",
  from: "alerts@example.com",
};

export function memoryKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      };
    },
  };
}

export function testEnv(overrides = {}) {
  return {
    ALERTS: memoryKV(),
    UPTIME_RELAY_TOKEN: FAKE.relay,
    RESEND_API_KEY: FAKE.resend,
    ALERT_TO: FAKE.to,
    DIGEST_TO: FAKE.digestTo,
    RESEND_FROM: FAKE.from,
    RESEND_FROM_NAME: "NPE Status",
    ...overrides,
  };
}

/**
 * Mock fetch router. routes: array of [predicate(url, init) => bool, handler(url, init) => Response|Promise]
 * Records every call (url string only is kept for assertions).
 */
export function mockFetch(routes) {
  const calls = [];
  const fn = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, init });
    for (const [pred, handler] of routes) {
      if (pred(url, init)) return handler(url, init);
    }
    throw new Error("unexpected fetch in test");
  };
  fn.calls = calls;
  return fn;
}

export const isResend = (url) => url.startsWith("https://api.resend.com/");
export const isGraphql = (url) => url.startsWith("https://api.cloudflare.com/client/v4/graphql");

export function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Capture console output (log/info/warn/error/debug). */
export function captureConsole() {
  const lines = [];
  const originals = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    originals[level] = console[level];
    console[level] = (...args) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
  }
  return {
    lines,
    restore() {
      for (const [level, fn] of Object.entries(originals)) console[level] = fn;
    },
  };
}

export function resendOk(id = "resend-msg-id-1") {
  return () => jsonResponse({ id });
}

/** Collect the JSON bodies POSTed to Resend. */
export function resendBodies(calls) {
  return calls
    .filter((c) => isResend(c.url))
    .map((c) => JSON.parse(String(c.init.body)));
}

// Fixture shaped like the documented GraphQL response (mocked, not from production).
export function graphqlFixture({ firewall = [], blocked = [] } = {}) {
  return { data: { viewer: { zones: [{ firewallEventsAdaptive: firewall, blocked }] } }, errors: null };
}

