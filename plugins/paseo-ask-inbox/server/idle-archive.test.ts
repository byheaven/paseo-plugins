import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostInboxSnapshot } from "../shared/inbox-snapshot";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { listActiveScheduleTargets } from "./schedule-meta";
import {
  DAY_MS,
  IdleArchiveCoordinator,
  prepareWorktreeForArchive,
  rollbackWorktreeSnapshot,
  type IdleArchiveAgent,
  type IdleArchiveArchiveResult,
  type IdleArchiveHost,
  type IdleArchiveTerminal,
  type IdleArchiveWorkspace,
} from "./idle-archive";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_EDITOR: "true",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test-author",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test-author",
    },
  }).trim();
}

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ask-inbox-idle-archive-"));
  tempDirs.push(dir);
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), [
    "node_modules", "build/", ".build/", "DerivedData/", ".next/", "dist/", ".wrangler/", ".env",
    "*.sqlite", "*.db", ".cache-output", ".husky/_/", "dist-extra/", "*.xcuserstate", "*.trace", ".generated-*/",
  ].join("\n") + "\n");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git(dir, "add", ".gitignore", "README.md");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function makeSnapshot(overrides: Partial<HostInboxSnapshot> = {}): HostInboxSnapshot {
  return {
    serverId: "srv_test",
    hostLabel: "Test Host",
    generatedAtMs: Date.now(),
    revision: 1,
    items: [],
    primaryReturnTarget: null,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AskInboxConfig> = {}): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    idleArchiveEnabled: true,
    idleArchiveDays: 3,
    idleArchiveOptOutLabel: "keep",
    idleArchiveSnapshotDirtyWorktrees: true,
    ...overrides,
  };
}

const NOW_MS = Date.parse("2026-12-23T12:00:00.000Z");
const OLD_ISO = new Date(NOW_MS - 4 * DAY_MS).toISOString();
const RECENT_ISO = new Date(NOW_MS - 1 * DAY_MS).toISOString();

function makeWorkspace(overrides: Partial<IdleArchiveWorkspace> = {}): IdleArchiveWorkspace {
  return {
    id: "wks_1",
    name: "Task 1",
    projectDisplayName: "demo",
    workspaceDirectory: "/tmp/demo",
    projectId: "demo",
    workspaceKind: "directory",
    status: "done",
    statusEnteredAt: OLD_ISO,
    createdAt: OLD_ISO,
    labels: [],
    ...overrides,
  };
}

function makeAgent(overrides: Partial<IdleArchiveAgent> = {}): IdleArchiveAgent {
  return {
    id: "agt_1",
    workspaceId: "wks_1",
    status: "idle",
    updatedAt: OLD_ISO,
    createdAt: OLD_ISO,
    labels: {},
    metadata: {},
    pendingPermissions: [],
    ...overrides,
  };
}

function createFakeHost(state: {
  workspaces: IdleArchiveWorkspace[];
  agents: IdleArchiveAgent[];
  terminals?: IdleArchiveTerminal[];
  terminalsReadable?: boolean;
  completeWorkspaces?: boolean;
  completeAgents?: boolean;
  pendingTimelineAgentIds?: Set<string>;
  archiveResult?: IdleArchiveArchiveResult;
  onArchive?: (workspaceId: string) => IdleArchiveArchiveResult | Promise<IdleArchiveArchiveResult>;
}): { host: IdleArchiveHost; archivedIds: string[]; metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> } {
  const archivedIds: string[] = [];
  const metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const host: IdleArchiveHost = {
    async listWorkspaces() {
      return { complete: state.completeWorkspaces ?? true, workspaces: state.workspaces };
    },
    async listAgents() {
      return { complete: state.completeAgents ?? true, agents: state.agents };
    },
    async listActiveTerminals() {
      return {
        readable: state.terminalsReadable ?? true,
        terminals: state.terminals ?? [],
      };
    },
    async hasUnansweredTimelineQuestion(agent) {
      return {
        readable: true,
        pending: state.pendingTimelineAgentIds?.has(agent.id) ?? false,
      };
    },
    async refreshWorkspace(id) {
      return state.workspaces.find((ws) => ws.id === id) ?? null;
    },
    async setMetadata(id, patch) {
      metadataWrites.push({ id, patch });
    },
    async archive(id) {
      archivedIds.push(id);
      if (state.onArchive) return state.onArchive(id);
      return state.archiveResult ?? { archivedAt: new Date(NOW_MS).toISOString() };
    },
  };
  return { host, archivedIds, metadataWrites };
}

