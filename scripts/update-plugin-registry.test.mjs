import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_PLUGINS,
  DEFAULT_REGISTRY_OWNER,
  DEFAULT_SOURCE_REMOTE,
  assertCleanRegistryCommit,
  formatManifest,
  manifestRelativePath,
  updatePluginRegistry,
  validateManifest,
  verifyPublishedManifests,
} from "./update-plugin-registry.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const NOREPLY_EMAIL = "30173023+byheaven@users.noreply.github.com";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "byheaven",
  GIT_AUTHOR_EMAIL: NOREPLY_EMAIL,
  GIT_COMMITTER_NAME: "byheaven",
  GIT_COMMITTER_EMAIL: NOREPLY_EMAIL,
};

function git(cwd, args, env = GIT_ENV) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  }).trim();
}

function createFixtureRepos() {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-registry-test-"));
  const sourceRepo = path.join(root, "source");
  const registryRepo = path.join(root, "registry");
  mkdirSync(sourceRepo, { recursive: true });
  mkdirSync(registryRepo, { recursive: true });

  git(sourceRepo, ["init", "--initial-branch=main"]);
  git(registryRepo, ["init", "--initial-branch=main"]);

  // Mirror real sync-common.mjs so shared-dependency tests exercise the live sync script.
  mkdirSync(path.join(sourceRepo, "scripts"), { recursive: true });
  copyFileSync(path.join(REPO_ROOT, "scripts/sync-common.mjs"), path.join(sourceRepo, "scripts/sync-common.mjs"));

  mkdirSync(path.join(sourceRepo, "common/shared"), { recursive: true });
  mkdirSync(path.join(sourceRepo, "common/server"), { recursive: true });
  writeFileSync(path.join(sourceRepo, "common/shared/label-guards.ts"), "export const GUARD = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/shared/bot-identity.ts"), "export const BOT_ID = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/shared/bot-identity.test.ts"), "// test 1\n");
  writeFileSync(path.join(sourceRepo, "common/shared/compaction.ts"), "export const COMPACTION = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/shared/rate-limit.ts"), "export const RATE_LIMIT = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/shared/rate-limit.test.ts"), "// test 1\n");
  writeFileSync(path.join(sourceRepo, "common/shared/runtime-alerts.ts"), "export const RUNTIME_ALERTS = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/server/bot-handoff.ts"), "export const HANDOFF = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/server/bot-handoff.test.ts"), "// test 1\n");
  writeFileSync(path.join(sourceRepo, "common/server/rsi-alert-emitter.ts"), "export const RSI_ALERTS = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/server/rsi-alert-emitter.test.ts"), "// test 1\n");
  writeFileSync(path.join(sourceRepo, "common/server/projectless-paseo.ts"), "export const PROJECTLESS = 1;\n");
  writeFileSync(path.join(sourceRepo, "common/server/projectless-paseo.test.ts"), "// test 1\n");

  for (const plugin of DEFAULT_PLUGINS) {
    mkdirSync(path.join(sourceRepo, "plugins", plugin, "shared"), { recursive: true });
    mkdirSync(path.join(sourceRepo, "plugins", plugin, "server"), { recursive: true });
    writeFileSync(
      path.join(sourceRepo, "plugins", plugin, "paseo-plugin.json"),
      JSON.stringify({ id: plugin, name: plugin }, null, 2) + "\n",
    );
    writeFileSync(path.join(sourceRepo, "plugins", plugin, "index.server.ts"), `export const p = "${plugin}";\n`);
  }
  execFileSync("node", [path.join(sourceRepo, "scripts/sync-common.mjs")], { stdio: "pipe" });

  writeFileSync(path.join(sourceRepo, "README.md"), "# Plugins\n");
  git(sourceRepo, ["add", "."]);
  git(sourceRepo, ["commit", "-m", "chore: initial monorepo"]);
  const baseSha = git(sourceRepo, ["rev-parse", "HEAD"]);

  return {
    root,
    sourceRepo,
    registryRepo,
    baseSha,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function readPin(registryRepo, pluginId) {
  const full = path.join(registryRepo, manifestRelativePath(pluginId));
  return JSON.parse(readFileSync(full, "utf8"));
}

test("bootstrap pins each plugin to its own latest touching commit and emits valid Paseo manifests", () => {
  const fx = createFixtureRepos();
  try {
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const v = 2;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): v2"]);
    const inboxSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-design-canvas/index.server.ts"), "export const v = 2;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(design-canvas): v2"]);
    const canvasSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    writeFileSync(path.join(fx.sourceRepo, "README.md"), "# Plugins v2\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "docs: update readme"]);
    const docsSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const result = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: docsSha,
      bootstrap: true,
    });

    assert.deepEqual(
      result.updated.map((entry) => entry.pluginId).sort(),
      [...DEFAULT_PLUGINS].sort(),
    );
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, inboxSha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, canvasSha);
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-smart-router").artifact.commit, fx.baseSha);

    for (const pluginId of DEFAULT_PLUGINS) {
      const manifest = readPin(fx.registryRepo, pluginId);
      validateManifest(pluginId, manifest, {
        owner: DEFAULT_REGISTRY_OWNER,
        sourceRemote: DEFAULT_SOURCE_REMOTE,
      });
      assert.equal(manifest.id, `byheaven/${pluginId}`);
      assert.equal(manifest.artifact.kind, "git");
      assert.equal(manifest.artifact.remote, DEFAULT_SOURCE_REMOTE);
      assert.equal(manifest.artifact.pluginPath, `plugins/${pluginId}`);
    }

    const repeat = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: docsSha,
    });
    assert.deepEqual(repeat.updated, []);
  } finally {
    fx.cleanup();
  }
});

