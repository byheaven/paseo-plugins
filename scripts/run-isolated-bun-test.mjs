#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const preload = join(import.meta.dirname, "test-isolation-preload.ts");
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();

// Keep socket paths below the Unix domain socket limit, even on macOS.
const base = process.platform === "win32" ? tmpdir() : "/tmp";
const sandbox = mkdtempSync(join(base, "paseo-test-"));
try {
  // Bun caches homedir at startup. Pass only runtime settings, never host accounts or credentials.
  const env = {};
  for (const key of [
    "PATH", "LANG", "LC_ALL", "TZ", "TERM", "NO_COLOR", "FORCE_COLOR", "CI",
    "SystemRoot", "WINDIR", "ComSpec", "PATHEXT",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const dirs = {
    HOME: "home",
    PASEO_HOME: "paseo",
    XDG_STATE_HOME: "state",
    XDG_CONFIG_HOME: "config",
    XDG_CACHE_HOME: "cache",
    XDG_DATA_HOME: "data",
    XDG_RUNTIME_DIR: "runtime",
    TMPDIR: "tmp",
  };
  for (const [key, name] of Object.entries(dirs)) {
    env[key] = join(sandbox, name);
    mkdirSync(env[key], { mode: 0o700 });
  }
  env.USERPROFILE = env.HOME;
  env.XDG_CONFIG_DIRS = env.XDG_CONFIG_HOME;
  env.XDG_DATA_DIRS = env.XDG_DATA_HOME;
  env.TMP = env.TEMP = env.TMPDIR;
  env.PASEO_TEST_SANDBOX = sandbox;
  env.PASEO_TEST_ISOLATED = "1";

  const child = spawn("bun", ["test", "--no-env-file", "--preload", preload, ...args], {
    env,
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => child.kill(signal));
  }
  const [status] = await once(child, "close");
  process.exitCode = status ?? 1;
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
