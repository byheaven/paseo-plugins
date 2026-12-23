import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  hasArtboardScopes,
  type LivingScopes,
  type Manifest,
  projectLegacyWatchPaths,
  safeWatchPathSchema,
} from "../shared/design";
import type { CommandRunner } from "./github-guard";
import { matchWatchPath } from "./living";

const SHARED_HINT_RE = /(?:^|\/)(?:(?:shared|common|core|design|uikit|components|tokens|theme)(?:\.[a-z0-9]+)?|app\.[a-z]+)$/i;
const OVERVIEW_ID_RE = /(?:^|-)(?:overview|index)(?:-|$)/i;
const MAX_PATHS = 32;
const MAX_SPLIT_LEVELS = 4;
/** More than this is something like `node_modules`, not a list of screens. */
const MAX_FEATURE_FOLDERS = 64;
const GENERIC_TOKENS = new Set([
  "app", "src", "sources", "packages", "apps", "ui", "view", "page", "screen", "index", "and", "the", "for", "with",
]);

function tokenize(text: string): string[] {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .toLowerCase()
    .split(/\s+/);
  return [...new Set(words.filter((word) => word.length >= 2 && !GENERIC_TOKENS.has(word)))];
}

/**
 * Splits a watched folder that holds several feature folders into those folders. A watched `src` or `apps`
 * holds its screens a few levels down, so folders that name no artboard are split again.
 */
