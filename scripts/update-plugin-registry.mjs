#!/usr/bin/env node
// Deterministic per-plugin static Paseo Registry updater and verifier.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REGISTRY_OWNER = "byheaven";
export const DEFAULT_SOURCE_REMOTE = "https://github.com/byheaven/paseo-plugins.git";
export const DEFAULT_NOREPLY_EMAIL = "30173023+byheaven@users.noreply.github.com";
export const DEFAULT_PLUGINS = Object.freeze([
  "paseo-ask-inbox",
  "paseo-design-canvas",
  "paseo-idle-compact",
  "paseo-smart-router",
]);

const SHA40_RE = /^[0-9a-f]{40}$/;
const AUTO_COMMIT_SUBJECT_RE =
  /^chore\(registry\): update [a-z0-9-]+(?:, [a-z0-9-]+)* to [0-9a-f]{7}$/;
const PRIVATE_PATTERNS = [
  { label: "local home path", re: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[A-Za-z0-9._-]+/ },
  { label: "Tailscale IP", re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/ },
  {
    label: "private LAN IP",
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
  },
  { label: "local mDNS hostname", re: /\b[A-Za-z0-9][A-Za-z0-9-]*\.local\b/i },
  { label: "internal Paseo ID", re: /\b(?:srv|wks|prj|hst)_[A-Za-z0-9_-]{6,}\b/ },
  { label: "private key material", re: /BEGIN [A-Z0-9 ]*PRIVATE KEY/ },
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function manifestRelativePath(pluginId, owner = DEFAULT_REGISTRY_OWNER) {
  return path.posix.join("plugins", owner, `${pluginId}.json`);
}

export function buildManifest(
  pluginId,
  commit,
  { owner = DEFAULT_REGISTRY_OWNER, sourceRemote = DEFAULT_SOURCE_REMOTE } = {},
) {
  return {
    id: `${owner}/${pluginId}`,
    artifact: {
      kind: "git",
      remote: sourceRemote,
      commit,
      pluginPath: `plugins/${pluginId}`,
    },
  };
}

export function formatManifest(pluginId, commit, options = {}) {
  const manifest = buildManifest(pluginId, commit, options);
  validateManifest(pluginId, manifest, options);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function validateManifest(
  pluginId,
  manifest,
  { owner = DEFAULT_REGISTRY_OWNER, sourceRemote = DEFAULT_SOURCE_REMOTE } = {},
) {
  const label = manifestRelativePath(pluginId, owner);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`${label}: expected a JSON object matching Paseo RegistryInstallDocumentSchema`);
  }
  const topKeys = Object.keys(manifest).sort();
  if (topKeys.length !== 2 || topKeys[0] !== "artifact" || topKeys[1] !== "id") {
    throw new Error(`${label}: unexpected top-level keys [${topKeys.join(", ")}] (expected only id, artifact)`);
  }
  const expectedId = `${owner}/${pluginId}`;
  if (manifest.id !== expectedId) {
    throw new Error(`${label}: id "${manifest.id}" must equal "${expectedId}"`);
  }
  const { artifact } = manifest;
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    throw new Error(`${label}: artifact must be a JSON object`);
  }
  const artKeys = Object.keys(artifact).sort();
  const expectedArtKeys = ["commit", "kind", "pluginPath", "remote"];
  if (artKeys.length !== expectedArtKeys.length || artKeys.some((k, i) => k !== expectedArtKeys[i])) {
    throw new Error(
      `${label}: unexpected artifact keys [${artKeys.join(", ")}] (expected ${expectedArtKeys.join(", ")})`,
    );
  }
  if (artifact.kind !== "git") {
    throw new Error(`${label}: artifact.kind "${artifact.kind}" must be "git"`);
  }
  if (artifact.remote !== sourceRemote) {
    throw new Error(`${label}: artifact.remote "${artifact.remote}" must equal "${sourceRemote}"`);
  }
  if (typeof artifact.commit !== "string" || !SHA40_RE.test(artifact.commit)) {
    throw new Error(`${label}: artifact.commit "${artifact.commit}" must be a 40-char lowercase hex SHA`);
  }
  const expectedPath = `plugins/${pluginId}`;
  if (artifact.pluginPath !== expectedPath) {
    throw new Error(`${label}: artifact.pluginPath "${artifact.pluginPath}" must equal "${expectedPath}"`);
  }
  return manifest;
}

