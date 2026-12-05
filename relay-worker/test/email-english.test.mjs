// Outbound e-mail copy: English only, Seattle-time labels, one line per monitor,
// and HTML escaping of every dynamic value. Everything renders locally with a
// mocked fetch: nothing is sent and no network is touched.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import worker, { composeEmailHtml, composeMonitorTransitionBody, escapeHtml, monitorSubject } from "../src/index.js";
import { PROBE_TARGETS } from "../src/probes.mjs";
import { composeSecurityBody, securityConfig, securitySubject, syntheticSecurityAggregates } from "../src/security.mjs";
import { formatSeattleLabeled, formatSeattleTime } from "../src/mail-time.mjs";
import { FAKE, isResend, jsonResponse, mockFetch, resendBodies, resendOk, testEnv } from "./helpers.mjs";

const BASE = "https://relay.example.workers.dev";
const AUTH = { Authorization: `Bearer ${FAKE.relay}` };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// Portuguese accents/cedilla plus common PT words an e-mail here could contain.
const PT_CHARS = /[áàâãäéèêíìîóòôõúùûçñÁÀÂÃÉÊÍÓÔÕÚÇ]/;
const PT_WORDS =
  /\b(p[aá]gina|inicial|estimativa|hor[aá]rio|queda|caiu|recuperado|servi[cç]os?|contato|alerta|falha|resumo|di[aá]rio|hoje|monitoramento|disponibilidade|resposta|erro|fora do ar|tempo de|desde|portugu[eê]s|ativo|acionado|janela|limites?|eventos|caminhos|pa[ií]ses|contagens|estimativas|seguran[cç]a|bloqueado|verificado|confirmado|consecutivas|sem resposta|desconhecido)\b/i;

function assertNoPortuguese(label, value) {
  const text = String(value);
  assert.ok(!PT_CHARS.test(text), `${label}: accented character found`);
  assert.ok(!PT_WORDS.test(text), `${label}: Portuguese word found: ${PT_WORDS.exec(text)?.[0]}`);
}

const GH_METRICS = {
  "npe-production-homepage": ["100%", "157 ms"],
  "npe-worker-homepage": ["100%", "235 ms"],
  estimate: ["100%", "104 ms"],
  services: ["100%", "86 ms"],
  contact: ["100%", "89 ms"],
};

function githubRoute(overrides = {}) {
  return [
    (url) => url.startsWith("https://api.github.com/"),
    (url) => {
      const m = /api\/([^/]+)\/(uptime|response-time)\.json/.exec(url);
      const [uptime, rt] = overrides[m[1]] || GH_METRICS[m[1]];
      return jsonResponse({ message: m[2] === "uptime" ? uptime : rt });
    },
  ];
}

async function render(path, { body = "", env = testEnv({ GITHUB_TOKEN: "gh-test-not-real" }), ghOverrides } = {}) {
  const fm = mockFetch([[isResend, resendOk()], githubRoute(ghOverrides)]);
  globalThis.fetch = fm;
  const res = await worker.fetch(new Request(`${BASE}${path}`, { method: "POST", headers: AUTH, body }), env);
  assert.equal(res.status, 200);
  const sent = resendBodies(fm.calls);
  assert.equal(sent.length, 1);
  return sent[0];
}

async function allEmailTypes() {
  return {
    daily: await render("/digest"),
    down: await render("/test-alert", { body: JSON.stringify({ kind: "down" }) }),
    up: await render("/test-alert", { body: JSON.stringify({ kind: "up" }) }),
    security: await render("/test-alert", { body: JSON.stringify({ kind: "security" }) }),
    generic: await render("/email", { body: JSON.stringify({ text: "ALERTA: site caiu — página inicial fora do ar" }) }),
    downReal: await render("/email", { body: JSON.stringify({ text: "Monitor DOWN" }) }),
    upReal: await render("/email", { body: JSON.stringify({ text: "recovered" }) }),
  };
}