async function expandWatchPaths(
  workspaceRoot: string,
  watchPaths: readonly string[],
  namesArtboard: (candidate: string) => boolean,
): Promise<{ candidates: string[]; sharedFileGlobs: string[] }> {
  const root = await realpath(workspaceRoot).catch(() => workspaceRoot);
  const out = new Set<string>();
  const files = new Set<string>();
  const sharedFileGlobs = new Set<string>();

  const add = async (candidate: string, levels: number): Promise<void> => {
    const children = levels > 0 ? await featureFolderChildren(root, candidate) : null;
    if (!children) {
      out.add(candidate);
      return;
    }
    // A single * matches direct files without covering the contents of child folders.
    if (children.some((entry) => entry.isFile())) sharedFileGlobs.add(`${candidate}/*`);
    for (const entry of children) {
      if (entry.isFile() && files.size >= MAX_PATHS) continue;
      const child = `${candidate}/${entry.name}`;
      if (!safeWatchPathSchema.safeParse(child).success) continue;
      if (entry.isFile()) files.add(child);
      else if (entry.isDirectory()) await add(child, namesArtboard(child) ? 0 : levels - 1);
    }
  };
  for (const raw of watchPaths) {
    const watched = raw.trim().replace(/^\.\//, "").replace(/\/+$/, "");
    if (watched) await add(watched, MAX_SPLIT_LEVELS);
  }
  // Overviews keep the original roots. Budget for them too, or the legacy projection can
  // collapse back to those roots and hide newly added files from the unclaimed-path check.
  if (watchPaths.length + out.size + files.size <= MAX_PATHS) {
    for (const file of files) out.add(file);
    sharedFileGlobs.clear();
  }
  return { candidates: [...out].sort(), sharedFileGlobs: [...sharedFileGlobs].sort() };
}

async function featureFolderChildren(root: string, folder: string) {
  const full = path.resolve(root, folder);
  if (/[*?]/.test(folder) || !full.startsWith(`${root}${path.sep}`) || SHARED_HINT_RE.test(folder)) return null;
  if (!safeWatchPathSchema.safeParse(`${folder}/*`).success) return null;
  const info = await lstat(full).catch(() => null);
  if (!info?.isDirectory()) return null;
  const children = (await readdir(full, { withFileTypes: true }).catch(() => [])).filter((c) => !c.name.startsWith("."));
  const folderCount = children.filter((c) => c.isDirectory()).length;
  return folderCount >= 2 && folderCount <= MAX_FEATURE_FOLDERS ? children : null;
}

async function artboardTokens(designDir: string, board: Manifest["artboards"][number]): Promise<Set<string>> {
  const tokens = new Set([...tokenize(board.id), ...tokenize(board.title)]);
  // Element names and asset files carry words even when the title is not in Latin script.
  const html = await readFile(path.join(designDir, board.file), "utf8").catch(() => "");
  for (const match of html.matchAll(/(?:data-dc-id|src)\s*=\s*["']([^"']{2,160})["']/gi)) {
    for (const token of tokenize(match[1]!)) tokens.add(token);
  }
  return tokens;
}

function scoreMatch(pathTokens: readonly string[], idTokens: ReadonlySet<string>, tokens: ReadonlySet<string>): number {
  let score = 0;
  for (const token of pathTokens) {
    if (idTokens.has(token)) score += 4;
    else if (tokens.has(token)) score += 2;
    else if (token.length >= 4 && [...tokens].some((t) => t.length >= 4 && (t.includes(token) || token.includes(t)))) score += 1;
  }
  return score;
}

/**
 * Works out which code each artboard shows when a design only has one list for all of them, by
 * matching folder names against artboard names. Returns null when there is nothing to split.
 *
 * Anything it cannot place counts for every artboard, so a wrong guess costs an extra refresh, not a missed one.
 */
export async function inferArtboardScopes(input: {
  storageRoot: string;
  workspaceRoot: string;
  slug: string;
  manifest: Manifest;
}): Promise<LivingScopes | null> {
  const { manifest } = input;
  const watchPaths = manifest.living?.watchPaths ?? [];
  if (hasArtboardScopes(manifest.livingScopes) || manifest.artboards.length < 2 || watchPaths.length === 0) return null;

  const designDir = path.join(input.storageRoot, input.slug);
  const boards = await Promise.all(
    manifest.artboards
      .filter((board) => !OVERVIEW_ID_RE.test(board.id))
      .map(async (board) => ({
        id: board.id,
        idTokens: new Set(tokenize(board.id)),
        tokens: await artboardTokens(designDir, board),
        paths: [] as string[],
      })),
  );

  const boardsNamedBy = (candidate: string) => {
    const pathTokens = SHARED_HINT_RE.test(candidate) ? [] : tokenize(candidate.split("/").slice(-2).join(" "));
    const scored = boards.map((board) => ({ board, score: scoreMatch(pathTokens, board.idTokens, board.tokens) }));
    const top = Math.max(0, ...scored.map((entry) => entry.score));
    return scored.filter((entry) => entry.score >= Math.max(2, top - 1));
  };
  const { candidates, sharedFileGlobs } = await expandWatchPaths(
    input.workspaceRoot,
    watchPaths,
    (c) => boardsNamedBy(c).length > 0,
  );

  // Paths someone already named as shared stay shared.
  const shared = [...new Set([...(manifest.livingScopes?.sharedWatchPaths ?? []), ...sharedFileGlobs])];
  for (const candidate of candidates) {
    if (shared.includes(candidate)) continue;
    const winners = boardsNamedBy(candidate);
    const claimsMost = winners.length >= 3 && winners.length >= Math.ceil(manifest.artboards.length / 2);
    if (winners.length === 0 || claimsMost) shared.push(candidate);
    else for (const { board } of winners) board.paths.push(candidate);
  }

  const pathsById = new Map(boards.map((board) => [board.id, board.paths]));
  if (boards.every((board) => board.paths.length === 0)) return null;

  const artboards: LivingScopes["artboards"] = {};
  const union = new Set(shared);
  for (const board of manifest.artboards) {
    const own = pathsById.get(board.id) ?? [];
    // An overview, or an artboard no folder matches, may show anything the design watches.
    const paths = own.length > 0 ? own : watchPaths;
    for (const p of paths) union.add(p);
    if (union.size > MAX_PATHS) return null;
    artboards[board.id] = { ...manifest.livingScopes?.artboards?.[board.id], watchPaths: paths };
  }
  return {
    version: 1,
    ...(shared.length > 0 ? { sharedWatchPaths: shared } : {}),
    ...(manifest.livingScopes?.ignorePaths ? { ignorePaths: manifest.livingScopes.ignorePaths } : {}),
    artboards,
  };
}

/** The code each artboard follows; `isUnclaimed` spots watched code that none of them follows in particular. */
export function resolveWatchScopes(
  manifest: Manifest,
  inferred: LivingScopes | null,
): { shared: string[]; boards: Map<string, string[]>; isUnclaimed: (file: string) => boolean; isInferred: boolean } {
  const designPaths = manifest.living?.watchPaths ?? [];
  const scopes = inferred ?? (hasArtboardScopes(manifest.livingScopes) ? manifest.livingScopes! : null);
  if (!scopes) {
    return {
      shared: [],
      boards: new Map(manifest.artboards.map((board) => [board.id, designPaths])),
      isUnclaimed: () => false,
      isInferred: false,
    };
  }
  // Agents that set scopes themselves store their union as the design's list; only a broader list adds coverage.
  const union = new Set(projectLegacyWatchPaths(scopes));
  const isBroader = designPaths.length !== union.size || designPaths.some((p) => !union.has(p));
  const unscoped = isBroader ? designPaths : [];
  const boards = new Map(
    manifest.artboards.map((board) => [board.id, scopes.artboards[board.id]?.watchPaths ?? unscoped]),
  );
  // Following the whole list, as an overview does, says nothing about who a change belongs to.
  const claimed = [...boards.values()].filter((paths) => !designPaths.every((p) => paths.includes(p))).flat();
  return {
    shared: scopes.sharedWatchPaths ?? [],
    boards,
    isInferred: isBroader,
    isUnclaimed: (file) =>
      isBroader &&
      designPaths.some((pattern) => matchWatchPath(file, pattern)) &&
      !claimed.some((pattern) => matchWatchPath(file, pattern)),
  };
}

const PATH_IMPORT_RE = /\.(?:tsx?|jsx?|mjs|cjs|vue|svelte|css|scss|sass|less|dart)$/i;

/**
 * Which of these files the code in `watchPaths` uses directly, judged by name: an import that ends in the
 * file's name, or for languages without file imports (Swift, Kotlin) a mention of the type it is named after.
 */
export async function findReferencedFiles(input: {
  runner: CommandRunner;
  workspaceRoot: string;
  commit: string;
  files: readonly string[];
  watchPaths: readonly string[];
}): Promise<Set<string>> {
  const found = new Set<string>();
  const names = new Map<string, string[]>();
  for (const file of input.files) {
    const stem = path.basename(file, path.extname(file)).split("+")[0]!;
    const folder = path.basename(path.dirname(file));
    const own = PATH_IMPORT_RE.test(file) ? (stem === "index" ? [folder] : [stem, folder]) : /\.(?:swift|kt|java|m|mm)$/i.test(file) ? [stem] : [];
    const usable = own.filter((name) => /^[\w.-]{3,}$/.test(name));
    if (usable.length > 0) names.set(file, usable);
  }
  if (names.size === 0 || input.watchPaths.length === 0) return found;
  const wanted = [...new Set([...names.values()].flat())].slice(0, 400);
  const res = await input.runner
    .run("git", [
      "-C", input.workspaceRoot, "grep", "-h", "-I", "-w", "-F",
      ...wanted.flatMap((name) => ["-e", name]),
      input.commit, "--",
      ...input.watchPaths.map((p) => (/[*?]/.test(p) ? `:(glob)${p}` : p)),
    ])
    .catch(() => ({ exitCode: 1, stdout: "" }));
  if (res.exitCode !== 0) return found;
  const lines = res.stdout.split("\n");
  for (const [file, own] of names) {
    const escaped = own.map((name) => name.replace(/[.\\-]/g, "\\$&")).join("|");
    const use = PATH_IMPORT_RE.test(file) ? new RegExp(`["'/](?:${escaped})(?:/index)?(?:\\.\\w+)?["']`) : new RegExp(`\\b(?:${escaped})\\b`);
    if (lines.some((line) => use.test(line))) found.add(file);
  }
  return found;
}
