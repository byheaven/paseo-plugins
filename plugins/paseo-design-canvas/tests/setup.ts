import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "bun:test";

// Resolve Apple's Git launcher once per isolated file instead of once per Git process.
if (process.platform === "darwin" && Bun.which("git") === "/usr/bin/git") {
  const git = spawnSync("xcrun", ["--find", "git"], { encoding: "utf8" });
  if (git.status === 0) process.env.PATH = path.dirname(git.stdout.trim()) + path.delimiter + process.env.PATH;
}

// Tests that forget their own home would otherwise write to the designs of whoever runs them.
const home = mkdtempSync(path.join(os.tmpdir(), "dc-test-home-"));
process.env.PASEO_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