test("single-plugin edit updates only that plugin; root docs, CI, scripts, and common tests trigger zero updates", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    writeFileSync(path.join(fx.sourceRepo, "README.md"), "# Updated docs\n");
    writeFileSync(path.join(fx.sourceRepo, "common/shared/bot-identity.test.ts"), "// test 2\n");
    mkdirSync(path.join(fx.sourceRepo, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(fx.sourceRepo, ".github/workflows/ci.yml"), "name: CI\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "docs: non-plugin edits"]);
    const nonPluginSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const noop = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: nonPluginSha,
    });
    assert.deepEqual(noop.updated, []);
    for (const pluginId of DEFAULT_PLUGINS) {
      assert.equal(readPin(fx.registryRepo, pluginId).artifact.commit, fx.baseSha);
    }

    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-idle-compact/index.server.ts"), "export const v = 3;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "fix(idle-compact): v3"]);
    const idleSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const single = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: idleSha,
    });
    assert.deepEqual(single.updated.map((x) => x.pluginId), ["paseo-idle-compact"]);
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, idleSha);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-smart-router").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, fx.baseSha);
  } finally {
    fx.cleanup();
  }
});

test("shared common/ changes synced via sync-common.mjs update only real consumers", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    writeFileSync(path.join(fx.sourceRepo, "common/shared/bot-identity.ts"), "export const BOT_ID = 2;\n");
    execFileSync("node", [path.join(fx.sourceRepo, "scripts/sync-common.mjs")], { stdio: "pipe" });
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "fix(common): update bot-identity"]);
    const identitySha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const res1 = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: identitySha,
    });
    assert.deepEqual(
      res1.updated.map((x) => x.pluginId).sort(),
      ["paseo-ask-inbox", "paseo-idle-compact", "paseo-smart-router"],
    );
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, fx.baseSha);

    writeFileSync(path.join(fx.sourceRepo, "common/server/bot-handoff.ts"), "export const HANDOFF = 2;\n");
    execFileSync("node", [path.join(fx.sourceRepo, "scripts/sync-common.mjs")], { stdio: "pipe" });
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "fix(common): update bot-handoff"]);
    const handoffSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const res2 = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: handoffSha,
    });
    assert.deepEqual(
      res2.updated.map((x) => x.pluginId).sort(),
      ["paseo-ask-inbox", "paseo-smart-router"],
    );
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, identitySha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, fx.baseSha);
  } finally {
    fx.cleanup();
  }
});

