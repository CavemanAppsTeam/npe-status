import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";

// Static guard: runtime source may only call console.* inside safe-log.mjs.
describe("Logging guard", () => {
  it("no direct console.* outside safe-log.mjs", () => {
    const dir = new URL("../src/", import.meta.url);
    const offenders = [];
    for (const f of readdirSync(dir)) {
      if (!/\.(m?js)$/.test(f) || f.endsWith(".test.js") || f === "safe-log.mjs") continue;
      const src = readFileSync(new URL(f, dir), "utf8");
      src.split("\n").forEach((line, i) => {
        if (/console\.(log|info|warn|error|debug)\(/.test(line)) offenders.push(`${f}:${i + 1}`);
      });
    }
    assert.deepEqual(offenders, []);
  });
});