describe("every e-mail type is English only", () => {
  it("subject, text and html contain no Portuguese characters or words", async () => {
    const mails = await allEmailTypes();
    for (const [type, mail] of Object.entries(mails)) {
      assertNoPortuguese(`${type} subject`, mail.subject);
      assertNoPortuguese(`${type} text`, mail.text);
      assertNoPortuguese(`${type} html`, mail.html);
    }
  });

  it("transition and security composers are English for real (non-test) alerts too", () => {
    const at = "2026-12-05T17:00:54Z";
    for (const kind of ["down", "up"]) {
      const target = PROBE_TARGETS[1];
      assertNoPortuguese(`${kind} subject`, monitorSubject(kind));
      assertNoPortuguese(`${kind} body`, composeMonitorTransitionBody(kind, target, { httpStatus: 0, confirmations: 1, at }));
    }
    const cfg = securityConfig({});
    const body = composeSecurityBody({
      agg: syntheticSecurityAggregates(),
      cfg,
      start: new Date("2026-12-05T17:00:00Z"),
      end: new Date("2026-12-05T17:15:00Z"),
      reasons: ["firewall-events"],
    });
    assertNoPortuguese("security body", body);
    assertNoPortuguese("security subject", securitySubject(["firewall-events"]));
  });

  it("the detector itself flags Portuguese (guards the guard)", () => {
    assert.throws(() => assertNoPortuguese("x", "Página inicial do Worker do NPE"));
    assert.throws(() => assertNoPortuguese("x", "Estimativa"));
    assert.throws(() => assertNoPortuguese("x", "site caiu"));
    assertNoPortuguese("x", "NPE Worker homepage: uptime 100%, response 235 ms");
  });
});

describe("Seattle time labels", () => {
  it("Daily intro and html say Seattle time", async () => {
    const { daily } = await allEmailTypes();
    assert.match(daily.text, /09:00 Seattle time/);
    assert.match(daily.html, /09:00 Seattle time/);
  });

  it("formats PST and PDT in English, in the Seattle zone", () => {
    assert.equal(formatSeattleTime("2026-12-05T17:00:54Z"), "Dec 5, 2026, 9:00 AM PST");
    assert.equal(formatSeattleTime("2026-07-04T17:00:00Z"), "Jul 4, 2026, 10:00 AM PDT");
    assert.equal(formatSeattleLabeled("2026-12-05T17:00:54Z"), "Dec 5, 2026, 9:00 AM PST (Seattle time)");
    assert.equal(formatSeattleTime("not a date"), "unknown time");
  });

  it("DOWN/UP 'Checked at' and SECURITY 'Window' are Seattle time, not raw UTC ISO", async () => {
    const body = composeMonitorTransitionBody("down", PROBE_TARGETS[0], { at: "2026-12-05T17:00:54Z" });
    assert.match(body, /^Checked at: Dec 5, 2026, 9:00 AM PST \(Seattle time\)$/m);
    assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:/.test(body));

    const sec = composeSecurityBody({
      agg: syntheticSecurityAggregates(),
      cfg: securityConfig({}),
      start: new Date("2026-12-05T17:00:00Z"),
      end: new Date("2026-12-05T17:15:00Z"),
      reasons: ["http-403-429"],
    });
    assert.match(sec, /^Window \(Seattle time\): Dec 5, 2026, 9:00 AM PST to Dec 5, 2026, 9:15 AM PST \(\d+ min\)$/m);
    assert.ok(!/\d{4}-\d{2}-\d{2}T\d{2}:/.test(sec));

    const { security } = await allEmailTypes();
    assert.match(security.text, /Window \(Seattle time\)/);
  });
});