test("cross-plugin git mv updates both source and destination plugins (rename regression)", () => {
  const fx = createFixtureRepos();
  try {
    writeFileSync(
      path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/server/moved.ts"),
      "export function sharedHelper(x: number) { return x * 42 + 7; }\n".repeat(10),
    );
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): add helper"]);
    const beforeMoveSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: beforeMoveSha,
      bootstrap: true,
    });

    git(fx.sourceRepo, [
      "mv",
      "plugins/paseo-ask-inbox/server/moved.ts",
      "plugins/paseo-smart-router/server/moved.ts",
    ]);
    git(fx.sourceRepo, ["commit", "-m", "refactor: move helper to smart-router"]);
    const afterMoveSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const moved = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: afterMoveSha,
    });
    assert.deepEqual(
      moved.updated.map((x) => x.pluginId).sort(),
      ["paseo-ask-inbox", "paseo-smart-router"],
    );
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, afterMoveSha);
    assert.equal(readPin(fx.registryRepo, "paseo-smart-router").artifact.commit, afterMoveSha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, fx.baseSha);
  } finally {
    fx.cleanup();
  }
});

test("multi-commit batches and forward git revert advance all affected plugins without missing intermediate commits", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const v = 'a';\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): batch 1"]);
    const c1 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-design-canvas/index.server.ts"), "export const v = 'b';\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(design-canvas): batch 2"]);

    writeFileSync(path.join(fx.sourceRepo, "README.md"), "# batch 3 docs only\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "docs: batch 3"]);
    const c3 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const batch = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: c3,
    });
    assert.deepEqual(
      batch.updated.map((x) => x.pluginId).sort(),
      ["paseo-ask-inbox", "paseo-design-canvas"],
    );
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, c3);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, c3);
    assert.equal(readPin(fx.registryRepo, "paseo-smart-router").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, fx.baseSha);

    git(fx.sourceRepo, ["revert", "--no-edit", c1]);
    const revertSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const reverted = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: revertSha,
    });
    assert.deepEqual(reverted.updated.map((x) => x.pluginId), ["paseo-ask-inbox"]);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, revertSha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, c3);
  } finally {
    fx.cleanup();
  }
});

test("out-of-order stale CI run never republishes a reverted change (F1 regression, including zero-commit revert)", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    // Commit 1 modifies ask-inbox; Commit 2 reverts ask-inbox (net zero change for ask-inbox)
    // and modifies design-canvas. Commit 2 publishes first.
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const broken = true;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): broken"]);
    const brokenSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    git(fx.sourceRepo, ["revert", "--no-edit", brokenSha]);
    const revertOnlySha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    // Case A: zero-commit revert finishes first, then older brokenSha runs late.
    const resRevertOnly = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: revertOnlySha,
    });
    assert.deepEqual(resRevertOnly.updated, []);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, fx.baseSha);

    const lateRunA = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: brokenSha,
    });
    assert.equal(lateRunA.superseded, true);
    assert.deepEqual(lateRunA.updated, []);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, fx.baseSha);

    // Case B: newer main commit also advances another plugin (design-canvas), then brokenSha runs late.
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-design-canvas/index.server.ts"), "export const v = 2;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(design-canvas): v2"]);
    const canvasSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const resCanvas = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: canvasSha,
    });
    assert.deepEqual(resCanvas.updated.map((u) => u.pluginId), ["paseo-design-canvas"]);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, fx.baseSha);

    const lateRunB = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: brokenSha,
    });
    assert.equal(lateRunB.superseded, true);
    assert.deepEqual(lateRunB.updated, []);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, fx.baseSha);
    assert.equal(readPin(fx.registryRepo, "paseo-design-canvas").artifact.commit, canvasSha);
  } finally {
    fx.cleanup();
  }
});