describe("prepareWorktreeForArchive (real git safety invariants)", () => {
  test("clean unmerged worktree is allowed without remote push", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/test-feature");
    writeFileSync(join(dir, "feature.ts"), "export const x = 1;\n");
    git(dir, "add", "feature.ts");
    git(dir, "commit", "-m", "local unpushed work");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: false,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "clean" });
  });

  test("rejects secrets including .aws/credentials, .envrc, service-account.json, and .p8", async () => {
    for (const [subpath, content] of [
      [".aws/credentials", "[default]\naws_secret_access_key=x\n"],
      [".envrc", "export SECRET=1\n"],
      ["config/service-account.json", "{\"private_key\":\"x\"}\n"],
      ["newdir/AuthKey.p8", "-----BEGIN PRIVATE KEY-----\n"],
    ] as const) {
      const dir = makeTempRepo();
      const target = join(dir, subpath);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);

      const outcome = await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      });
      expect(outcome).toEqual({ action: "skip", reason: "sensitive_file" });
    }
  });

  test("rejects hidden .env and local databases inside otherwise disposable output", async () => {
    const dir = makeTempRepo();
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "app.js"), "console.log(1);\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: false,
        reverifySafe: async () => true,
      }),
    ).toEqual({ action: "clean" });

    writeFileSync(join(dir, "build", ".env"), "SECRET=123\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      }),
    ).toMatchObject({ action: "skip", reason: "ignored_files" });

    rmSync(join(dir, "build", ".env"));
    mkdirSync(join(dir, ".wrangler", "state"), { recursive: true });
    writeFileSync(join(dir, ".wrangler", "state", "d1.sqlite"), "data\n");
    expect(
      await prepareWorktreeForArchive(dir, {
        allowSnapshot: true,
        reverifySafe: async () => true,
      }),
    ).toMatchObject({ action: "skip", reason: "ignored_files" });
  });

  test("accepts Swift and Xcode build state without hiding private or unreadable output", async () => {
    const dir = makeTempRepo();
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    const cache = join(dir, "Packages", "Library", ".build");
    const products = join(cache, "out", "Products", "Debug");
    mkdirSync(products, { recursive: true });
    symlinkSync("out/Products/Debug", join(cache, "debug"));
    writeFileSync(join(cache, "build.db"), "");
    writeFileSync(join(cache, "build.db-wal"), "");
    for (const base of [cache, join(dir, "DerivedData")]) {
      const data = join(base, "out", "Intermediates.noindex", "XCBuildData");
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "build.db"), "");
    }
    expect(await check()).toEqual({ action: "clean" });
    const blocked = { action: "skip", reason: "ignored_files" };
    for (const path of [".env", "app.sqlite", "src/build.db", "dist/.env.local", "dist/users.db",
      ".next/standalone/.env", ".build/.envrc", ".build/config/auth.p8", ".build/app.db",
      ".build/credentials.json", ".build/secrets.env", ".wrangler/state/local.sqlite"]) {
      const file = join(dir, path);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "local");
      expect(await check()).toMatchObject(blocked);
      rmSync(file);
    }
    chmodSync(join(cache, "build.db"), 0);
    expect(await check()).toMatchObject(blocked);
  });

  test("verifies expanded cache paths and never follows an alias out of the cache", async () => {
    const dir = makeTempRepo();
    writeFileSync(join(dir, ".gitignore"), ".build/*\nDerivedData\n");
    git(dir, "commit", "-am", "Ignore individual outputs");
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: false, reverifySafe: async () => true });
    const cache = join(dir, ".build");
    mkdirSync(cache);
    writeFileSync(join(cache, "build.db"), "");
    expect(await check()).toEqual({ action: "clean" });
    const outside = mkdtempSync(join(tmpdir(), "archive-outside-"));
    tempDirs.push(outside);
    for (const link of [join(cache, "debug"), join(cache, "nested"), join(dir, "DerivedData")]) {
      symlinkSync(outside, link);
      expect(await check()).toMatchObject({ action: "skip", reason: "ignored_files" });
      rmSync(link);
    }
  });

  test("scans arbitrary ignored files and collapsed tool output without descending into packages", async () => {
    const dir = makeTempRepo();
    for (const path of [".husky/_/hook", "tools/.generated-run/result.trace", "dist-extra/app.js",
      "Example.xcodeproj/user.xcuserstate", ".wrangler/tmp/state.json", "log.trace"]) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), "generated");
    }
    const cache = join(dir, "dist-extra", "node_modules");
    mkdirSync(cache);
    for (let n = 0; n < 600; n++) writeFileSync(join(dir, "dist-extra", n + ".js"), "");
    // A deep package tree would exhaust the scan depth if treated as build output.
    mkdirSync(join(cache, "pkg/".repeat(100)), { recursive: true });
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: false, reverifySafe: async () => true });
    expect(await check()).toEqual({ action: "clean" });
    const output = join(dir, "dist-extra", "artifacts");
    mkdirSync(output);
    for (const name of [".env.production", "id_ed25519", "auth.p8", "secrets.json", "local.db",
      "local.sqlite", "local.sqlite3-wal", "local.sqlite-journal", "local.duckdb.wal", ".git"]) {
      writeFileSync(join(output, name), "local");
      expect(await check()).toMatchObject({ action: "skip", reason: "ignored_files" });
      rmSync(join(output, name));
    }
    chmodSync(output, 0);
    try {
      expect(await check()).toMatchObject({ action: "skip", reason: "ignored_files" });
    } finally {
      chmodSync(output, 0o700);
    }
    mkdirSync(join(output, "deep/".repeat(80)), { recursive: true });
    expect(await check()).toMatchObject({ action: "skip", reason: "ignored_files" });
  });

  test("does not trust ignored symlinks at the root, inside generated trees or named as caches", async () => {
    const dir = makeTempRepo();
    mkdirSync(join(dir, "build"));
    const outside = mkdtempSync(join(tmpdir(), "archive-outside-"));
    tempDirs.push(outside);
    for (const [link, target] of [
      ["node_modules", outside], ["build/node_modules", outside], ["build/escape", outside],
      [".cache-output", outside], ["build/missing", "missing-target"], ["build/cycle", ".."],
    ] as const) {
      symlinkSync(target, join(dir, link));
      expect(await prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true }))
        .toMatchObject({ action: "skip", reason: "ignored_files" });
      rmSync(join(dir, link));
    }
  });

  test("refuses conflicted trees and unfinished git operations even with snapshots enabled", async () => {
    const dir = makeTempRepo();
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    writeFileSync(join(dir, ".git", "REVERT_HEAD"), git(dir, "rev-parse", "HEAD"));
    expect(await check()).toEqual({ action: "skip", reason: "git_operation_in_progress", detail: "REVERT_HEAD" });
    rmSync(join(dir, ".git", "REVERT_HEAD"));
    const oid = git(dir, "rev-parse", "HEAD:README.md");
    execFileSync("git", ["-C", dir, "update-index", "--index-info"], {
      input: "0 " + "0".repeat(oid.length) + "\tREADME.md\n100644 " + oid + " 2\tREADME.md\n",
    });
    expect(await check()).toEqual({ action: "skip", reason: "git_conflict" });
    expect(git(dir, "ls-files", "-u")).toContain("README.md");
  });

  test("distinguishes a finished rewrite from a stopped rebase without consuming REBASE_HEAD", async () => {
    const dir = makeTempRepo();
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    const marker = join(dir, ".git", "REBASE_HEAD");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-b", "feature");
    writeFileSync(join(dir, "README.md"), "feature\n");
    git(dir, "commit", "-am", "feature");
    const old = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "main");
    writeFileSync(join(dir, "README.md"), "upstream\n");
    git(dir, "commit", "-am", "upstream");
    writeFileSync(marker, old + "\n");
    expect((await check()).action).toBe("skip");
    git(dir, "checkout", "feature");
    expect(() => git(dir, "rebase", "main")).toThrow();
    expect(git(dir, "ls-files", "-u")).toContain("README.md");
    expect((await check()).action).toBe("skip");
    writeFileSync(join(dir, "README.md"), "upstream and feature\n");
    git(dir, "add", "README.md");
    expect((await check()).action).toBe("skip");
    git(dir, "rebase", "--continue");
    writeFileSync(marker, old + "\n");
    expect(await check()).toEqual({ action: "clean" });
    git(dir, "commit", "--amend", "-m", "finished feature");
    git(dir, "commit", "--allow-empty", "-m", "follow-up");
    git(dir, "commit", "--allow-empty", "-m", "another follow-up");
    writeFileSync(marker, old + "\n");
    expect(await check()).toEqual({ action: "clean" });
    expect(readFileSync(marker, "utf8")).toBe(old + "\n");
    writeFileSync(marker, base + "\n");
    expect(await check()).toEqual({ action: "clean" });
    for (const sentinel of ["rebase-apply", "rebase-merge"]) {
      const path = join(dir, ".git", sentinel);
      mkdirSync(path);
      expect(await check()).toMatchObject({ action: "skip", detail: sentinel });
      rmSync(path, { recursive: true });
    }
    const head = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "unfinished\n");
    expect((await check()).action).toBe("skip");
    expect(git(dir, "rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(marker, "utf8")).toBe(base + "\n");
  });

  test("a multi-commit rebase can leave a merge tree and an earlier replayed commit", async () => {
    const dir = makeTempRepo();
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    git(dir, "checkout", "-b", "feature");
    writeFileSync(join(dir, "README.md"), "feature\n");
    git(dir, "commit", "-am", "first");
    const first = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "second.txt"), "second\n");
    git(dir, "add", "second.txt");
    git(dir, "commit", "-m", "second");
    git(dir, "checkout", "main");
    writeFileSync(join(dir, "README.md"), "upstream\n");
    git(dir, "commit", "-am", "upstream");
    git(dir, "checkout", "feature");
    expect(() => git(dir, "rebase", "main")).toThrow();
    expect((await check()).action).toBe("skip");
    writeFileSync(join(dir, "README.md"), "resolved\n");
    git(dir, "add", "README.md");
    git(dir, "rebase", "--continue");
    expect(git(dir, "status", "--porcelain")).toBe("");
    // Git versions differ in which informational files survive --continue.
    const autoMerge = join(dir, ".git", "AUTO_MERGE");
    const marker = join(dir, ".git", "REBASE_HEAD");
    writeFileSync(autoMerge, git(dir, "rev-parse", "HEAD^{tree}") + "\n");
    expect(await check()).toEqual({ action: "clean" });
    writeFileSync(marker, first + "\n");
    expect(await check()).toEqual({ action: "clean" });
    git(dir, "reset", "--hard", "main");
    writeFileSync(marker, first + "\n");
    expect(await check()).toMatchObject({ action: "skip", detail: "REBASE_HEAD" });
  });

  test("skips worktree with pre-existing staged index changes without clobbering staging", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/staged");
    writeFileSync(join(dir, "staged.ts"), "export const a = 1;\n");
    git(dir, "add", "staged.ts");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "skip", reason: "staged_changes_present" });
    expect(git(dir, "diff", "--cached", "--name-only")).toBe("staged.ts");
  });

  test("recognizes Xcode timing metadata without exempting a database at the same path", async () => {
    const dir = makeTempRepo();
    const results = join(dir, "App", "DerivedData", "TestResults");
    mkdirSync(results, { recursive: true });
    const path = join(results, "metadata.db");
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: false, reverifySafe: async () => true });
    const plist = (store: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>FormatVersion</key><integer>1</integer>
  <key>Store</key>${store}
</dict></plist>`;
    const leaf = "<key>test</key><dict><key>mrnet</key><real>1.23e-5</real></dict>";
    const suite = (tests: string) => plist(
      `<dict><key>Suite</key><dict><key>Case</key><dict>${tests}</dict></dict></dict>`,
    );
    const timings = suite(leaf);
    const blocked = { action: "skip", reason: "ignored_files", detail: "local_database" };
    for (const data of ["SQLite format 3\0", timings.replace("mrnet", "balance")]) {
      writeFileSync(path, data);
      expect(await check()).toEqual(blocked);
    }
    const nested = suite(`<key>Inner</key><dict>${leaf}</dict>`);
    for (const data of [plist("<dict/>"), nested, timings]) {
      writeFileSync(path, data);
      expect(await check()).toEqual({ action: "clean" });
    }
    writeFileSync(path + "-wal", "unrelated");
    expect(await check()).toEqual(blocked);
    rmSync(path + "-wal");
    writeFileSync(join(results, "app.db"), timings);
    expect(await check()).toEqual(blocked);
  });

  test("detached expiry requires a whole squash on the default remote branch", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "feature");
    writeFileSync(join(dir, "README.md"), "one two\n");
    git(dir, "commit", "-am", "first");
    writeFileSync(join(dir, "line\nbreak"), "extra\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "second");
    const head = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "main");
    writeFileSync(join(dir, "parallel"), "unrelated");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "concurrent change");
    git(dir, "commit", "--allow-empty", "-m", "empty before");
    git(dir, "merge", "--squash", "feature");
    git(dir, "commit", "-m", "integrate");
    git(dir, "commit", "--allow-empty", "-m", "empty after");
    git(dir, "checkout", "--detach", head);
    git(dir, "branch", "-D", "feature");
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(dir, "update-ref", "refs/remotes/origin/topic", "main");
    const check = () => prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    const blocked = { action: "skip", reason: "detached_unreferenced" };
    expect(await check()).toEqual(blocked);
    git(dir, "update-ref", "refs/remotes/origin/main", "main");
    expect(await check()).toEqual({ action: "clean" });
    writeFileSync(join(dir, "README.md"), "onetwo\n");
    git(dir, "commit", "-am", "local change");
    expect(await check()).toEqual(blocked);
    git(dir, "checkout", "--detach", head);
    writeFileSync(join(dir, "unpublished.ts"), "local work");
    expect(await check()).toMatchObject({ action: "skip" });
    expect(readFileSync(join(dir, "unpublished.ts"), "utf8")).toBe("local work");
  });

  test("snapshots only regenerated Bun workspace versions on a merged detached tip", async () => {
    const dir = makeTempRepo();
    const lock = join(dir, "bun.lock");
    const lockfile = (lib: string, other: string) => `{
  "workspaces": {
    "lib": {
      "name": "lib",
      "version": "${lib}",
    },
    "other": {
      "name": "other",
      "version": "${other}",
    },
  },
}
`;
    for (const name of ["lib", "other"]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "package.json"), JSON.stringify({ name, version: "1.0.1" }));
    }
    writeFileSync(lock, lockfile("1.0.0", "1.0.0"));
    git(dir, "add", ".");
    git(dir, "commit", "-m", "bump package");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "--detach", base);
    const check = (allowSnapshot = true) =>
      prepareWorktreeForArchive(dir, { allowSnapshot, reverifySafe: async () => true });
    const updated = lockfile("1.0.1", "1.0.1");
    writeFileSync(lock, updated);
    expect(await check()).toMatchObject({ action: "skip" });
    git(dir, "update-ref", "refs/remotes/origin/main", base);
    git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(await check(false)).toMatchObject({ action: "skip" });
    for (const content of [updated + " ", lockfile("1.0.1", "1.0.2")]) {
      writeFileSync(lock, content);
      expect(await check()).toMatchObject({ action: "skip" });
      expect(git(dir, "rev-parse", "HEAD")).toBe(base);
    }
    writeFileSync(lock, updated);
    const workspace = makeWorkspace({ workspaceKind: "worktree", worktreeSlug: "merged", workspaceDirectory: dir });
    const { host } = createFakeHost({
      workspaces: [workspace],
      agents: [makeAgent()],
      archiveResult: { warnings: ["worktree in use"] },
    });
    const coordinator = new IdleArchiveCoordinator({ ...archiveDeps(), createHost: () => host, log: () => {}, warn: () => {} });
    const sweep = () => coordinator.sweep({} as Parameters<IdleArchiveCoordinator["sweep"]>[0]);
    expect((await sweep()).failed).toEqual([{ workspaceId: workspace.id, error: "archive_warnings" }]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(base);
    expect(git(dir, "branch", "--show-current")).toBe("");
    expect(git(dir, "diff", "--cached")).toBe("");
    expect(readFileSync(lock, "utf8")).toBe(updated);
    host.archive = async () => ({ archivedAt: RECENT_ISO });
    const result = await sweep();
    expect(result.archived).toEqual([workspace.id]);
    expect(result.snapshotted).toEqual([workspace.id]);
    expect(git(dir, "rev-parse", "main")).toBe(base);
    expect(git(dir, "rev-parse", "HEAD^")).toBe(base);
    expect(git(dir, "show", "HEAD:bun.lock")).toBe(updated.trim());
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  test("rejects detached HEAD with unreferenced commits", async () => {
    const dir = makeTempRepo();
    const baseSha = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "--detach", baseSha);
    writeFileSync(join(dir, "orphan.txt"), "unreferenced\n");
    git(dir, "add", "orphan.txt");
    git(dir, "commit", "-m", "detached commit");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome).toEqual({ action: "skip", reason: "detached_unreferenced" });
  });

  test("snapshots ordinary dirty changes via isolated index + CAS ref and rolls back safely", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/dirty-branch");
    const beforeHead = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "updated content\n");
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "notes.txt"), "draft\n");

    const outcome = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => true,
    });
    expect(outcome.action).toBe("snapshotted");
    if (outcome.action !== "snapshotted") return;
    expect(outcome.receipt.prevHead).toBe(beforeHead);
    expect(git(dir, "log", "-1", "--format=%s")).toBe("wip: auto-snapshot before idle archive");
    expect(git(dir, "status", "--porcelain")).toBe("");

    await rollbackWorktreeSnapshot(outcome.receipt);
    expect(git(dir, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(dir, "status", "--porcelain")).toContain("README.md");
  });
});

function archiveDeps() {
  return {
    getConfig: () => makeConfig(),
    getInboxSnapshot: async () => ({ snapshot: makeSnapshot(), incomplete: false, failedAgentIds: new Set<string>() }),
    getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
    listScheduleTargets: async () => ({
      readable: true, agentIds: new Set<string>(), workspaceIds: new Set<string>(), cwds: new Set<string>(),
    }),
    now: () => NOW_MS,
  };
}

function scheduleFixture() {
  const home = mkdtempSync(join(tmpdir(), "archive-schedules-"));
  tempDirs.push(home);
  mkdirSync(join(home, "schedules"));
  return {
    home, read: () => listActiveScheduleTargets(home),
    write: (schedule: object) => writeFileSync(join(home, "schedules", "job.json"), JSON.stringify(schedule)),
  };
}

describe("idle archive schedule targets", () => {
  const target = { type: "agent", agentId: "owner", workspaceId: "original" };

  test("releases only inactive targets with settled runs", async () => {
    const { read, write } = scheduleFixture();
    for (const status of ["completed", "expired", "finished", "canceled", "cancelled", "paused", "disabled"]) {
      write({ status, target, runs: [{ status: "succeeded", agentId: "old" }, { status: "failed" }] });
      const targets = await read();
      expect(targets.readable).toBe(true);
      expect([...targets.agentIds, ...targets.workspaceIds]).toEqual([]);
    }
    for (const status of ["active", "running", "unknown", undefined]) {
      write({ status, target, runs: [] });
      expect((await read()).agentIds.has("owner")).toBe(true);
    }
  });

  test("protects run and target independently of schedule status, including before run binding", async () => {
    const { read, write } = scheduleFixture();
    for (const status of ["completed", "paused", "disabled", "active"]) {
      for (const run of ["running", "pending", "queued", "starting-later"]) {
        write({ status, target, runs: [{ status: run, agentId: "worker", workspaceId: "current" }] });
        const targets = await read();
        expect(targets.readable).toBe(true);
        expect(targets.agentIds).toEqual(new Set(["owner", "worker"]));
        expect(targets.workspaceIds).toEqual(new Set(["original", "current"]));
      }
    }
    write({ enabled: false, target: { type: "new-agent", config: { cwd: "/repo/", workspaceId: "original" } },
      runs: [{ status: "running", agentId: null }] });
    expect((await read()).cwds.has("/repo")).toBe(true);
    for (const runs of [{}, [null], [{ status: 1 }]]) {
      write({ status: "completed", target, runs });
      expect((await read()).readable).toBe(false);
    }
  });
});

describe("IdleArchiveCoordinator protection boundaries", () => {
  const fakePaseo = {} as Parameters<IdleArchiveCoordinator["sweep"]>[0];

  test("corrupt schedules block the sweep and the health counter resets after repair", async () => {
    const { home, read, write } = scheduleFixture();
    const { host, archivedIds } = createFakeHost({ workspaces: [makeWorkspace()], agents: [], terminals: [] });
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, listScheduleTargets: read, dataDir: home,
    });
    const health = () => JSON.parse(readFileSync(join(home, "last-sweep.json"), "utf8"));
    writeFileSync(join(home, "schedules", "job.json"), "{");
    for (const count of [1, 2]) {
      expect((await coordinator.sweep(fakePaseo)).abortedReason).toBe("schedules_unreadable");
      expect(archivedIds).toEqual([]);
      expect(health()).toMatchObject({
        status: "aborted_corrupt_schedule", offendingFiles: ["job.json"], consecutiveAborts: count,
      });
    }
    write({ status: "paused" });
    expect((await coordinator.sweep(fakePaseo)).abortedReason).toBeUndefined();
    expect(health()).toMatchObject({ status: "ok", offendingFiles: [], consecutiveAborts: 0 });
  });

  test("only a verified sibling local owner can share a terminal's cwd", async () => {
    const workspace = makeWorkspace({ id: "wks_0123456789abcdef" });
    const owner = makeWorkspace({ id: "owner", workspaceKind: "local_checkout", status: "running" });
    const workspaces = [workspace, owner];
    const terminals: IdleArchiveTerminal[] = [{ cwd: workspace.workspaceDirectory, workspaceId: "owner" }];
    const { host, archivedIds } = createFakeHost({ workspaces, agents: [], terminals });
    const logs: string[] = [];
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, log: line => logs.push(line),
    });
    for (const workspaceId of [workspace.id, null, "unknown", "owner"]) {
      terminals[0] = { workspaceId, cwd: workspace.workspaceDirectory };
      if (workspaceId === "owner") workspaces[1] = { ...owner, projectId: null };
      await coordinator.sweep(fakePaseo);
      expect(archivedIds).toEqual([]);
    }
    expect(logs[0]).toContain(workspace.id);
    expect(logs[0]).toContain("live_terminal");
    expect(logs[0]).not.toContain(workspace.workspaceDirectory!);
    workspaces[1] = { ...owner, workspaceKind: "worktree", worktreeSlug: "owned" };
    await coordinator.sweep(fakePaseo);
    workspaces[1] = { ...owner, workspaceDirectory: "/other" };
    workspaces[0] = { ...workspace, workspaceKind: "worktree", worktreeSlug: "owned" };
    terminals[0] = { workspaceId: "owner", cwd: "/tmp/demo/nested" };
    expect((await coordinator.sweep(fakePaseo)).skipped).toContainEqual(
      expect.objectContaining({ workspaceId: workspace.id, reason: "live_terminal" }),
    );
    expect(archivedIds).toEqual([]);
    workspaces[0] = workspace;
    workspaces[1] = owner;
    terminals[0] = { cwd: workspace.workspaceDirectory, workspaceId: owner.id };
    expect((await coordinator.sweep(fakePaseo)).archived).toEqual([workspace.id]);
  });

  test("a load cannot reset the clock or hide a fresh message missing from the activity index", async () => {
    const workspace = makeWorkspace({ statusEnteredAt: RECENT_ISO });
    const agent = makeAgent({ updatedAt: RECENT_ISO, lastUserMessageAt: OLD_ISO });
    let activity = OLD_ISO;
    let entries: unknown[] = [];
    const archived: string[] = [];
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [workspace], pageInfo: { hasMore: false } }),
        ref: () => ({ refresh: async () => workspace, setMetadata: async () => {} }),
        archive: async (id: string) => { archived.push(id); return { archivedAt: RECENT_ISO }; },
      },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
        ref: () => ({ timeline: { refetch: async () => ({ entries, agent }) } }),
      },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as typeof fakePaseo;
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), log: () => {},
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot({ workspaceActivityAtMs: { [workspace.id]: Date.parse(activity) } }),
        incomplete: false, failedAgentIds: new Set(),
      }),
    });
    const reply = { timestamp: OLD_ISO, item: { type: "assistant_message", text: "Finished." } };
    for (const type of ["user_message", "assistant_message", "tool_call"]) {
      entries = [reply, { timestamp: RECENT_ISO, item: { type, text: "Recent." } }];
      await coordinator.sweep(paseo);
    }
    entries = [];
    await coordinator.sweep(paseo);
    entries = [reply];
    activity = RECENT_ISO;
    await coordinator.sweep(paseo);
    expect(archived).toEqual([]);
    activity = OLD_ISO;
    await coordinator.sweep(paseo);
    expect(archived).toEqual([workspace.id]);
  });

  test("orphan cleanup requires a normal host archive, a settled leaf and fresh proof through the last read", async () => {
    const paseoHome = mkdtempSync(join(tmpdir(), "orphan-host-"));
    tempDirs.push(paseoHome);
    const db = new DatabaseSync(join(paseoHome, "paseo.db"));
    db.exec(`
      CREATE TABLE workspaces(workspace_id TEXT PRIMARY KEY, archived_at TEXT, record_json TEXT);
      CREATE TABLE agents(id TEXT PRIMARY KEY, workspace_id TEXT, archived_at TEXT, last_status TEXT, record_json TEXT);
      CREATE TABLE timeline_scopes(agent_id TEXT, subagent_id TEXT, active_count INTEGER);
      CREATE TABLE agent_message_queue_items(recipient_id TEXT);
      INSERT INTO timeline_scopes VALUES ('leaf', NULL, 1);
    `);
    const id = "wks_abcdef0123456789";
    const archivedAt = new Date(NOW_MS - 3.5 * DAY_MS).toISOString();
    const normal = { workspaceId: id, kind: "worktree", branch: "task", head: "refs/heads/task",
      cwd: "/removed", pinnedAt: null, archivedAt };
    const setParent = (record: object) => db.prepare("INSERT OR REPLACE INTO workspaces VALUES (?, ?, ?)")
      .run(id, archivedAt, JSON.stringify(record));
    const child = makeAgent({ id: "leaf", workspaceId: id, status: "closed", cwd: normal.cwd });
    const store = (agent: IdleArchiveAgent) => db.prepare("INSERT OR REPLACE INTO agents VALUES (?, ?, NULL, ?, ?)")
      .run(agent.id, agent.workspaceId, agent.status, JSON.stringify({ ...agent, lastStatus: agent.status }));
    store(child);
    let agent = child;
    let onRefresh = () => {};
    const annotations: string[] = [];
    const touches: string[] = [];
    let text = "Done.";
    const archived: string[] = [];
    const paseo = {
      workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
      terminals: { list: async () => ({ entries: [] }) },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
        ref: (agentId: string) => {
          touches.push(agentId);
          return {
            refresh: async () => { onRefresh(); return { agent }; },
            timeline: { refetch: async () => ({
              agent, entries: [{ timestamp: OLD_ISO, item: { type: "assistant_message", text } }],
            }) },
            archive: async () => {
              archived.push(agentId);
              agent = { ...agent, archivedAt: RECENT_ISO };
              return { archivedAt: RECENT_ISO };
            },
          };
        },
      },
    } as unknown as typeof fakePaseo;
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), paseoHome, log: () => {},
      getPendingAnnotationState: async () => ({ readable: true, agentIds: annotations }),
    });
    const sweep = () => coordinator.sweep(paseo);
    try {
      await sweep();
      for (const patch of [
        { head: undefined }, { head: undefined, metadata: { "ask-inbox.idleArchivedAt": archivedAt } },
        { archiveReason: "directory_missing" }, { archiveReason: "unknown" },
        { archivedAt: RECENT_ISO }, { pinnedAt: OLD_ISO }, { labels: ["keep"] },
      ]) {
        setParent({ ...normal, ...patch });
        await sweep();
      }
      expect(touches).toEqual([]);
      setParent(normal);
      for (const patch of [
        { status: "initializing" }, { status: "running" }, { status: "failed" }, { activeTurn: {} },
        { nextTurnPending: true }, { attentionReason: "error" }, { pendingPermissions: [{ kind: "tool" }] },
        { labels: { keep: "true" } }, { labels: { pin: "true" } }, { metadata: { "personal-assistants.bot-id": "reader" } },
        { persistence: { metadata: { asyncQuestions: [{ item: { id: "q", questions: [{}] } }] } } },
        { metadata: { "ask-inbox.pendingCard": { cardId: "ask", createdAt: OLD_ISO, status: "pending",
          questions: [{ id: "q", number: 1, title: "Continue?", options: [], multiSelect: false, allowCustom: true }] } } },
      ]) {
        agent = { ...child, ...patch };
        await sweep();
      }
      agent = child;
      store({ ...child, status: "running" });
      await sweep();
      store(child);
      annotations.push(child.id);
      await sweep();
      annotations.pop();
      db.exec("INSERT INTO agent_message_queue_items VALUES ('leaf')");
      await sweep();
      db.exec("DELETE FROM agent_message_queue_items");
      store(makeAgent({ id: "dependent", workspaceId: "elsewhere", labels: { "paseo.parent-agent-id": "leaf" } }));
      await sweep();
      db.exec("DELETE FROM agents WHERE id='dependent'");
      text = "❓ 待你回复\nContinue?";
      await sweep();
      text = "Done.";
      onRefresh = () => setParent({ ...normal, head: undefined });
      await sweep();
      expect(archived).toEqual([]);
      onRefresh = () => {};
      setParent(normal);
      await sweep();
      await sweep();
      expect(archived).toEqual([child.id]);
      agent = makeAgent({ id: "idle", status: "idle", workspaceId: id, cwd: normal.cwd });
      store(agent);
      db.exec("INSERT INTO timeline_scopes VALUES ('idle', NULL, 1)");
      setParent({ ...normal, kind: "directory", head: undefined, projectId: "demo" });
      await sweep();
      expect(archived).toEqual([child.id]);
      db.prepare("UPDATE agents SET archived_at = ? WHERE id = 'leaf'").run(archivedAt);
      await sweep();
      expect(archived).toEqual([child.id, "idle"]);
    } finally {
      db.close();
    }
  });

  test("bounds the diagnostic sample, counts overflow and never logs recent or private data", async () => {
    const old = Array.from({ length: 128 }, (_, i) =>
      makeWorkspace({ id: "wks_" + i.toString(16).padStart(16, "0"), labels: ["keep"], title: "private" }));
    const recent = makeWorkspace({ id: "wks_ffffffffffffffff", pinnedAt: OLD_ISO, createdAt: RECENT_ISO });
    const { host } = createFakeHost({ workspaces: [...old, recent], agents: [] });
    const logs: string[] = [];
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, log: line => logs.push(line),
    });
    await coordinator.sweep(fakePaseo);
    expect(logs).toHaveLength(1);
    const line = logs[0]!;
    const report = JSON.parse(line.slice(line.indexOf("{")));
    expect(report.omitted).toBeGreaterThan(0);
    expect(report.retainedWorkspaces.length + report.omitted).toBe(old.length);
    expect(report.retainedWorkspaces[0]).toEqual({ workspaceId: old[0]!.id, reason: "opt_out_label" });
    expect(line).not.toContain(recent.id);
    expect(line).not.toContain("private");
  });

  test("explains expired holds with categories only, even for untrusted status and filenames", async () => {
    const dir = makeTempRepo();
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist", ".env.private-name"), "private-content");
    const { read, write } = scheduleFixture();
    write({ status: "private-status", target: { type: "agent", agentId: "private-agent" } });
    const workspaces = [
      makeWorkspace({ id: "private-files", workspaceKind: "worktree", worktreeSlug: "private", workspaceDirectory: dir }),
      makeWorkspace({ id: "private-job" }), makeWorkspace({ id: "private-error" }),
    ];
    const agents = [
      makeAgent({ id: "private-agent", workspaceId: "private-job" }),
      makeAgent({ workspaceId: "private-error", status: "closed", attentionReason: "error",
        attentionTimestamp: OLD_ISO, lastError: "private-message" }),
    ];
    const { host } = createFakeHost({ workspaces, agents });
    const logs: string[] = [];
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, listScheduleTargets: read, log: line => logs.push(line),
    });
    await coordinator.sweep(fakePaseo);
    const output = logs.join("\n");
    expect(output).not.toContain("private");
    expect(output).not.toContain(dir);
    expect(output).not.toContain(".env");
    expect(output).toContain("sensitive_path");
    expect(output).toContain("top_level_unacked_error");
    expect(output).toContain("unknown");
    write({ status: "active", target: { type: "agent", agentId: "private-agent" } });
    await coordinator.sweep(fakePaseo);
    expect(logs.at(-1)).toContain("active");
  });

  test("allows only a closed child's historical error with a verified settled local parent chain", async () => {
    const parent = makeAgent({ id: "parent", status: "closed", parentAgentId: "dispatcher" });
    const error = { attentionReason: "error", attentionTimestamp: OLD_ISO, lastError: "5h usage limit" };
    const labels = { "paseo.parent-agent-id": parent.id, "paseo.parent-server-id": "srv_test" };
    const child = makeAgent({ id: "child", status: "closed", labels, ...error });
    const agents = [parent, child];
    const { host, archivedIds } = createFakeHost({ workspaces: [makeWorkspace()], agents });
    const secrets: string[] = [];
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, log: () => {},
      getActiveSecretState: async () => ({ readable: true, workspaceIds: [], agentIds: secrets }),
    });
    const sweep = async () => (await coordinator.sweep(fakePaseo)).archived;
    for (const change of [
      { status: "idle" }, { status: "running" }, { waitingOn: 1 }, { activeTurn: {} }, { heartbeatCount: 1 },
      { labels: {} }, { parentAgentId: "conflicting" }, { labels: { ...labels, "paseo.parent-server-id": "other" } },
      { labels: { "paseo.parent-agent-id": "child" } }, { pendingPermissions: [{ kind: "tool" }] },
      { persistence: { metadata: { asyncQuestions: [{ item: { id: "q", questions: [{}] } }] } } },
      { metadata: { "ask-inbox.pendingCard": { cardId: "ask", createdAt: OLD_ISO, status: "pending",
        questions: [{ id: "q", number: 1, title: "Continue?", options: [], multiSelect: false, allowCustom: true }] } } },
    ]) {
      agents[1] = { ...child, ...change };
      expect(await sweep()).toEqual([]);
    }
    agents[1] = child;
    for (const change of [error, { status: "running" }, { parentAgentId: "child" }, { workspaceId: "elsewhere" },
      { workspaceId: null, cwd: "/tmp/demo" }, { archivedAt: OLD_ISO }]) {
      agents[0] = { ...parent, ...change };
      expect(await sweep()).toEqual([]);
    }
    agents[0] = parent;
    secrets.push(child.id);
    expect(await sweep()).toEqual([]);
    secrets.pop();
    expect(archivedIds).toEqual([]);
    expect(await sweep()).toEqual(["wks_1"]);
  });

  test("revalidates a closed child's error, parent link and unanswered text in the live timeline", async () => {
    const workspace = makeWorkspace();
    const parent = makeAgent();
    const child = makeAgent({ id: "child", status: "closed", parentAgentId: parent.id,
      metadata: { "ask-inbox.lastError": { message: "Usage limit", occurredAt: OLD_ISO, turnId: "old" } } });
    let page = {};
    let archives = 0;
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [workspace], pageInfo: { hasMore: false } }),
        ref: () => ({ refresh: async () => workspace, setMetadata: async () => {} }),
        archive: async () => { archives++; return { archivedAt: RECENT_ISO }; },
      },
      agents: {
        list: async () => ({ entries: [{ agent: parent }, { agent: child }], pageInfo: { hasMore: false } }),
        ref: (id: string) => ({ timeline: { refetch: async () => id === parent.id
          ? { entries: [], agent: parent } : { entries: [], agent: child, ...page } } }),
      },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as typeof fakePaseo;
    const coordinator = new IdleArchiveCoordinator({ ...archiveDeps(), log: () => {} });
    for (page of [
      { agent: { ...child, parentAgentId: null } }, { agent: { ...child, status: "running" } },
      { agent: { ...child, pendingPermissions: [{ kind: "tool" }] } }, { gap: true },
      { entries: [{ timestamp: OLD_ISO, item: { type: "assistant_message", text: "❓ 待你回复\nContinue?" } }] },
    ]) {
      await coordinator.sweep(paseo);
      expect(archives).toBe(0);
    }
    page = {};
    expect((await coordinator.sweep(paseo)).archived).toEqual([workspace.id]);
  });

  test("a newly started run during the metadata write stops archive", async () => {
    const { read, write } = scheduleFixture();
    const target = { type: "agent", agentId: "agt_1" };
    write({ status: "completed", target, runs: [] });
    let started = false;
    const { host, archivedIds } = createFakeHost({ workspaces: [makeWorkspace()], agents: [makeAgent()] });
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), log: () => {}, listScheduleTargets: read,
      createHost: () => ({ ...host, setMetadata: async () => {
        started = true;
        write({ status: "completed", target, runs: [{ status: "running" }] });
      } }),
    });
    const result = await coordinator.sweep(fakePaseo);
    expect(started).toBe(true);
    expect(archivedIds).toEqual([]);
    expect(result.skipped[0]?.reason).toBe("schedule_target");
  });

  test("a scheduled recheck can run without enabling ordinary idle archiving", async () => {
    let checks = 0;
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(),
      getConfig: () => makeConfig({ idleArchiveEnabled: false }),
      beforeSweep: async () => { checks++; },
      createHost: () => { throw new Error("unexpected idle archive"); },
    });
    expect((await coordinator.sweep(fakePaseo)).abortedReason).toBe("disabled");
    expect(checks).toBe(1);
    coordinator.dispose();
  });

  test("protects pending cards, 8+ day timeline questions, heartbeats, running lifecycle scripts, unsafe statuses, terminals, schedules, bots, pins, and keep labels", async () => {
    const workspaces: IdleArchiveWorkspace[] = [
      makeWorkspace({ id: "wks_done_card", name: "Has pending card despite done status" }),
      makeWorkspace({ id: "wks_old_q", name: "8-day-old unanswered text question" }),
      makeWorkspace({ id: "wks_open_tab", name: "Has open agent tab" }),
      makeWorkspace({ id: "wks_ws_hb", name: "Has workspace heartbeatCount", heartbeatCount: 2 }),
      makeWorkspace({ id: "wks_script", name: "Running lifecycle script", scripts: [{ lifecycle: "running" }] }),
      makeWorkspace({ id: "wks_attention", name: "Attention status", status: "attention" }),
      makeWorkspace({ id: "wks_failed", name: "Failed status", status: "failed" }),
      makeWorkspace({ id: "wks_terminal", name: "Has live terminal" }),
      makeWorkspace({ id: "wks_schedule", name: "Targeted by schedule" }),
      makeWorkspace({ id: "wks_bot", name: "Resident Bot" }),
      makeWorkspace({ id: "wks_pinned", name: "Pinned", pinnedAt: OLD_ISO }),
      makeWorkspace({ id: "wks_keep", name: "Opt-out", labels: ["keep"] }),
      makeWorkspace({ id: "wks_recent", name: "Recent", statusEnteredAt: RECENT_ISO, createdAt: RECENT_ISO }),
      makeWorkspace({ id: "wks_eligible", name: "Eligible idle workspace" }),
    ];
    const agents: IdleArchiveAgent[] = [
      makeAgent({ id: "agt_card", workspaceId: "wks_done_card" }),
      makeAgent({ id: "agt_old_q", workspaceId: "wks_old_q" }),
      makeAgent({
        id: "agt_tab",
        workspaceId: "wks_open_tab",
        labels: { "paseo.open-agent-tab.desktop": "true" },
      }),
      makeAgent({ id: "agt_term", workspaceId: "wks_terminal" }),
      makeAgent({ id: "agt_sched", workspaceId: "wks_schedule" }),
      makeAgent({
        id: "agt_bot",
        workspaceId: "wks_bot",
        metadata: { "personal-assistants.bot-id": "primary" },
      }),
      makeAgent({ id: "agt_eligible", workspaceId: "wks_eligible" }),
    ];
    const { host, archivedIds } = createFakeHost({
      workspaces,
      agents,
      terminals: [{ id: "term_1", workspaceId: "wks_terminal", status: "running" }],
      pendingTimelineAgentIds: new Set(["agt_old_q"]),
    });

    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot({
          items: [
            {
              kind: "structured-question",
              fingerprint: "fp_1",
              serverId: "srv_test",
              hostLabel: "Test",
              agentId: "agt_card",
              workspaceId: "wks_done_card",
              agentTitle: "Card Agent",
              workspaceTitle: "Card WS",
              provider: "antigravity",
              projectKey: "demo",
              projectLabel: "Demo",
              projectOrder: 10,
              isBot: false,
              scheduleId: null,
              askedAt: NOW_MS - 4 * DAY_MS,
              questions: [],
              precedingContext: "",
              replyPromptSummary: "",
              cardId: "card_1",
              createdAtIso: OLD_ISO,
              cardData: { cardId: "card_1", createdAt: OLD_ISO, questions: [], status: "pending" },
            },
          ],
        }),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(["agt_sched"]),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.archived).toEqual(["wks_open_tab", "wks_attention", "wks_eligible"]);
    expect(archivedIds).toEqual(result.archived);
    const skipById = new Map(result.skipped.map((s) => [s.workspaceId, s.reason]));
    expect(skipById.get("wks_done_card")).toBe("inbox_structured-question");
    expect(skipById.get("wks_old_q")).toBe("unanswered_timeline_question");
    expect(skipById.get("wks_ws_hb")).toBe("active_heartbeat");
    expect(skipById.get("wks_script")).toBe("script_running");
    expect(skipById.get("wks_failed")).toBe("status_failed");
    expect(skipById.get("wks_terminal")).toBe("live_terminal");
    expect(skipById.get("wks_schedule")).toBe("schedule_target");
    expect(skipById.get("wks_bot")).toBe("resident_bot");
    expect(skipById.get("wks_pinned")).toBe("pinned");
    expect(skipById.get("wks_keep")).toBe("opt_out_label");
  });

  test("rechecks attention and persistent tabs against the live timeline before deleting a worktree", async () => {
    const directory = makeTempRepo();
    mkdirSync(join(directory, ".wrangler"));
    writeFileSync(join(directory, ".wrangler", "output.js"), "");
    const tab = { "paseo.open-agent-tab.client": "true" };
    const workspace = makeWorkspace({ workspaceKind: "worktree", worktreeSlug: "feature",
      workspaceDirectory: directory, status: "attention", metadata: tab });
    const agent = makeAgent({ status: "closed", labels: tab, metadata: tab });
    let page = {};
    let reads = 0;
    let archived = false;
    let inFlight = () => {};
    const paseo = {
      workspaces: {
        list: async () => ({ entries: [workspace], pageInfo: { hasMore: false } }),
        ref: () => ({ refresh: async () => workspace, setMetadata: async () => {} }),
        archive: async () => {
          archived = true;
          return { archivedAt: new Date(NOW_MS).toISOString() };
        },
      },
      agents: {
        list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }),
        ref: () => ({
          refresh: async () => ({ agent }),
          timeline: { refetch: async () => {
            if (++reads === 2) inFlight();
            return { entries: [], agent, ...page };
          } },
        }),
      },
      terminals: { list: async () => ({ entries: [] }) },
    } as unknown as typeof fakePaseo;
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), log: () => {},
    });
    for (const state of [
      { gap: true }, { staleCursor: true }, { agent: { ...agent, pendingPermissions: [{ kind: "tool" }] } },
      { entries: [{ timestamp: OLD_ISO, item: { type: "assistant_message", text: "❓ 待你回复\nNext step?" } }] },
    ]) {
      reads = 0;
      page = {};
      inFlight = () => { page = state; };
      await coordinator.sweep(paseo);
      expect(archived).toBe(false);
    }
    reads = 0;
    page = {};
    inFlight = () => { writeFileSync(join(directory, ".wrangler", ".env"), "local"); };
    await coordinator.sweep(paseo);
    expect(archived).toBe(false);
    rmSync(join(directory, ".wrangler", ".env"), { force: true });
    inFlight = () => {};
    expect((await coordinator.sweep(paseo)).archived).toEqual([workspace.id]);
    expect(archived).toBe(true);
  });

  test("attention remains protected across busy, waiting, and late input transitions", async () => {
    const workspace = makeWorkspace({ status: "attention", workspaceKind: "worktree", worktreeSlug: "example" });
    const members = [makeAgent({ status: "closed" })];
    const workspaces = [workspace];
    const terminals: IdleArchiveTerminal[] = [];
    const questions = new Set<string>();
    const { host, archivedIds } = createFakeHost({ agents: members, workspaces, terminals, pendingTimelineAgentIds: questions });
    const annotations: string[] = [];
    const targets = { readable: true, workspaceIds: new Set<string>(), agentIds: new Set<string>(), cwds: new Set<string>() };
    let onPrepare = () => {};
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(), createHost: () => host, log: () => {},
      listScheduleTargets: async () => targets,
      getPendingAnnotationState: async () => ({ readable: true, agentIds: annotations }),
      prepareWorktree: async () => { onPrepare(); return { action: "clean" }; },
    });
    const stays = async () => {
      await coordinator.sweep(fakePaseo);
      expect(archivedIds).toEqual([]);
    };
    for (const change of [
      ...["waiting", "running", "needs_input", "failed", "other", null].map(status => ({ status })),
      { waitingOn: 1 }, { setupStatus: "running" }, { pinnedAt: OLD_ISO }, { labels: ["keep"] },
      { labels: ['  "keep"  '] },
      { heartbeatCount: 1 }, { scripts: [{ lifecycle: "running" }] }, { lastUserMessageAt: RECENT_ISO },
    ]) {
      workspaces[0] = { ...workspace, ...change };
      await stays();
    }
    workspaces[0] = workspace;
    for (const change of [
      ...["waiting", "initializing", "running", "error", "needs_input"].map(status => ({ status })),
      { waitingOn: 1 }, { localWaitingOn: 1 }, { heartbeatCount: 1 }, { activeTurn: {} },
      { backgroundWork: { count: 1 } }, { pendingPermissions: [{ kind: "tool" }] },
      { attentionReason: "error", attentionTimestamp: OLD_ISO }, { attentionReason: "permission" },
      { metadata: { "personal-assistants.bot-id": "primary" } },
      { labels: { '"paseo-bots.bot"': "bot" } },
      { labels: { "bot-identity.id": "custom", "bot-identity.role": '"resident"' } },
      { labels: { '"paseo.parent-server-id"': "remote" } },
      { persistence: { metadata: { asyncQuestions: [{ item: { id: "q", questions: [{}] } }] } } },
    ]) {
      members.push(makeAgent({ ...change, id: "sibling" }));
      await stays();
      members.pop();
    }
    members.push(makeAgent({ id: "background", background: true }));
    questions.add("background");
    await stays();
    questions.clear();
    members.pop();
    for (const workspaceDirectory of ["/tmp/demo", "/tmp/demo/child", "/tmp"]) {
      workspaces.push(makeWorkspace({ id: "other", workspaceDirectory, status: "running" }));
      await stays();
      workspaces.pop();
    }
    targets.cwds.add("/tmp/demo/subdir");
    await stays();
    targets.cwds.clear();
    terminals.push({ cwd: "/tmp/demo/subdir", status: "running" });
    await stays();
    terminals.pop();
    onPrepare = () => { annotations[0] = "agt_1"; };
    await stays();
    annotations.pop();
    onPrepare = () => {};
    await coordinator.sweep(fakePaseo);
    expect(archivedIds).toEqual([workspace.id]);
  });

  test("aborts fail-closed when pagination is incomplete or terminals are unreadable", async () => {
    const { host, archivedIds } = createFakeHost({
      workspaces: [makeWorkspace({ id: "wks_eligible" })],
      agents: [makeAgent({ id: "agt_1", workspaceId: "wks_eligible" })],
      completeAgents: false,
    });
    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot(),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.abortedReason).toBe("incomplete_enumeration");
    expect(archivedIds).toEqual([]);
  });

  test("a snapshot cannot replace a new index entry during its last safety check", async () => {
    const dir = makeTempRepo();
    const before = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "snapshot");
    let checks = 0;
    const result = await prepareWorktreeForArchive(dir, {
      allowSnapshot: true,
      reverifySafe: async () => {
        if (++checks === 2) {
          writeFileSync(join(dir, "README.md"), "new stage");
          git(dir, "add", "README.md");
          writeFileSync(join(dir, "README.md"), "snapshot");
        }
        return true;
      },
    });
    expect(git(dir, "show", ":README.md")).toBe("new stage");
    expect(git(dir, "rev-parse", "HEAD")).toBe(before);
    expect(result.action).toBe("skip");
  });

  test("a rollback leaves newly staged work intact when the worktree copy has changed again", async () => {
    const dir = makeTempRepo();
    writeFileSync(join(dir, "README.md"), "before");
    const snapshot = await prepareWorktreeForArchive(dir, { allowSnapshot: true, reverifySafe: async () => true });
    if (snapshot.action !== "snapshotted") throw new Error("Expected a snapshot");
    writeFileSync(join(dir, "README.md"), "new stage");
    git(dir, "add", "README.md");
    writeFileSync(join(dir, "README.md"), "new unstaged");
    await rollbackWorktreeSnapshot(snapshot.receipt);
    expect(git(dir, "show", ":README.md")).toBe("new stage");
  });

  test("rolls back WIP snapshot if daemon returns archive warnings", async () => {
    const dir = makeTempRepo();
    git(dir, "checkout", "-b", "explore/rollback-test");
    const beforeHead = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "README.md"), "unsaved\n");

    const { host } = createFakeHost({
      workspaces: [
        makeWorkspace({
          id: "wks_wt",
          workspaceKind: "worktree",
          worktreeSlug: "rollback-test",
          workspaceDirectory: dir,
        }),
      ],
      agents: [makeAgent({ id: "agt_1", workspaceId: "wks_wt" })],
      archiveResult: { warnings: ["unmerged changes warning"] },
    });

    const coordinator = new IdleArchiveCoordinator({
      getConfig: () => makeConfig(),
      getInboxSnapshot: async () => ({
        snapshot: makeSnapshot(),
        incomplete: false,
        failedAgentIds: new Set(),
      }),
      getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
      listScheduleTargets: async () => ({
        readable: true,
        agentIds: new Set(),
        workspaceIds: new Set(),
        cwds: new Set(),
      }),
      createHost: () => host,
      now: () => NOW_MS,
      log: () => {},
      warn: () => {},
    });

    const result = await coordinator.sweep(fakePaseo);
    expect(result.archived).toEqual([]);
    expect(result.failed).toEqual([{ workspaceId: "wks_wt", error: "archive_warnings" }]);
    expect(git(dir, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(dir, "status", "--porcelain")).toContain("README.md");
  });

  describe("workspace protection across metadata writes", () => {
    const scenarios: Array<{
      readonly label: string;
      readonly expectedReason: string;
      readonly mutate: (state: {
        workspace: IdleArchiveWorkspace;
        terminals: IdleArchiveTerminal[];
        setEnabled: (v: boolean) => void;
      }) => void;
    }> = [
      {
        label: "a new file lands after the worktree snapshot",
        expectedReason: "dirty",
        mutate: ({ workspace }) => {
          writeFileSync(join(workspace.workspaceDirectory!, "late.txt"), "keep");
        },
      },
      {
        label: "pinned during setMetadata",
        expectedReason: "pinned",
        mutate: ({ workspace }) => {
          Object.assign(workspace, { pinnedAt: RECENT_ISO });
        },
      },
      {
        label: "opt-out keep label added during setMetadata",
        expectedReason: "opt_out_label",
        mutate: ({ workspace }) => {
          Object.assign(workspace, { labels: ["keep"] });
        },
      },
      {
        label: "workspace became active during setMetadata",
        expectedReason: "status_running",
        mutate: ({ workspace }) => {
          Object.assign(workspace, { status: "running" });
        },
      },
      {
        label: "recent user message during setMetadata",
        expectedReason: "recent",
        mutate: ({ workspace }) => {
          Object.assign(workspace, { lastUserMessageAt: RECENT_ISO });
        },
      },
      {
        label: "live terminal opened during setMetadata",
        expectedReason: "live_terminal",
        mutate: ({ terminals }) => {
          terminals.push({ id: "term_toctou", workspaceId: "wks_toctou", status: "running" });
        },
      },
      {
        label: "idleArchiveEnabled disabled during setMetadata",
        expectedReason: "disabled",
        mutate: ({ setEnabled }) => {
          setEnabled(false);
        },
      },
    ];

    test.each(scenarios)("$label", async (scenario) => {
      const dir = makeTempRepo();
      const beforeHead = git(dir, "rev-parse", "HEAD");
      writeFileSync(join(dir, "README.md"), "unsaved-work\n");

      const workspace = makeWorkspace({
        id: "wks_toctou",
        workspaceKind: "worktree",
        worktreeSlug: "ai1-toctou",
        workspaceDirectory: dir,
      });
      const terminals: IdleArchiveTerminal[] = [];
      let enabled = true;
      const { host, archivedIds } = createFakeHost({
        workspaces: [workspace],
        agents: [makeAgent({ id: "agt_1", workspaceId: "wks_toctou" })],
        terminals,
      });
      const coordinator = new IdleArchiveCoordinator({
        ...archiveDeps(),
        getConfig: () => makeConfig({ idleArchiveEnabled: enabled }),
        log: () => {},
        warn: () => {},
        createHost: () => ({
          ...host,
          setMetadata: async () => {
            scenario.mutate({
              workspace,
              terminals,
              setEnabled: (v) => {
                enabled = v;
              },
            });
          },
        }),
      });

      const result = await coordinator.sweep(fakePaseo);
      expect(archivedIds, scenario.label).toEqual([]);
      expect(result.archived, scenario.label).toEqual([]);
      expect(result.skipped[0]?.reason, scenario.label).toBe(scenario.expectedReason);
      // WIP snapshot taken before setMetadata must also be rolled back cleanly.
      expect(git(dir, "rev-parse", "HEAD"), scenario.label).toBe(beforeHead);
      expect(git(dir, "status", "--porcelain"), scenario.label).toContain("README.md");
    });
  });

  test("archives unchanged workspaces after metadata writes", async () => {
    const unchanged = makeWorkspace({ id: "wks_ok" });
    const { host: okHost, archivedIds: okArchived } = createFakeHost({
      workspaces: [unchanged],
      agents: [makeAgent({ id: "agt_ok", workspaceId: "wks_ok" })],
    });
    const okCoord = new IdleArchiveCoordinator({
      ...archiveDeps(),
      createHost: () => okHost,
      log: () => {},
      warn: () => {},
    });
    const okRes = await okCoord.sweep(fakePaseo);
    expect(okRes.archived).toEqual(["wks_ok"]);
    expect(okArchived).toEqual(["wks_ok"]);
  });

  test("blocks workspaces with active/failed/uncertain outbox entries, archives unaffected siblings, and fails closed when outbox is unreadable (H6)", async () => {
    const blockedWs = makeWorkspace({ id: "wks_outbox_blocked" });
    const cleanWs = makeWorkspace({ id: "wks_outbox_clean" });
    const blockedAgent = makeAgent({ id: "agt_outbox_blocked", workspaceId: blockedWs.id });
    const cleanAgent = makeAgent({ id: "agt_outbox_clean", workspaceId: cleanWs.id });

    let outboxState: { readable: boolean; agentIds: string[] } = {
      readable: false,
      agentIds: [],
    };
    const { host, archivedIds } = createFakeHost({
      workspaces: [blockedWs, cleanWs],
      agents: [blockedAgent, cleanAgent],
    });
    const coordinator = new IdleArchiveCoordinator({
      ...archiveDeps(),
      getActiveOutboxState: async () => outboxState,
      createHost: () => host,
      log: () => {},
      warn: () => {},
    });

    // 1. Unreadable outbox fails closed across the entire sweep.
    const unreadable = await coordinator.sweep(fakePaseo);
    expect(unreadable.abortedReason).toBe("outbox_unreadable");
    expect(unreadable.archived).toEqual([]);
    expect(archivedIds).toEqual([]);

    // 2. Readable outbox blocks ONLY the workspace holding an outbox entry while archiving the clean sibling.
    outboxState = { readable: true, agentIds: [blockedAgent.id] };
    const paired = await coordinator.sweep(fakePaseo);
    expect(paired.abortedReason).toBeUndefined();
    expect(paired.archived).toEqual([cleanWs.id]);
    expect(paired.skipped).toContainEqual(
      expect.objectContaining({ workspaceId: blockedWs.id, reason: "active_outbox" }),
    );

    // 3. Clearing the outbox entry releases the latch on the next sweep without restart.
    outboxState = { readable: true, agentIds: [] };
    const recovered = await coordinator.sweep(fakePaseo);
    expect(recovered.archived).toContain(blockedWs.id);
  });
});