describe("Daily: one line per monitor", () => {
  it("text has exactly one '- name: uptime X, response Y' line per monitor, in order", async () => {
    const { daily } = await render("/digest").then((daily) => ({ daily }));
    const lines = daily.text.split("\n");
    const monitorLines = lines.filter((l) => l.startsWith("- "));
    assert.deepEqual(
      monitorLines,
      [
        "- NPE production homepage: uptime 100%, response 157 ms",
        "- NPE Worker homepage: uptime 100%, response 235 ms",
        "- Estimate: uptime 100%, response 104 ms",
        "- Services: uptime 100%, response 86 ms",
        "- Contact: uptime 100%, response 89 ms",
      ],
    );
    // "NPE Worker homepage" and "Estimate" never share a line.
    assert.ok(!lines.some((l) => l.includes("NPE Worker homepage") && l.includes("Estimate")));
    assert.ok(!daily.text.includes("\r"));
  });

  it("html renders each monitor in its own block element, whole and uncut", async () => {
    const daily = await render("/digest");
    const blocks = [...daily.html.matchAll(/<div>([^<]*)<\/div>/g)].map((m) => m[1]);
    const monitorBlocks = blocks.filter((b) => b.startsWith("- "));
    assert.equal(monitorBlocks.length, 5);
    assert.equal(monitorBlocks[1], "- NPE Worker homepage: uptime 100%, response 235 ms");
    assert.equal(monitorBlocks[2], "- Estimate: uptime 100%, response 104 ms");
    assert.ok(!daily.html.includes("<br"));
  });

  it("long names stay on one line and are never glued to the next monitor", () => {
    const long = "NPE Worker homepage ".repeat(12).trim();
    const text = `Monitors:\n- ${long}: uptime 100%, response 235 ms\n- Estimate: uptime 100%, response 104 ms`;
    const lines = text.split("\n");
    assert.equal(lines.length, 3);
    const blocks = [...composeEmailHtml(text).matchAll(/<div>([^<]*)<\/div>/g)].map((m) => m[1]);
    assert.deepEqual(blocks, [
      "Monitors:",
      `- ${long}: uptime 100%, response 235 ms`,
      "- Estimate: uptime 100%, response 104 ms",
    ]);
  });

  it("a metric value with newlines cannot split or fake a monitor line", async () => {
    const daily = await render("/digest", {
      ghOverrides: { estimate: ["100%\n- Fake: uptime 0%\r\nx", "104\nms"] },
    });
    const monitorLines = daily.text.split("\n").filter((l) => l.startsWith("- "));
    assert.equal(monitorLines.length, 5);
    assert.ok(!daily.text.includes("Fake: uptime 0%\n"));
    assert.ok(!daily.text.includes("\r"));
  });
});

describe("HTML escaping of dynamic values", () => {
  const XSS = "<script>alert(1)</script>";
  const ATTR = '" onmouseover=x';
  const QUOTE = "'><img src=x onerror=alert(2)>";

  function assertEscaped(label, html) {
    assert.ok(!html.includes("<script"), `${label}: raw <script`);
    assert.ok(!html.includes("<img"), `${label}: raw <img`);
    assert.ok(!html.includes('" onmouseover=x'), `${label}: raw quote before onmouseover`);
    assert.ok(!html.includes("'>"), `${label}: raw single quote`);
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), `${label}: escaped script missing`);
  }

  it("escapeHtml covers & < > \" '", () => {
    assert.equal(escapeHtml(`&<>"'`), "&amp;&lt;&gt;&quot;&#39;");
  });

  it("DOWN/UP: monitor name, URL and HTTP status are escaped in the html part", () => {
    for (const kind of ["down", "up"]) {
      const text = composeMonitorTransitionBody(kind, { name: XSS, url: `https://x.test/${ATTR}${QUOTE}` }, { httpStatus: `${XSS}${ATTR}`, at: "2026-12-05T17:00:00Z" });
      const html = composeEmailHtml(text);
      assertEscaped(`${kind}`, html);
      assert.ok(html.includes("&quot; onmouseover=x"));
      assert.ok(html.includes("&#39;&gt;&lt;img src=x onerror=alert(2)&gt;"));
    }
  });

  it("SECURITY: top paths and countries from the API are escaped", () => {
    const agg = syntheticSecurityAggregates();
    agg.firewall.paths = [{ key: `${XSS}${ATTR}`, count: 1 }];
    agg.http.countries = [{ key: QUOTE, count: 2 }];
    const text = composeSecurityBody({ agg, cfg: securityConfig({}), start: new Date(0), end: new Date(60000), reasons: ["firewall-events"] });
    const html = composeEmailHtml(text);
    assertEscaped("security", html);
    assert.ok(html.includes("&quot; onmouseover=x"));
  });

  it("Daily: a poisoned metric value from the GitHub API is escaped end to end", async () => {
    const daily = await render("/digest", { ghOverrides: { contact: [`${XSS}${ATTR}`, QUOTE] } });
    assertEscaped("daily", daily.html);
    assert.ok(daily.html.includes("&quot; onmouseover=x"));
  });

  it("POST /email caller text never reaches the html, even when hostile", async () => {
    const mail = await render("/email", { body: JSON.stringify({ text: `${XSS} ${ATTR} down` }) });
    assert.ok(!mail.html.includes("alert(1)"));
    assert.ok(!mail.text.includes("alert(1)"));
  });
});

describe("html wrapper", () => {
  it("is a complete English document marked notranslate", () => {
    const html = composeEmailHtml("a\n\nb");
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<meta name="google" content="notranslate">/);
    assert.match(html, /translate="no"/);
    assert.deepEqual([...html.matchAll(/<div>([^<]*)<\/div>/g)].map((m) => m[1]), ["a", "b"]);
  });
});

