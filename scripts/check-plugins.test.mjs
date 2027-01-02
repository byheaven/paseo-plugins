import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditClientDomGlobals,
  auditOverview,
  lockfileMatchesNodeModules,
  parseNameStatusZ,
  selectPluginsForPaths,
} from "./check-plugins.mjs";

const ALL_PLUGINS = [
  "paseo-ask-inbox",
  "paseo-design-canvas",
  "paseo-idle-compact",
  "paseo-smart-router",
];

test("selectPluginsForPaths scopes plugin edits and fails closed on shared/config changes", () => {
  assert.deepEqual(
    selectPluginsForPaths(["AGENTS.md", "README.md", "docs/bot-identity.md", ".byworkflow/land.json"], ALL_PLUGINS),
    [],
  );
  assert.deepEqual(
    selectPluginsForPaths(["plugins/paseo-ask-inbox/server/a.ts", "AGENTS.md"], ALL_PLUGINS),
    ["paseo-ask-inbox"],
  );
  assert.deepEqual(
    selectPluginsForPaths(
      ["plugins/paseo-smart-router/client/a.tsx", "plugins/paseo-ask-inbox/shared/b.ts"],
      ALL_PLUGINS,
    ),
    ["paseo-ask-inbox", "paseo-smart-router"],
  );
  for (const globalTrigger of [
    "common/shared/rate-limit.ts",
    "scripts/check-plugins.mjs",
    "package.json",
    "bunfig.toml",
    ".oxlintrc.json",
    "plugins/removed-plugin/index.ts",
    "unknown-root-config.json",
  ]) {
    assert.deepEqual(selectPluginsForPaths([globalTrigger], ALL_PLUGINS), ALL_PLUGINS, globalTrigger);
  }
});

test("parseNameStatusZ captures both sides of cross-plugin renames and copy destinations", () => {
  const raw = [
    "M", "AGENTS.md",
    "R100", "plugins/paseo-ask-inbox/shared/x.ts", "plugins/paseo-smart-router/shared/x.ts",
    "C100", "plugins/paseo-design-canvas/a.ts", "plugins/paseo-idle-compact/a.ts",
    "",
  ].join("\0");
  const touched = parseNameStatusZ(raw);
  assert.deepEqual(touched, [
    "AGENTS.md",
    "plugins/paseo-ask-inbox/shared/x.ts",
    "plugins/paseo-idle-compact/a.ts",
    "plugins/paseo-smart-router/shared/x.ts",
  ]);
  assert.deepEqual(selectPluginsForPaths(touched, ALL_PLUGINS), [
    "paseo-ask-inbox",
    "paseo-idle-compact",
    "paseo-smart-router",
  ]);
});

test("auditClientDomGlobals flags browser globals outside gated web helpers and allows exemptions", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-plugins-audit-"));
  try {
    mkdirSync(join(dir, "client", "web"), { recursive: true });
    writeFileSync(join(dir, "client", "web", "dom.ts"), "export const w = window.location;\n");
    writeFileSync(join(dir, "client", "web.ts"), "export const d = document.title;\n");
    writeFileSync(join(dir, "client", "dock-badge.ts"), "export const n = navigator.userAgent;\n");
    writeFileSync(join(dir, "client", "draft-store.ts"), "export const s = localStorage.getItem('k');\n");
    writeFileSync(join(dir, "client", "cross-host-store.ts"), "export const w = window;\n");
    writeFileSync(join(dir, "client", "view.test.tsx"), "export const el = <div onClick={() => {}} />;\n");
    writeFileSync(join(dir, "client", "clean.tsx"), "export const ok = 1;\n");
    assert.deepEqual(auditClientDomGlobals(dir), []);

    writeFileSync(join(dir, "client", "bad.tsx"), "const a = 1;\nconst b = window.innerWidth;\n");
    assert.deepEqual(auditClientDomGlobals(dir), [
      { file: "client/bad.tsx", line: 2, text: "const b = window.innerWidth;" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auditOverview rejects install commands and missing OVERVIEW.md while accepting clean prose", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-plugins-overview-"));
  try {
    assert.equal(auditOverview(dir).length, 1);

    writeFileSync(join(dir, "OVERVIEW.md"), "# Plugin\n\nProvides inbox notifications.\n");
    assert.deepEqual(auditOverview(dir), []);

    writeFileSync(join(dir, "OVERVIEW.md"), "# Plugin\n\nRun `paseo plugin install foo` or `npm i bar`.\n");
    assert.equal(auditOverview(dir).length, 1);
    assert.equal(auditOverview(dir)[0].line, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lockfileMatchesNodeModules detects missing, mismatched, and matching hidden lockfiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-plugins-lock-"));
  try {
    writeFileSync(
      join(dir, "package-lock.json"),
      JSON.stringify({
        packages: {
          "": { name: "demo" },
          "node_modules/a": { version: "1.0.0", integrity: "sha512-aaa" },
          "node_modules/opt": { version: "2.0.0", integrity: "sha512-opt", optional: true },
        },
      }),
    );
    assert.equal(lockfileMatchesNodeModules(dir), false);

    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(
      join(dir, "node_modules", ".package-lock.json"),
      JSON.stringify({
        packages: {
          "node_modules/a": { version: "1.0.0", integrity: "sha512-aaa" },
        },
      }),
    );
    assert.equal(lockfileMatchesNodeModules(dir), true);

    writeFileSync(
      join(dir, "node_modules", ".package-lock.json"),
      JSON.stringify({
        packages: {
          "node_modules/a": { version: "1.0.1", integrity: "sha512-bbb" },
        },
      }),
    );
    assert.equal(lockfileMatchesNodeModules(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