function runGit(cwd, args, { allowExitCodes = [0] } = {}) {
  try {
    const stdout = execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout: stdout.replace(/\n$/, ""), stderr: "" };
  } catch (error) {
    const exitCode = typeof error.status === "number" ? error.status : 1;
    if (allowExitCodes.includes(exitCode)) {
      return {
        exitCode,
        stdout: String(error.stdout ?? "").replace(/\n$/, ""),
        stderr: String(error.stderr ?? "").trim(),
      };
    }
    const detail = String(error.stderr ?? error.message ?? error).trim();
    throw new Error(`git -C ${cwd} ${args.join(" ")} failed (exit ${exitCode}): ${detail}`);
  }
}

function assertRawCommitObject(sourceRepo, sha, label) {
  if (!SHA40_RE.test(sha)) {
    throw new Error(`${label}: expected a 40-char commit SHA (got "${sha}")`);
  }
  const res = runGit(sourceRepo, ["cat-file", "-t", sha], { allowExitCodes: [0, 128] });
  if (res.exitCode !== 0 || res.stdout.trim() !== "commit") {
    throw new Error(
      `${label}: object ${sha} must be a raw Git commit (got "${res.stdout.trim() || "missing"}"); annotated tags and non-commit objects are rejected`,
    );
  }
  return sha;
}

function resolveCommit(sourceRepo, ref, label = `target ref "${ref}"`) {
  const { stdout } = runGit(sourceRepo, ["rev-parse", "--verify", ref]);
  return assertRawCommitObject(sourceRepo, stdout.trim(), label);
}

function resolveOptionalCommit(sourceRepo, ref) {
  const res = runGit(sourceRepo, ["rev-parse", "--verify", ref], {
    allowExitCodes: [0, 128],
  });
  if (res.exitCode !== 0 || !SHA40_RE.test(res.stdout.trim())) return null;
  const sha = res.stdout.trim();
  const typeRes = runGit(sourceRepo, ["cat-file", "-t", sha], { allowExitCodes: [0, 128] });
  return typeRes.exitCode === 0 && typeRes.stdout.trim() === "commit" ? sha : null;
}

function resolveCanonicalMainCommit(sourceRepo, mainRef) {
  if (mainRef) return resolveCommit(sourceRepo, mainRef, `main ref "${mainRef}"`);
  const resolved =
    resolveOptionalCommit(sourceRepo, "refs/remotes/origin/main") ??
    resolveOptionalCommit(sourceRepo, "refs/heads/main");
  if (!resolved) {
    throw new Error(
      `Cannot resolve canonical main commit in ${sourceRepo}; ensure refs/remotes/origin/main or refs/heads/main exists with fetch-depth: 0`,
    );
  }
  return resolved;
}

function resolvePluginTree(sourceRepo, commit, pluginId) {
  const rel = `plugins/${pluginId}`;
  const res = runGit(sourceRepo, ["ls-tree", "-d", commit, "--", rel], { allowExitCodes: [0, 128] });
  if (res.exitCode !== 0 || !res.stdout) {
    throw new Error(
      `Plugin subtree "${rel}" is missing at commit ${commit}; verify plugins list and checkout fetch-depth: 0`,
    );
  }
  const match = /^\d+\s+tree\s+([0-9a-f]{40})\t(.+)$/.exec(res.stdout.split("\n")[0] ?? "");
  if (!match || match[2] !== rel) {
    throw new Error(
      `Plugin path "${rel}" at commit ${commit} is not a Git tree directory (got "${res.stdout}")`,
    );
  }
  return match[1];
}

