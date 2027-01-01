#!/usr/bin/env node
// Plugins install and pack from their own folder, so shared source is copied into each one.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const USERS = {
  "shared/label-guards.ts": ["paseo-ask-inbox", "paseo-idle-compact", "paseo-smart-router"],
  "shared/bot-identity.ts": ["paseo-ask-inbox", "paseo-idle-compact", "paseo-smart-router"],
  "shared/compaction.ts": ["paseo-ask-inbox", "paseo-idle-compact", "paseo-smart-router"],
  "shared/rate-limit.ts": ["paseo-ask-inbox", "paseo-smart-router"],
  "shared/runtime-alerts.ts": ["paseo-ask-inbox", "paseo-smart-router"],
  "server/bot-handoff.ts": ["paseo-ask-inbox", "paseo-smart-router"],
  "server/rsi-alert-emitter.ts": ["paseo-ask-inbox", "paseo-smart-router"],
  "server/projectless-paseo.ts": [
    "paseo-ask-inbox",
    "paseo-design-canvas",
    "paseo-idle-compact",
    "paseo-smart-router",
  ],
};

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const stale = [];

for (const [file, plugins] of Object.entries(USERS)) {
  const source = readFileSync(join(root, "common", file), "utf8");
  for (const plugin of plugins) {
    const copy = join("plugins", plugin, file);
    let current = null;
    try {
      current = readFileSync(join(root, copy), "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (current === source) continue;
    stale.push(copy);
    if (!check) writeFileSync(join(root, copy), source);
  }
}

if (check && stale.length > 0) {
  console.error(`Out of date, run \`node scripts/sync-common.mjs\`:\n${stale.join("\n")}`);
  process.exit(1);
}
console.log(stale.length > 0 ? `Updated:\n${stale.join("\n")}` : "Shared source is in sync.");
