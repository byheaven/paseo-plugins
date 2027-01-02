import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const runner = join(root, "scripts/run-isolated-bun-test.mjs");

function probe(run) {
  const dir = mkdtempSync(join(tmpdir(), "isolation-probe-"));
  const host = join(dir, "host");
  const file = join(dir, "probe.test.ts");
  const report = join(dir, "sandbox.txt");
  mkdirSync(host);
  try {
    writeFileSync(join(dir, ".env"), "EXAMPLE_API_KEY=from-dotenv\n");
    writeFileSync(file, `
      import { test } from "bun:test";
      import assert from "node:assert/strict";
      import { writeFileSync } from "node:fs";
      import { homedir, tmpdir } from "node:os";
      import { join, sep } from "node:path";

      const env = process.env;
      writeFileSync(${JSON.stringify(report)}, env.PASEO_TEST_SANDBOX ?? "unprotected");
      test("isolated from the host", () => {
        assert.equal(env.PASEO_TEST_ISOLATED, "1");
        assert.equal(homedir(), env.HOME);
        assert.equal(tmpdir(), env.TMPDIR);
        const sandbox = env.PASEO_TEST_SANDBOX;
        assert.notEqual(sandbox, ${JSON.stringify(host)});
        for (const key of ["HOME", "USERPROFILE", "PASEO_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME",
          "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS",
          "TMPDIR", "TMP", "TEMP"]) {
          assert.ok(env[key]?.startsWith(sandbox + sep), key);
          writeFileSync(join(env[key], key), "isolated");
        }
        for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENAI_API_KEY", "EXAMPLE_API_KEY", "PASEO_TOKEN"]) {
          assert.equal(env[key], undefined, key);
        }
      });
    `);
    const env = {
      PATH: process.env.PATH, HOME: host, PASEO_HOME: host, XDG_DATA_HOME: host, XDG_RUNTIME_DIR: host,
      CODEX_HOME: host, CLAUDE_CONFIG_DIR: host, OPENAI_API_KEY: "example", PASEO_TOKEN: "example",
    };
    run({ dir, file, report, env });
    expect(readdirSync(host)).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the launcher isolates home, runtime paths and account settings before Bun starts", () => {
  probe(({ dir, file, report, env }) => {
    const result = spawnSync("node", [runner, "--", "--parallel=2", file], { cwd: dir, env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(existsSync(readFileSync(report, "utf8"))).toBe(false);
  });
});

test("a failed test propagates its exit code and still removes its sandbox", () => {
  probe(({ dir, file, report, env }) => {
    writeFileSync(file, 'test("failure", () => { throw new Error("intentional failure"); });', { flag: "a" });
    const result = spawnSync("node", [runner, "--", file], { cwd: dir, env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("intentional failure");
    expect(existsSync(readFileSync(report, "utf8"))).toBe(false);
  });
});

test("bare bun test at the repository root refuses to import any test module", () => {
  probe(({ file, report, env }) => {
    env.PASEO_ALLOW_UNISOLATED_TEST = "1";
    const result = spawnSync("bun", ["test", file], { cwd: root, env, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[test-isolation]");
    expect(existsSync(report)).toBe(false);
  });
});