describe("confirmations wording", () => {
  it("N=1 is singular; N=2 and N=3 are plural (text and html)", async () => {
    const { confirmationsLine } = await import("../src/index.js");
    assert.equal(confirmationsLine(1), "Confirmed by 1 consecutive check.");
    assert.equal(confirmationsLine(2), "Confirmed by 2 consecutive checks.");
    assert.equal(confirmationsLine(3), "Confirmed by 3 consecutive checks.");
    for (const [n, want] of [[1, "Confirmed by 1 consecutive check."], [2, "Confirmed by 2 consecutive checks."], [3, "Confirmed by 3 consecutive checks."]]) {
      for (const kind of ["down", "up"]) {
        const text = composeMonitorTransitionBody(kind, PROBE_TARGETS[1], { confirmations: n, at: "2026-12-05T17:00:54Z" });
        assert.ok(text.split("\n").includes(want), `${kind} N=${n} text`);
        assert.ok(composeEmailHtml(text).includes(`<div>${want}</div>`), `${kind} N=${n} html`);
      }
    }
  });

  it("/test-alert (confirmations: 2) renders the plural in text and html", async () => {
    for (const kind of ["down", "up"]) {
      const mail = await render("/test-alert", { body: JSON.stringify({ kind }) });
      assert.match(mail.text, /^Confirmed by 2 consecutive checks\.$/m);
      assert.ok(mail.html.includes("<div>Confirmed by 2 consecutive checks.</div>"));
    }
  });
});

describe("confirmations: 0 and undefined (AppSec BAIXA-1)", () => {
  it("confirmations 0 or undefined: no 'Confirmed by' line in DOWN/UP text and html", () => {
    for (const confirmations of [0, undefined]) {
      for (const kind of ["down", "up"]) {
        const info = { at: "2026-12-05T17:00:54Z", httpStatus: 503 };
        if (confirmations !== undefined) info.confirmations = confirmations;
        const text = composeMonitorTransitionBody(kind, PROBE_TARGETS[1], info);
        assert.ok(!text.includes("Confirmed by"), `${kind} confirmations=${confirmations} text`);
        assert.ok(!text.includes("undefined"), `${kind} confirmations=${confirmations} text`);
        assert.ok(!composeEmailHtml(text).includes("Confirmed by"), `${kind} confirmations=${confirmations} html`);
      }
    }
  });

  it("confirmationsLine(0) called directly is plural; only 1 is singular", async () => {
    const { confirmationsLine } = await import("../src/index.js");
    assert.equal(confirmationsLine(0), "Confirmed by 0 consecutive checks.");
    assert.equal(confirmationsLine(1), "Confirmed by 1 consecutive check.");
    assert.equal(confirmationsLine(2), "Confirmed by 2 consecutive checks.");
  });
});

describe("SECURITY text/plain: API values stay on one line (AppSec INFO-2)", () => {
  it("paths/countries/actions/statuses with CR/LF cannot split or fake a line", () => {
    const agg = syntheticSecurityAggregates();
    agg.firewall.paths = [{ key: "/a\n- Fake path: 999\r\n", count: 1 }];
    agg.firewall.actions = [{ key: "block\nHTTP 403/429 responses: 0", count: 2 }];
    agg.http.countries = [{ key: "US\r\nCountries:\n- XX", count: "3\n- YY: 4" }];
    agg.http.statuses = [{ key: "403\t\n429", count: 1 }];
    const text = composeSecurityBody({ agg, cfg: securityConfig({}), start: new Date(0), end: new Date(60000), reasons: ["firewall-events"] });
    const lines = text.split("\n");
    assert.ok(!text.includes("\r"));
    assert.ok(!lines.includes("- Fake path: 999"));
    assert.ok(lines.includes("- /a - Fake path: 999: 1"));
    assert.ok(lines.includes("- block HTTP 403/429 responses: 0: 2"));
    assert.ok(lines.includes("- US Countries: - XX: 3 - YY: 4"));
    assert.ok(lines.includes("- 403 429: 1"));
    assert.equal(lines.filter((l) => l.startsWith("HTTP 403/429 responses:")).length, 1);
    assert.equal(lines.filter((l) => l === "Countries:").length, 2);
  });
});