function isAncestor(sourceRepo, ancestorSha, descendantSha) {
  const res = runGit(sourceRepo, ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
    allowExitCodes: [0, 1, 128],
  });
  return res.exitCode === 0;
}

function latestCommitTouchingPlugin(sourceRepo, targetSha, pluginId) {
  const { stdout } = runGit(sourceRepo, ["log", "-n", "1", "--format=%H", targetSha, "--", `plugins/${pluginId}`]);
  const sha = stdout.trim();
  return assertRawCommitObject(sourceRepo, sha, `latest commit for plugins/${pluginId}`);
}

function allowedRepoPaths(plugins, owner) {
  const set = new Set([".nojekyll", "README.md"]);
  for (const pluginId of plugins) {
    set.add(manifestRelativePath(pluginId, owner));
  }
  return set;
}

function assertSafeRegistryWorktree(absRegistry, { owner, plugins }) {
  if (!existsSync(absRegistry)) return;
  const rootStat = lstatSync(absRegistry);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Registry directory ${absRegistry} must be a real directory (symlinks forbidden)`);
  }
  const allowedFiles = allowedRepoPaths(plugins, owner);
  const allowedDirs = new Set(["plugins", path.posix.join("plugins", owner)]);

  function walk(dirPath, relPrefix) {
    for (const entry of readdirSync(dirPath)) {
      if (relPrefix === "" && entry === ".git") continue;
      const relPosix = relPrefix ? `${relPrefix}/${entry}` : entry;
      const fullPath = path.join(dirPath, entry);
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        throw new Error(`Registry path "${relPosix}" is a symlink; symlinks are forbidden in static registry`);
      }
      if (info.isDirectory()) {
        if (!allowedDirs.has(relPosix)) {
          throw new Error(`Registry contains unexpected directory "${relPosix}" outside manifest allowlist`);
        }
        walk(fullPath, relPosix);
        continue;
      }
      if (!info.isFile()) {
        throw new Error(`Registry path "${relPosix}" must be a regular file`);
      }
      if (!allowedFiles.has(relPosix)) {
        throw new Error(`Registry contains unexpected file "${relPosix}" outside manifest allowlist`);
      }
    }
  }

  walk(absRegistry, "");
}

function writeAtomic(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

export function updatePluginRegistry({
  sourceRepo = ".",
  registryDir,
  targetRef = "HEAD",
  mainRef = null,
  plugins = DEFAULT_PLUGINS,
  owner = DEFAULT_REGISTRY_OWNER,
  sourceRemote = DEFAULT_SOURCE_REMOTE,
  bootstrap = false,
  dryRun = false,
} = {}) {
  if (!registryDir) {
    throw new Error("registryDir is required; pass --registry-dir <path>");
  }
  const absSource = path.resolve(sourceRepo);
  const absRegistry = path.resolve(registryDir);

  assertSafeRegistryWorktree(absRegistry, { owner, plugins });

  const canonicalMainSha = resolveCanonicalMainCommit(absSource, mainRef);
  const targetSha = resolveCommit(absSource, targetRef);

  // Reject discarded or unmerged commits not reachable from canonical main.
  if (!isAncestor(absSource, targetSha, canonicalMainSha)) {
    throw new Error(
      `Target commit ${targetSha} is not an ancestor of canonical main ${canonicalMainSha}; refusing to publish unmerged or rewritten history`,
    );
  }

  // Validate every existing manifest upfront (fail-closed on missing/malformed/non-commit/non-ancestor pins)
  // before deciding whether the entire run is superseded or publishing any file.
  const existingPins = new Map();
  let anyPinNewerThanTarget = false;

  for (const pluginId of plugins) {
    const relPath = manifestRelativePath(pluginId, owner);
    const fullPath = path.join(absRegistry, relPath);
    resolvePluginTree(absSource, targetSha, pluginId);

    if (!existsSync(fullPath)) {
      if (!bootstrap) {
        throw new Error(
          `Missing manifest ${relPath} in ${absRegistry}; refusing partial publish (pass --bootstrap for initial setup)`,
        );
      }
      existingPins.set(pluginId, null);
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(readFileSync(fullPath, "utf8"));
    } catch (error) {
      throw new Error(`${relPath}: invalid JSON (${error.message}); repair manifest before publishing`);
    }
    validateManifest(pluginId, parsed, { owner, sourceRemote });
    const prevCommit = assertRawCommitObject(absSource, parsed.artifact.commit, relPath);

    if (!isAncestor(absSource, prevCommit, canonicalMainSha)) {
      throw new Error(
        `${relPath}: pinned commit ${prevCommit} is not an ancestor of canonical main ${canonicalMainSha}; refusing to advance from unmerged or rewritten history`,
      );
    }
    if (prevCommit !== targetSha && isAncestor(absSource, targetSha, prevCommit)) {
      if (bootstrap) {
        throw new Error(
          `${relPath}: existing manifest pin ${prevCommit} is newer than target ${targetSha}; refusing --bootstrap downgrade (pass a target at or after all existing pins)`,
        );
      }
      anyPinNewerThanTarget = true;
    } else if (prevCommit !== targetSha && !isAncestor(absSource, prevCommit, targetSha)) {
      throw new Error(
        `${relPath}: pinned commit ${prevCommit} is not an ancestor of target ${targetSha}; ensure full git history (fetch-depth: 0) and linear main history`,
      );
    }
    existingPins.set(pluginId, prevCommit);
  }

  // Publish-level staleness guard: if canonical main has moved past targetSha (or any published pin
  // is already ahead of targetSha), skip the entire stale run cleanly so an out-of-order older CI run
  // can never republish code that a newer main commit already reverted.
  const superseded = !bootstrap && (targetSha !== canonicalMainSha || anyPinNewerThanTarget);
  if (superseded) {
    const results = [];
    const pins = {};
    for (const pluginId of plugins) {
      const relPath = manifestRelativePath(pluginId, owner);
      const prevCommit = existingPins.get(pluginId);
      results.push({
        pluginId,
        relPath,
        status: "superseded",
        previousCommit: prevCommit,
        commit: prevCommit,
      });
      pins[pluginId] = prevCommit;
    }
    return {
      targetSha,
      canonicalMainSha,
      owner,
      sourceRemote,
      dryRun,
      superseded: true,
      updated: [],
      results,
      pins,
    };
  }

  const results = [];
  const updated = [];
  const pins = {};
  const pendingWrites = [];

  for (const pluginId of plugins) {
    const relPath = manifestRelativePath(pluginId, owner);
    const fullPath = path.join(absRegistry, relPath);
    const targetTree = resolvePluginTree(absSource, targetSha, pluginId);
    const prevCommit = existingPins.get(pluginId);

    if (prevCommit === null) {
      const initialSha = latestCommitTouchingPlugin(absSource, targetSha, pluginId);
      const formatted = formatManifest(pluginId, initialSha, { owner, sourceRemote });
      pendingWrites.push({ fullPath, content: formatted });
      const entry = {
        pluginId,
        relPath,
        status: "bootstrapped",
        previousCommit: null,
        commit: initialSha,
      };
      results.push(entry);
      updated.push(entry);
      pins[pluginId] = initialSha;
      continue;
    }

    if (prevCommit === targetSha) {
      results.push({ pluginId, relPath, status: "unchanged", previousCommit: prevCommit, commit: prevCommit });
      pins[pluginId] = prevCommit;
      continue;
    }

    if (!isAncestor(absSource, prevCommit, targetSha)) {
      throw new Error(
        `${relPath}: refusing to overwrite existing pin ${prevCommit} with non-descendant target ${targetSha}`,
      );
    }

    // Compare plugin subtree tree hashes so cross-plugin moves, deletions, mode changes, and
    // synced common/ copies are all detected accurately with zero rename blind spots.
    const prevTree = resolvePluginTree(absSource, prevCommit, pluginId);
    if (prevTree === targetTree) {
      results.push({ pluginId, relPath, status: "unchanged", previousCommit: prevCommit, commit: prevCommit });
      pins[pluginId] = prevCommit;
      continue;
    }

    const formatted = formatManifest(pluginId, targetSha, { owner, sourceRemote });
    pendingWrites.push({ fullPath, content: formatted });
    const entry = {
      pluginId,
      relPath,
      status: "updated",
      previousCommit: prevCommit,
      commit: targetSha,
    };
    results.push(entry);
    updated.push(entry);
    pins[pluginId] = targetSha;
  }

  // Write only after all plugins validate cleanly so a failure leaves the registry untouched.
  if (!dryRun) {
    for (const { fullPath, content } of pendingWrites) {
      writeAtomic(fullPath, content);
    }
  }

  return {
    targetSha,
    canonicalMainSha,
    owner,
    sourceRemote,
    dryRun,
    superseded: false,
    updated,
    results,
    pins,
  };
}

function assertNoPrivateData(text, contextLabel, allowedEmail) {
  for (const { label, re } of PRIVATE_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`${contextLabel}: contains forbidden ${label}`);
    }
  }
  const emails = text.match(EMAIL_RE) ?? [];
  for (const email of emails) {
    if (email !== allowedEmail) {
      throw new Error(`${contextLabel}: contains unexpected email "${email}" (only "${allowedEmail}" is permitted)`);
    }
  }
}

export function assertCleanRegistryCommit({
  registryDir,
  commitRef = "HEAD",
  plugins = DEFAULT_PLUGINS,
  owner = DEFAULT_REGISTRY_OWNER,
  sourceRemote = DEFAULT_SOURCE_REMOTE,
  expectedEmail = DEFAULT_NOREPLY_EMAIL,
  allowBootstrapFiles = false,
} = {}) {
  const absRegistry = path.resolve(registryDir);
  const commitSha = resolveCommit(absRegistry, commitRef, `registry commit "${commitRef}"`);

  const { stdout: meta } = runGit(absRegistry, [
    "show",
    "-s",
    "--format=%an%n%ae%n%cn%n%ce%n%s%n%B",
    commitSha,
  ]);
  const [authorName, authorEmail, committerName, committerEmail, subject, ...bodyLines] = meta.split("\n");
  if (authorEmail !== expectedEmail) {
    throw new Error(
      `Registry commit ${commitSha} author (${authorName} <${authorEmail}>) must use ${expectedEmail}`,
    );
  }
  if (committerEmail !== expectedEmail) {
    throw new Error(
      `Registry commit ${commitSha} committer (${committerName} <${committerEmail}>) must use ${expectedEmail}`,
    );
  }
  assertNoPrivateData(bodyLines.join("\n"), `commit message ${commitSha}`, expectedEmail);
  if (!allowBootstrapFiles && !AUTO_COMMIT_SUBJECT_RE.test(subject)) {
    throw new Error(
      `Registry commit ${commitSha} subject "${subject}" must match automated template "chore(registry): update <plugins> to <7-hex>"`,
    );
  }

  const allowedChanged = new Set(plugins.map((id) => manifestRelativePath(id, owner)));
  if (allowBootstrapFiles) {
    allowedChanged.add(".nojekyll");
    allowedChanged.add("README.md");
  }
  const allowedTreePaths = allowedRepoPaths(plugins, owner);

  // Inspect the Git commit object directly (never trust working-tree files on disk).
  const { stdout: changedRaw } = runGit(absRegistry, [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "--root",
    commitSha,
  ]);
  const changedFiles = changedRaw ? changedRaw.split("\n").filter(Boolean) : [];
  if (changedFiles.length === 0) {
    throw new Error(`Registry commit ${commitSha} changed zero files`);
  }
  for (const relPath of changedFiles) {
    if (!allowedChanged.has(relPath)) {
      throw new Error(`Registry commit ${commitSha} touched unexpected file "${relPath}" outside manifest allowlist`);
    }
  }

  const { stdout: treeRaw } = runGit(absRegistry, ["ls-tree", "-r", commitSha]);
  const treeLines = treeRaw ? treeRaw.split("\n").filter(Boolean) : [];
  const treeEntries = new Map();
  for (const line of treeLines) {
    const match = /^(\d{6})\s+(\S+)\s+([0-9a-f]{40})\t(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Unexpected git ls-tree output in ${commitSha}: "${line}"`);
    }
    const [, mode, objType, blobSha, relPath] = match;
    if (mode !== "100644" || objType !== "blob") {
      throw new Error(
        `Registry commit ${commitSha} path "${relPath}" has forbidden mode/type "${mode} ${objType}" (only regular 100644 blobs are allowed; symlinks forbidden)`,
      );
    }
    if (!allowedTreePaths.has(relPath)) {
      throw new Error(
        `Registry commit ${commitSha} contains unexpected file "${relPath}" outside static registry allowlist`,
      );
    }
    const { stdout: content } = runGit(absRegistry, ["cat-file", "-p", blobSha]);
    assertNoPrivateData(content, `${commitSha}:${relPath}`, expectedEmail);
    treeEntries.set(relPath, content);
  }

  // Validate all four manifests inside the commit tree itself.
  for (const pluginId of plugins) {
    const relPath = manifestRelativePath(pluginId, owner);
    const content = treeEntries.get(relPath);
    if (content === undefined) {
      throw new Error(`Registry commit ${commitSha} is missing required manifest "${relPath}"`);
    }
    validateManifest(pluginId, JSON.parse(content), { owner, sourceRemote });
  }
}

