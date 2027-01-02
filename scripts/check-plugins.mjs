#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const NON_PLUGIN_SAFE_EXACT = new Set([
  "AGENTS.md",
  "LICENSE",
  "README.md",
  "README.zh-CN.md",
  ".byworkflow/land.json",
]);

const NON_PLUGIN_SAFE_PREFIXES = [
  "docs/",
  ".github/",
];

const CLIENT_DOM_RE = /document\.|window\.|localStorage|navigator\.|className=|onClick=/;
const CLIENT_EXCLUDED_FILES = new Set([
  "web.ts",
  "dock-badge.ts",
  "draft-store.ts",
  "cross-host-store.ts",
]);
const OVERVIEW_INSTALL_RE = /paseo plugin (add|install)|npm (install|i)\b/;

const SERVER_EXTERNALS = ["@getpaseo/plugin", "@getpaseo/plugin/*", "zod"];
const CLIENT_EXTERNALS = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/*",
  "react",
  "react/*",
  "react-native",
  "react-native/*",
  "@tanstack/react-query",
  "zod",
];

function normalizeRelPath(raw) {
  let cleaned = raw.replaceAll("\\", "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  return cleaned.replace(/^\/+/, "");
}

export function discoverPlugins(repoRoot = REPO_ROOT) {
  return readdirSync(join(repoRoot, "plugins"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function parseNameStatusZ(raw) {
  const tokens = raw.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") tokens.pop();
  const touched = new Set();
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R") {
      if (i + 1 >= tokens.length) {
        throw new Error("git diff --name-status -M -z produced a truncated rename entry");
      }
      touched.add(normalizeRelPath(tokens[i++]));
      touched.add(normalizeRelPath(tokens[i++]));
    } else if (code === "C") {
      if (i + 1 >= tokens.length) {
        throw new Error("git diff --name-status -M -z produced a truncated copy entry");
      }
      i += 1;
      touched.add(normalizeRelPath(tokens[i++]));
    } else {
      if (i >= tokens.length) {
        throw new Error("git diff --name-status -M -z produced a truncated diff entry");
      }
      touched.add(normalizeRelPath(tokens[i++]));
    }
  }
  return [...touched].sort();
}

export function selectPluginsForPaths(changedPaths, allPlugins) {
  const known = new Set(allPlugins);
  const selected = new Set();
  for (const rawPath of changedPaths) {
    const relPath = normalizeRelPath(rawPath);
    if (!relPath) continue;
    if (relPath.startsWith("plugins/")) {
      const pluginId = relPath.slice("plugins/".length).split("/", 1)[0];
      if (!known.has(pluginId)) return [...allPlugins];
      selected.add(pluginId);
      continue;
    }
    if (
      NON_PLUGIN_SAFE_EXACT.has(relPath) ||
      NON_PLUGIN_SAFE_PREFIXES.some((prefix) => relPath.startsWith(prefix))
    ) {
      continue;
    }
    // Fail closed on shared source, scripts, and root tooling/config changes.
    return [...allPlugins];
  }
  return allPlugins.filter((plugin) => selected.has(plugin));
}

export function lockfileMatchesNodeModules(pluginDir) {
  const lockPath = join(pluginDir, "package-lock.json");
  const installedLockPath = join(pluginDir, "node_modules", ".package-lock.json");
  if (!existsSync(lockPath) || !existsSync(installedLockPath)) return false;
  try {
    const expected = JSON.parse(readFileSync(lockPath, "utf8")).packages ?? {};
    const installed = JSON.parse(readFileSync(installedLockPath, "utf8")).packages ?? {};
    for (const [pkgPath, entry] of Object.entries(expected)) {
      if (!pkgPath.startsWith("node_modules/") || entry?.optional) continue;
      const current = installed[pkgPath];
      if (!current || current.version !== entry.version || current.integrity !== entry.integrity) {
        return false;
      }
    }
    for (const [pkgPath, current] of Object.entries(installed)) {
      const entry = expected[pkgPath];
      if (!entry || entry.version !== current.version || entry.integrity !== current.integrity) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function auditClientDomGlobals(pluginDir) {
  const clientDir = join(pluginDir, "client");
  if (!existsSync(clientDir)) return [];
  const violations = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (entry.name === "web") continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        CLIENT_EXCLUDED_FILES.has(entry.name) ||
        entry.name.endsWith(".test.ts") ||
        entry.name.endsWith(".test.tsx")
      ) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      const relPath = relative(pluginDir, fullPath).split(sep).join("/");
      const lines = readFileSync(fullPath, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (CLIENT_DOM_RE.test(lines[i])) {
          violations.push({ file: relPath, line: i + 1, text: lines[i].trim() });
        }
      }
    }
  };
  walk(clientDir);
  return violations;
}

export function auditOverview(pluginDir) {
  const overviewPath = join(pluginDir, "OVERVIEW.md");
  if (!existsSync(overviewPath)) {
    return [{ file: "OVERVIEW.md", line: 0, text: "missing OVERVIEW.md" }];
  }
  const violations = [];
  const lines = readFileSync(overviewPath, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (OVERVIEW_INSTALL_RE.test(lines[i])) {
      violations.push({ file: "OVERVIEW.md", line: i + 1, text: lines[i].trim() });
    }
  }
  return violations;
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function gitText(repoRoot, args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
}

function collectChangedPaths(repoRoot, base, head) {
  if (head) {
    const net = parseNameStatusZ(gitText(repoRoot, ["diff", "--name-status", "-M", "-z", `${base}..${head}`, "--"]));
    const commits = gitText(repoRoot, ["rev-list", `${base}..${head}`])
      .split(/\r?\n/)
      .filter(Boolean);
    if (commits.length <= 1) return net;
    const union = new Set(net);
    for (const commit of commits) {
      const perCommit = parseNameStatusZ(
        gitText(repoRoot, ["diff-tree", "--no-commit-id", "-r", "--name-status", "-M", "-z", "--root", "-m", commit]),
      );
      for (const relPath of perCommit) union.add(relPath);
    }
    return [...union].sort();
  }
  const tracked = parseNameStatusZ(gitText(repoRoot, ["diff", "--name-status", "-M", "-z", base, "--"]));
  const untracked = gitText(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean)
    .map(normalizeRelPath);
  return [...new Set([...tracked, ...untracked])].sort();
}

function buildEntrypoints(cwd, serverOutDir, clientOutDir) {
  const externalFlags = (names) => names.flatMap((name) => ["--external", name]);
  run("bun", ["build", "index.server.ts", "--target", "node", ...externalFlags(SERVER_EXTERNALS), "--outdir", serverOutDir], cwd);
  run("bun", ["build", "index.client.tsx", "--target", "browser", ...externalFlags(CLIENT_EXTERNALS), "--outdir", clientOutDir], cwd);
}

function verifyStandaloneBuilds(plugin, pluginDir) {
  const out = mkdtempSync(join(tmpdir(), `check-plugin-${plugin}-`));
  try {
    const gitPluginDir = join(out, "git-plugin");
    cpSync(pluginDir, gitPluginDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => basename(src) !== "node_modules",
    });

    const manifest = JSON.parse(readFileSync(join(gitPluginDir, "paseo-plugin.json"), "utf8"));
    for (const [cmd, ...args] of manifest.build ?? []) {
      run(cmd, args, gitPluginDir);
    }
    buildEntrypoints(gitPluginDir, join(out, "build-git", "server"), join(out, "build-git", "client"));

    run("npm", ["pack", "--ignore-scripts", "--pack-destination", out], pluginDir);
    const tarballs = readdirSync(out).filter((name) => name.endsWith(".tgz"));
    if (tarballs.length !== 1) {
      throw new Error(`plugins/${plugin}: expected 1 packed tarball, found ${tarballs.length}`);
    }
    run("tar", ["-xzf", join(out, tarballs[0]), "-C", out], out);

    const packedDir = join(out, "package");
    const pkg = JSON.parse(readFileSync(join(packedDir, "package.json"), "utf8"));
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      run(
        "npm",
        ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"],
        packedDir,
      );
    }
    buildEntrypoints(packedDir, join(out, "build-pack", "server"), join(out, "build-pack", "client"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function verifyPlugin(repoRoot, plugin) {
  const pluginDir = join(repoRoot, "plugins", plugin);
  console.log(`\n=== Checking plugin: ${plugin} ===`);

  if (!lockfileMatchesNodeModules(pluginDir)) {
    run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], pluginDir);
  }

  run("npm", ["run", "typecheck"], pluginDir);
  run("npm", ["test"], pluginDir);
  run("node", ["../../scripts/run-isolated-bun-test.mjs", "--", "../../scripts/client-startup.mjs"], pluginDir);
  run("node", ["scripts/check-creation-queue.mjs", plugin], repoRoot);

  const domViolations = auditClientDomGlobals(pluginDir);
  if (domViolations.length > 0) {
    for (const v of domViolations) {
      console.error(
        `plugins/${plugin}/${v.file}:${v.line}: unexpected DOM/browser global outside gated web helpers (${v.text}); move browser access into client/web/ or an approved web helper.`,
      );
    }
    process.exit(1);
  }

  const overviewViolations = auditOverview(pluginDir);
  if (overviewViolations.length > 0) {
    for (const v of overviewViolations) {
      console.error(
        `plugins/${plugin}/${v.file}:${v.line}: OVERVIEW.md must not include installation commands (${v.text}); remove install snippets from OVERVIEW.md.`,
      );
    }
    process.exit(1);
  }

  verifyStandaloneBuilds(plugin, pluginDir);
}

function parseCliArgs(argv, env) {
  let all = false;
  let base = env.BYWORKFLOW_LAND_BASE || null;
  let head = env.BYWORKFLOW_LAND_HEAD || null;
  const plugins = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") {
      all = true;
    } else if (arg === "--base") {
      base = argv[++i] ?? null;
      if (!base || base.startsWith("-")) throw new Error("--base requires a Git revision argument");
    } else if (arg === "--head") {
      head = argv[++i] ?? null;
      if (!head || head.startsWith("-")) throw new Error("--head requires a Git revision argument");
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}; use --all, --base <rev>, --head <rev>, or plugin IDs`);
    } else {
      plugins.push(arg);
    }
  }
  return { all, base, head, plugins };
}

function main() {
  const allPlugins = discoverPlugins(REPO_ROOT);
  const { all, base, head, plugins: explicit } = parseCliArgs(process.argv.slice(2), process.env);

  let targets;
  if (explicit.length > 0) {
    const known = new Set(allPlugins);
    for (const id of explicit) {
      if (!known.has(id)) {
        throw new Error(`Unknown plugin ${JSON.stringify(id)}; expected one of: ${allPlugins.join(", ")}`);
      }
    }
    targets = explicit;
  } else if (all || !base) {
    targets = allPlugins;
  } else {
    const changed = collectChangedPaths(REPO_ROOT, base, head);
    targets = selectPluginsForPaths(changed, allPlugins);
  }

  if (targets.length === 0) {
    console.log("No plugin or shared/tooling files affected; skipping plugin checks.");
    return;
  }

  for (const plugin of targets) {
    verifyPlugin(REPO_ROOT, plugin);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