test("fails closed on missing/malformed manifest, wrong pluginPath, unmerged target, annotated tag SHA, or non-ancestor pin (F3/F8)", () => {
  const fx = createFixtureRepos();
  try {
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /missing manifest/i,
    );

    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    const brokenPath = path.join(fx.registryRepo, manifestRelativePath("paseo-ask-inbox"));

    // Wrong remote URL fails closed.
    writeFileSync(
      brokenPath,
      JSON.stringify({
        id: "byheaven/paseo-ask-inbox",
        artifact: {
          kind: "git",
          remote: "https://github.com/other/evil.git",
          commit: fx.baseSha,
          pluginPath: "plugins/paseo-ask-inbox",
        },
      }),
    );
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /remote/i,
    );

    // Wrong pluginPath fails closed (distinct from remote check).
    writeFileSync(
      brokenPath,
      JSON.stringify({
        id: "byheaven/paseo-ask-inbox",
        artifact: {
          kind: "git",
          remote: DEFAULT_SOURCE_REMOTE,
          commit: fx.baseSha,
          pluginPath: "plugins/paseo-smart-router",
        },
      }),
    );
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /pluginPath/i,
    );

    // Restore valid manifest, then test unmerged side-branch commit as target AND as pin.
    writeFileSync(brokenPath, formatManifest("paseo-ask-inbox", fx.baseSha));
    git(fx.sourceRepo, ["checkout", "-b", "side"]);
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const side = 1;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "side commit"]);
    const sideSha = git(fx.sourceRepo, ["rev-parse", "HEAD"]);
    git(fx.sourceRepo, ["checkout", "main"]);

    // Unmerged/discarded target commit fails closed.
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: sideSha,
        }),
      /not an ancestor of canonical main/i,
    );

    // Unmerged side-branch commit as existing pin fails closed.
    writeFileSync(brokenPath, formatManifest("paseo-ask-inbox", sideSha));
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /not an ancestor/i,
    );

    // Unknown commit SHA fails closed.
    writeFileSync(brokenPath, formatManifest("paseo-ask-inbox", "c".repeat(40)));
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /raw Git commit|missing/i,
    );

    // Annotated tag object SHA (non-commit object) fails closed as BOTH existing pin and targetRef.
    git(fx.sourceRepo, ["tag", "-a", "v0.1.0", "-m", "annotated tag", fx.baseSha]);
    const tagObjSha = git(fx.sourceRepo, ["rev-parse", "refs/tags/v0.1.0"]);
    assert.notEqual(tagObjSha, fx.baseSha);

    writeFileSync(brokenPath, formatManifest("paseo-ask-inbox", tagObjSha));
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /raw Git commit|annotated tags/i,
    );

    writeFileSync(brokenPath, formatManifest("paseo-ask-inbox", fx.baseSha));
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: tagObjSha,
        }),
      /raw Git commit|annotated tags/i,
    );
  } finally {
    fx.cleanup();
  }
});

test("fails closed upfront on symlinks, symlinked parents, and stray files like CNAME in registry worktree (F4)", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });

    // Stray CNAME file must fail closed immediately even on a no-op run.
    const cnamePath = path.join(fx.registryRepo, "CNAME");
    writeFileSync(cnamePath, "evil.example\n");
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /unexpected file.*CNAME/i,
    );
    unlinkSync(cnamePath);

    // Symlinked manifest must fail closed on BOTH no-op AND publish update.
    const externalTarget = path.join(fx.root, "outside.json");
    writeFileSync(externalTarget, formatManifest("paseo-ask-inbox", fx.baseSha));
    const inboxManifest = path.join(fx.registryRepo, manifestRelativePath("paseo-ask-inbox"));
    unlinkSync(inboxManifest);
    symlinkSync(externalTarget, inboxManifest);

    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: fx.baseSha,
        }),
      /symlink/i,
    );

    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const v = 99;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): v99"]);
    const v99 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: v99,
        }),
      /symlink/i,
    );

    // Symlinked parent directory (plugins/byheaven) must fail closed before writing anywhere.
    rmSync(path.join(fx.registryRepo, "plugins/byheaven"), { recursive: true, force: true });
    const realDirOutside = path.join(fx.root, "elsewhere");
    mkdirSync(realDirOutside, { recursive: true });
    symlinkSync(realDirOutside, path.join(fx.registryRepo, "plugins/byheaven"));

    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: v99,
          bootstrap: true,
        }),
      /symlink/i,
    );
  } finally {
    fx.cleanup();
  }
});