function isRedirectError(error) {
  const msg = `${error?.message ?? ""} ${error?.cause?.message ?? ""}`;
  return /redirect/i.test(msg);
}

export async function verifyPublishedManifests({
  baseUrl,
  expected,
  owner = DEFAULT_REGISTRY_OWNER,
  sourceRemote = DEFAULT_SOURCE_REMOTE,
  timeoutMs = 180_000,
  pollIntervalMs = 3_000,
} = {}) {
  if (!baseUrl) {
    throw new Error("baseUrl is required; pass --verify-urls <https://host>");
  }
  const entries = Object.entries(expected ?? {});
  if (entries.length === 0) {
    throw new Error("No expected plugin commits provided for URL verification");
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  const deadline = Date.now() + timeoutMs;
  let lastMismatch = "no response received";

  while (true) {
    const remainingBeforeAttempt = deadline - Date.now();
    if (remainingBeforeAttempt <= 0) {
      throw new Error(`Timed out verifying published manifests at ${cleanBase}: ${lastMismatch}`);
    }

    let allMatched = true;
    const mismatches = [];

    for (const [pluginId, expectedCommit] of entries) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        allMatched = false;
        mismatches.push(`${pluginId}: total timeout budget exhausted`);
        break;
      }

      const url = `${cleanBase}/${manifestRelativePath(pluginId, owner)}`;
      let response;
      try {
        response = await fetch(url, {
          redirect: "error",
          headers: { "cache-control": "no-cache" },
          signal: AbortSignal.timeout(Math.min(15_000, remaining)),
        });
      } catch (error) {
        if (isRedirectError(error)) {
          throw new Error(`Redirect rejected for ${url}: Paseo requires direct HTTP 200 with zero redirects`);
        }
        allMatched = false;
        mismatches.push(`${pluginId}: fetch failed (${error.message})`);
        continue;
      }

      if (response.status >= 300 && response.status < 400) {
        throw new Error(`Redirect rejected for ${url}: HTTP ${response.status} (Paseo uses redirect: "error")`);
      }
      if (response.status !== 200) {
        allMatched = false;
        mismatches.push(`${pluginId}: expected HTTP 200, got HTTP ${response.status}`);
        continue;
      }

      let body;
      try {
        body = await response.json();
        validateManifest(pluginId, body, { owner, sourceRemote });
      } catch (error) {
        allMatched = false;
        mismatches.push(`${pluginId}: invalid manifest (${error.message})`);
        continue;
      }

      if (body.artifact.commit !== expectedCommit) {
        allMatched = false;
        mismatches.push(`${pluginId}: commit mismatch (got ${body.artifact.commit}, expected ${expectedCommit})`);
      }
    }

    if (allMatched && Date.now() <= deadline) {
      return { verified: entries.length, baseUrl: cleanBase };
    }

    lastMismatch = mismatches.length > 0 ? mismatches.join("; ") : "total timeout budget exceeded";
    const remainingAfter = deadline - Date.now();
    if (remainingAfter <= 0) {
      throw new Error(`Timed out verifying published manifests at ${cleanBase}: ${lastMismatch}`);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remainingAfter)));
  }
}

