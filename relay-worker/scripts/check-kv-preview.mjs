#!/usr/bin/env node
/**
 * Fails (exit 1) if the ALERTS KV binding has no separate preview namespace:
 *  - preview_id missing
 *  - preview_id is the placeholder REPLACE_WITH_PREVIEW_KV_NAMESPACE_ID
 *  - preview_id equals id (production)
 * Reads only relay-worker/wrangler.toml. Prints no secret values.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tomlPath = process.argv[2] || join(here, "..", "wrangler.toml");
const toml = readFileSync(tomlPath, "utf8");

const PLACEHOLDER = "REPLACE_WITH_PREVIEW_KV_NAMESPACE_ID";

function kvBlocks(text) {
  const blocks = [];
  const re = /\[\[kv_namespaces\]\]([\s\S]*?)(?=\n\[|$)/g;
  let m;
  while ((m = re.exec(text))) blocks.push(m[1]);
  return blocks;
}

function field(block, name) {
  const m = new RegExp(`^\\s*${name}\\s*=\\s*"([^"]*)"`, "m").exec(block);
  return m ? m[1].trim() : null;
}

const alerts = kvBlocks(toml).find((b) => field(b, "binding") === "ALERTS");
if (!alerts) {
  console.error("check-kv-preview: no [[kv_namespaces]] with binding = \"ALERTS\"");
  process.exit(1);
}
const id = field(alerts, "id");
const preview = field(alerts, "preview_id");

const problems = [];
if (!id) problems.push("id (production) is missing");
if (!preview) problems.push("preview_id is missing");
else if (preview === PLACEHOLDER) problems.push(`preview_id is still the placeholder ${PLACEHOLDER}`);
else if (id && preview === id) problems.push("preview_id equals id (preview would use the production KV)");

if (problems.length) {
  for (const p of problems) console.error(`check-kv-preview: FAIL - ${p}`);
  process.exit(1);
}
console.log("check-kv-preview: OK - preview_id is set and differs from id");