test("pre-push commit guard inspects Git commit objects directly and enforces author, committer, template, symlinks, allowlist, and privacy (F4/F5/F8)", () => {
  const fx = createFixtureRepos();
  try {
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: fx.baseSha,
      bootstrap: true,
    });
    writeFileSync(path.join(fx.registryRepo, ".nojekyll"), "");
    writeFileSync(path.join(fx.registryRepo, "README.md"), "# Static Paseo Registry\n");
    git(fx.registryRepo, ["add", "."]);
    git(fx.registryRepo, ["commit", "-m", "chore: bootstrap static registry"]);
    assert.doesNotThrow(() =>
      assertCleanRegistryCommit({
        registryDir: fx.registryRepo,
        expectedEmail: NOREPLY_EMAIL,
        allowBootstrapFiles: true,
      }),
    );

    // Clean automated update passes.
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-smart-router/index.server.ts"), "export const v = 9;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "fix(smart-router): v9"]);
    const v9 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: v9,
    });
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(fx.registryRepo, ["commit", "-m", `chore(registry): update paseo-smart-router to ${v9.slice(0, 7)}`]);
    const cleanHead = git(fx.registryRepo, ["rev-parse", "HEAD"]);

    assert.doesNotThrow(() =>
      assertCleanRegistryCommit({
        registryDir: fx.registryRepo,
        expectedEmail: NOREPLY_EMAIL,
      }),
    );

    // 1. Author-only mismatch fails closed (even when committer is noreply).
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    writeFileSync(
      path.join(fx.registryRepo, manifestRelativePath("paseo-idle-compact")),
      formatManifest("paseo-idle-compact", v9),
    );
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(
      fx.registryRepo,
      ["commit", "-m", `chore(registry): update paseo-idle-compact to ${v9.slice(0, 7)}`],
      { ...GIT_ENV, GIT_AUTHOR_EMAIL: "personal@example.com", GIT_COMMITTER_EMAIL: NOREPLY_EMAIL },
    );
    assert.throws(
      () => assertCleanRegistryCommit({ registryDir: fx.registryRepo, expectedEmail: NOREPLY_EMAIL }),
      /author/i,
    );

    // 2. Committer-only mismatch fails closed (even when author is noreply).
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    writeFileSync(
      path.join(fx.registryRepo, manifestRelativePath("paseo-idle-compact")),
      formatManifest("paseo-idle-compact", v9),
    );
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(
      fx.registryRepo,
      ["commit", "-m", `chore(registry): update paseo-idle-compact to ${v9.slice(0, 7)}`],
      { ...GIT_ENV, GIT_AUTHOR_EMAIL: NOREPLY_EMAIL, GIT_COMMITTER_EMAIL: "personal@example.com" },
    );
    assert.throws(
      () => assertCleanRegistryCommit({ registryDir: fx.registryRepo, expectedEmail: NOREPLY_EMAIL }),
      /committer/i,
    );

    // 3. Committed bad file STILL fails even if disk is reverted without amending commit (F4).
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    const manifestPath = path.join(fx.registryRepo, manifestRelativePath("paseo-idle-compact"));
    writeFileSync(manifestPath, "corrupt-in-commit\n");
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(fx.registryRepo, ["commit", "-m", `chore(registry): update paseo-idle-compact to ${v9.slice(0, 7)}`]);
    // Restore valid JSON on disk ONLY (commit object stays corrupt).
    writeFileSync(manifestPath, formatManifest("paseo-idle-compact", v9));
    assert.throws(() =>
      assertCleanRegistryCommit({ registryDir: fx.registryRepo, expectedEmail: NOREPLY_EMAIL }),
    );

    // 4. Committed symlink inside Git tree fails closed even if replaced on disk.
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    unlinkSync(manifestPath);
    symlinkSync("paseo-ask-inbox.json", manifestPath);
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(fx.registryRepo, ["commit", "-m", `chore(registry): update paseo-idle-compact to ${v9.slice(0, 7)}`]);
    unlinkSync(manifestPath);
    writeFileSync(manifestPath, formatManifest("paseo-idle-compact", v9));
    assert.throws(
      () => assertCleanRegistryCommit({ registryDir: fx.registryRepo, expectedEmail: NOREPLY_EMAIL }),
      /120000|symlink/i,
    );

    // 5. Privacy checks reject LAN IP, .local hostname, Paseo server ID, home path, and non-noreply email in README/commit.
    const leaks = [
      ["LAN IP", "connect via 192.168.1.42"],
      ["10.x LAN IP", "connect via 10.10.10.2"],
      [".local hostname", "host testbox.local"],
      ["Paseo server ID", "target srv_AbCdEf123456"],
      ["home path", "path /Users/exampleuser/repo"],
      ["personal email", "contact test@example.com"],
    ];
    for (const [label, payload] of leaks) {
      git(fx.registryRepo, ["reset", "--hard", cleanHead]);
      writeFileSync(path.join(fx.registryRepo, "README.md"), `# Registry\n${payload}\n`);
      git(fx.registryRepo, ["add", "README.md"]);
      git(fx.registryRepo, ["commit", "-m", "docs: update readme"]);
      assert.throws(
        () =>
          assertCleanRegistryCommit({
            registryDir: fx.registryRepo,
            expectedEmail: NOREPLY_EMAIL,
            allowBootstrapFiles: true,
          }),
        /forbidden|unexpected email/i,
        `Expected privacy guard to reject ${label}`,
      );
    }

    // 6. Automated commit subject template rejects non-conforming subjects.
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    writeFileSync(manifestPath, formatManifest("paseo-idle-compact", v9));
    git(fx.registryRepo, ["add", "--", "plugins/byheaven/"]);
    git(fx.registryRepo, ["commit", "-m", "manual freeform subject"]);
    assert.throws(
      () => assertCleanRegistryCommit({ registryDir: fx.registryRepo, expectedEmail: NOREPLY_EMAIL }),
      /template/i,
    );

    // 7. Shallow --depth=1 clone (exact CI clone mode) + CLI --check-commit passes on a clean update.
    git(fx.registryRepo, ["reset", "--hard", cleanHead]);
    const shallowClone = path.join(fx.root, "registry-shallow");
    execFileSync("git", ["clone", "--depth=1", "--branch", "main", `file://${fx.registryRepo}`, shallowClone], {
      env: GIT_ENV,
      stdio: "pipe",
    });
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-idle-compact/index.server.ts"), "export const v = 10;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "fix(idle-compact): v10"]);
    const v10 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    const cliOut = execFileSync(
      "node",
      [
        path.join(REPO_ROOT, "scripts/update-plugin-registry.mjs"),
        "--source-repo",
        fx.sourceRepo,
        "--registry-dir",
        shallowClone,
        "--target",
        v10,
      ],
      { encoding: "utf8", env: GIT_ENV },
    );
    const cliReport = JSON.parse(cliOut);
    assert.deepEqual(cliReport.updated.map((u) => u.pluginId), ["paseo-idle-compact"]);

    git(shallowClone, ["add", "--", "plugins/byheaven/"]);
    git(shallowClone, ["commit", "-m", `chore(registry): update paseo-idle-compact to ${v10.slice(0, 7)}`]);
    execFileSync(
      "node",
      [
        path.join(REPO_ROOT, "scripts/update-plugin-registry.mjs"),
        "--check-commit",
        "--registry-dir",
        shallowClone,
        "--expected-email",
        NOREPLY_EMAIL,
      ],
      { encoding: "utf8", env: GIT_ENV },
    );
  } finally {
    fx.cleanup();
  }
});

