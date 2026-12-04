import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const script = fileURLToPath(new URL("../scripts/check-kv-preview.mjs", import.meta.url));

function run(toml) {
  const dir = mkdtempSync(join(tmpdir(), "kvcheck-"));
  const file = join(dir, "wrangler.toml");
  writeFileSync(file, toml);
  const r = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const block = (id, preview) =>
  `name = "x"\n\n[[kv_namespaces]]\nbinding = "ALERTS"\nid = "${id}"\n${preview === null ? "" : `preview_id = "${preview}"\n`}`;

describe("check-kv-preview.mjs", () => {
  it("fails when preview_id equals id", () => {
    const r = run(block("aaaa", "aaaa"));
    assert.equal(r.code, 1);
    assert.match(r.out, /preview_id equals id/);
  });
  it("fails on placeholder", () => {
    const r = run(block("aaaa", "REPLACE_WITH_PREVIEW_KV_NAMESPACE_ID"));
    assert.equal(r.code, 1);
    assert.match(r.out, /placeholder/);
  });
  it("fails when preview_id is missing", () => {
    const r = run(block("aaaa", null));
    assert.equal(r.code, 1);
    assert.match(r.out, /missing/);
  });
  it("passes when preview_id differs from id", () => {
    const r = run(block("aaaa", "bbbb"));
    assert.equal(r.code, 0);
    assert.match(r.out, /OK/);
  });
  it("repo wrangler.toml: fails only while preview_id is placeholder or equals id", () => {
    const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
    const id = /^\s*id\s*=\s*"([^"]*)"/m.exec(toml)?.[1];
    const preview = /^\s*preview_id\s*=\s*"([^"]*)"/m.exec(toml)?.[1];
    const shouldFail = !preview || preview.startsWith("REPLACE_WITH_") || preview === id;
    const r = spawnSync(process.execPath, [script], { encoding: "utf8" });
    assert.equal(r.status, shouldFail ? 1 : 0);
  });
});
