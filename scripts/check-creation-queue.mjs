import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const plugins = join(import.meta.dirname, "../plugins");
const test = join(import.meta.dirname, "creation-queue.mjs");
const selected = process.argv.slice(2);
const targets = selected.length ? selected : readdirSync(plugins, { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => entry.name);

for (const plugin of targets) {
  // Bun caches homedir on startup. Give each server an empty home before importing it.
  const home = mkdtempSync(join(tmpdir(), "creation-queue-"));
  try {
    execFileSync("bun", ["test", test], {
      cwd: home,
      env: {
        HOME: home,
        PASEO_HOME: join(home, ".paseo"),
        PATH: process.env.PATH,
        TMPDIR: home,
        TEST_PLUGIN_DIR: join(plugins, plugin),
      },
      stdio: "inherit",
      timeout: 15_000,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