test("HTTP URL verifier requires strict HTTP 200, rejects redirects and 206, and honors total timeout budget (F7)", async () => {
  const targetSha = "a".repeat(40);
  const oldSha = "b".repeat(40);
  let alphaCalls = 0;
  let mode = "propagate";

  const server = http.createServer((req, res) => {
    if (mode === "redirect") {
      res.writeHead(301, { location: "https://example.invalid/redirected" });
      res.end();
      return;
    }
    if (mode === "partial") {
      res.writeHead(206, { "content-type": "application/json" });
      res.end(formatManifest("paseo-ask-inbox", targetSha));
      return;
    }
    if (mode === "slow") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(formatManifest("paseo-ask-inbox", targetSha));
      }, 150);
      return;
    }
    if (req.url === "/plugins/byheaven/paseo-ask-inbox.json") {
      alphaCalls += 1;
      const commit = mode === "stale" || alphaCalls === 1 ? oldSha : targetSha;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(formatManifest("paseo-ask-inbox", commit));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Stale on first poll, updated HTTP 200 on second poll -> passes.
    await verifyPublishedManifests({
      baseUrl,
      expected: { "paseo-ask-inbox": targetSha },
      timeoutMs: 2000,
      pollIntervalMs: 25,
    });
    assert.ok(alphaCalls >= 2);

    // 2. HTTP redirect must fail closed immediately.
    mode = "redirect";
    await assert.rejects(
      () =>
        verifyPublishedManifests({
          baseUrl,
          expected: { "paseo-ask-inbox": targetSha },
          timeoutMs: 300,
          pollIntervalMs: 25,
        }),
      /redirect/i,
    );

    // 3. HTTP 206 Partial Content must be rejected (strict HTTP 200 only).
    mode = "partial";
    await assert.rejects(
      () =>
        verifyPublishedManifests({
          baseUrl,
          expected: { "paseo-ask-inbox": targetSha },
          timeoutMs: 120,
          pollIntervalMs: 25,
        }),
      /expected HTTP 200, got HTTP 206/i,
    );

    // 4. Slow server exceeding total timeoutMs fails within the deadline budget.
    mode = "slow";
    const start = Date.now();
    await assert.rejects(
      () =>
        verifyPublishedManifests({
          baseUrl,
          expected: { "paseo-ask-inbox": targetSha },
          timeoutMs: 60,
          pollIntervalMs: 20,
        }),
      /timed out/i,
    );
    assert.ok(Date.now() - start < 250, "Expected total timeout budget to bound slow request");

    // 5. Persistent stale commit times out and fails closed.
    mode = "stale";
    await assert.rejects(
      () =>
        verifyPublishedManifests({
          baseUrl,
          expected: { "paseo-ask-inbox": targetSha },
          timeoutMs: 120,
          pollIntervalMs: 25,
        }),
      /timed out|mismatch/i,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bootstrap: true refuses to downgrade any existing manifest pinned newer than targetRef (SC-1)", () => {
  const fx = createFixtureRepos();
  try {
    const c1 = fx.baseSha;
    writeFileSync(path.join(fx.sourceRepo, "plugins/paseo-ask-inbox/index.server.ts"), "export const v = 2;\n");
    git(fx.sourceRepo, ["add", "."]);
    git(fx.sourceRepo, ["commit", "-m", "feat(ask-inbox): v2"]);
    const c2 = git(fx.sourceRepo, ["rev-parse", "HEAD"]);

    // Bootstrap at C2, then delete one manifest to simulate adding a new plugin while existing pins are at C2.
    updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: c2,
      bootstrap: true,
    });
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, c2);
    const missingManifestPath = path.join(fx.registryRepo, manifestRelativePath("paseo-idle-compact"));
    unlinkSync(missingManifestPath);

    // Passing stale targetRef=C1 with bootstrap=true MUST fail closed and never downgrade paseo-ask-inbox to C1.
    assert.throws(
      () =>
        updatePluginRegistry({
          sourceRepo: fx.sourceRepo,
          registryDir: fx.registryRepo,
          targetRef: c1,
          bootstrap: true,
        }),
      /newer than target|downgrade/i,
    );
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, c2);

    // Positive control 1: bootstrap=true at targetRef=C2 keeps existing C2 pin and creates the missing manifest.
    const okBoot = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: c2,
      bootstrap: true,
    });
    assert.deepEqual(okBoot.updated.map((u) => u.pluginId), ["paseo-idle-compact"]);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, c2);
    assert.equal(readPin(fx.registryRepo, "paseo-idle-compact").artifact.commit, c1);

    // Positive control 2: non-bootstrap run at stale C1 cleanly reports superseded=true with zero writes.
    const staleCi = updatePluginRegistry({
      sourceRepo: fx.sourceRepo,
      registryDir: fx.registryRepo,
      targetRef: c1,
      bootstrap: false,
    });
    assert.equal(staleCi.superseded, true);
    assert.deepEqual(staleCi.updated, []);
    assert.equal(readPin(fx.registryRepo, "paseo-ask-inbox").artifact.commit, c2);
  } finally {
    fx.cleanup();
  }
});