function parseArgs(argv) {
  const opts = {
    sourceRepo: ".",
    registryDir: null,
    targetRef: "HEAD",
    mainRef: null,
    bootstrap: false,
    dryRun: false,
    checkCommit: false,
    allowBootstrapFiles: false,
    expectedEmail: DEFAULT_NOREPLY_EMAIL,
    reportFile: null,
    verifyUrls: null,
    expectReport: null,
    timeoutMs: 180_000,
    pollIntervalMs: 3_000,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--source-repo":
        opts.sourceRepo = next();
        break;
      case "--registry-dir":
        opts.registryDir = next();
        break;
      case "--target":
        opts.targetRef = next();
        break;
      case "--main-ref":
        opts.mainRef = next();
        break;
      case "--bootstrap":
        opts.bootstrap = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--check-commit":
        opts.checkCommit = true;
        break;
      case "--allow-bootstrap-files":
        opts.allowBootstrapFiles = true;
        break;
      case "--expected-email":
        opts.expectedEmail = next();
        break;
      case "--report-file":
        opts.reportFile = next();
        break;
      case "--verify-urls":
        opts.verifyUrls = next();
        break;
      case "--expect-report":
        opts.expectReport = next();
        break;
      case "--timeout-ms":
        opts.timeoutMs = Number(next());
        break;
      case "--poll-interval-ms":
        opts.pollIntervalMs = Number(next());
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.checkCommit) {
    if (!opts.registryDir) throw new Error("--check-commit requires --registry-dir <path>");
    assertCleanRegistryCommit({
      registryDir: opts.registryDir,
      expectedEmail: opts.expectedEmail,
      allowBootstrapFiles: opts.allowBootstrapFiles,
    });
    console.log(JSON.stringify({ ok: true, mode: "check-commit" }));
    return;
  }

  if (opts.verifyUrls) {
    let expected;
    if (opts.expectReport) {
      const report = JSON.parse(readFileSync(opts.expectReport, "utf8"));
      expected = report.pins;
    } else if (opts.registryDir) {
      expected = {};
      for (const pluginId of DEFAULT_PLUGINS) {
        const full = path.join(path.resolve(opts.registryDir), manifestRelativePath(pluginId));
        expected[pluginId] = JSON.parse(readFileSync(full, "utf8")).artifact.commit;
      }
    } else {
      throw new Error("--verify-urls requires --expect-report <file> or --registry-dir <path>");
    }
    const res = await verifyPublishedManifests({
      baseUrl: opts.verifyUrls,
      expected,
      timeoutMs: opts.timeoutMs,
      pollIntervalMs: opts.pollIntervalMs,
    });
    console.log(JSON.stringify({ ok: true, mode: "verify-urls", ...res }));
    return;
  }

  const report = updatePluginRegistry({
    sourceRepo: opts.sourceRepo,
    registryDir: opts.registryDir,
    targetRef: opts.targetRef,
    mainRef: opts.mainRef,
    bootstrap: opts.bootstrap,
    dryRun: opts.dryRun,
  });
  if (opts.reportFile) {
    writeAtomic(path.resolve(opts.reportFile), `${JSON.stringify(report, null, 2)}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
