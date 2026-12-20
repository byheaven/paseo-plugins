import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  canonicalGithubItemKey,
  type OverviewExecutionItem,
} from "../shared/project-overview";
import {
  GITHUB_REPO_PATTERN,
  type ProjectOverviewGithubQuery,
  type ProjectOverviewGithubSource,
} from "../shared/settings";

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 15_000;

export type GhRunner = (args: readonly string[]) => Promise<string>;

async function defaultGhRunner(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", [...args], {
    timeout: GH_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

interface RawGhIssue {
  readonly number?: unknown;
  readonly title?: unknown;
  readonly url?: unknown;
  readonly state?: unknown;
  readonly stateReason?: unknown;
  readonly labels?: unknown;
  readonly updatedAt?: unknown;
  readonly createdAt?: unknown;
}

const AUTONOMY_STRICTNESS: Record<"blocked" | "manual" | "auto", number> = {
  blocked: 3,
  manual: 2,
  auto: 1,
};

function stricterAutonomy(
  a: "blocked" | "manual" | "auto",
  b: "blocked" | "manual" | "auto",
): "blocked" | "manual" | "auto" {
  return AUTONOMY_STRICTNESS[a] >= AUTONOMY_STRICTNESS[b] ? a : b;
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return [];
  const names: string[] = [];
  for (const entry of rawLabels) {
    if (typeof entry === "string" && entry.trim()) {
      names.push(entry.trim());
    } else if (entry && typeof entry === "object" && typeof (entry as { name?: unknown }).name === "string") {
      const n = ((entry as { name: string }).name).trim();
      if (n) names.push(n);
    }
  }
  return names;
}

function isAuthOrVisibilityErrorMessage(msg: string): boolean {
  return /\b401\b|\b403\b|\b404\b|not logged into|authentication|bad credentials|token.*expired|gh auth login|resource not accessible|could not resolve to a repository|repository not found|not found/i.test(
    msg,
  );
}

function sanitizeGhError(err: unknown): { message: string; clearCache: boolean } {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (isAuthOrVisibilityErrorMessage(raw)) {
    return {
      message: "GitHub 权限不足、未登录或仓库不可访问，已清空缓存（请检查 gh auth 状态）",
      clearCache: true,
    };
  }
  if (/ENOENT|spawn gh/i.test(raw)) {
    return { message: "当前主机未安装 gh CLI，跳过 GitHub 投影", clearCache: false };
  }
  if (/rate limit|429/i.test(raw)) {
    return { message: "GitHub API 触发限流，稍后自动重试", clearCache: false };
  }
  if (/timed out|ETIMEDOUT|killed/i.test(raw)) {
    return { message: "GitHub 查询超时，稍后自动重试", clearCache: false };
  }
  return { message: "GitHub 投影暂时不可用（网络或仓库访问失败）", clearCache: false };
}

export interface GithubSourceSnapshot {
  readonly items: OverviewExecutionItem[];
  readonly truncated: boolean;
  readonly fetchedAtMs: number;
  readonly error?: string;
}

export class GithubProjectionStore {
  private readonly cache = new Map<string, GithubSourceSnapshot>();
  private readonly fetchGen = new Map<string, number>();
  private readonly runGh: GhRunner;

  constructor(options?: { readonly runGh?: GhRunner }) {
    this.runGh = options?.runGh ?? defaultGhRunner;
  }

  clearCache(): void {
    this.cache.clear();
    for (const [k, gen] of this.fetchGen.entries()) {
      this.fetchGen.set(k, gen + 1);
    }
  }

  async fetchProjectSources(
    sources: readonly ProjectOverviewGithubSource[],
    options: { readonly force?: boolean; readonly nowMs?: number } = {},
  ): Promise<{ items: OverviewExecutionItem[]; truncated: boolean; error?: string }> {
    if (sources.length === 0) return { items: [], truncated: false };
    const nowMs = options.nowMs ?? Date.now();
    const merged = new Map<string, OverviewExecutionItem>();
    let anyTruncated = false;
    const errors: string[] = [];

    for (const source of sources) {
      const snap = await this.fetchOneSource(source, { force: options.force, nowMs });
      if (snap.truncated) anyTruncated = true;
      if (snap.error) errors.push(snap.error);
      for (const item of snap.items) {
        const existing = merged.get(item.itemKey);
        if (!existing) {
          merged.set(item.itemKey, item);
        } else {
          // B6: Deduplicate overlapping queries using the strictest autonomy permission.
          merged.set(item.itemKey, {
            ...existing,
            autonomy: stricterAutonomy(existing.autonomy, item.autonomy),
          });
        }
      }
    }

    const items = Array.from(merged.values()).sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    );
    return {
      items,
      truncated: anyTruncated,
      ...(errors.length > 0 ? { error: errors[0] } : {}),
    };
  }

  private async fetchOneSource(
    source: ProjectOverviewGithubSource,
    options: { readonly force?: boolean; readonly nowMs: number },
  ): Promise<GithubSourceSnapshot> {
    if (!GITHUB_REPO_PATTERN.test(source.repo)) {
      return {
        items: [],
        truncated: false,
        fetchedAtMs: options.nowMs,
        error: "GitHub 仓库名格式不合法",
      };
    }

    const cacheKey = JSON.stringify(source);
    const cached = this.cache.get(cacheKey);
    if (!options.force && cached && options.nowMs - cached.fetchedAtMs < source.pollIntervalMs) {
      return cached;
    }

    const gen = (this.fetchGen.get(cacheKey) ?? 0) + 1;
    this.fetchGen.set(cacheKey, gen);

    const byKey = new Map<string, OverviewExecutionItem>();
    let truncated = false;

    try {
      for (const query of source.queries) {
        const qRes = await this.runQuery(source.repo, query);
        if (qRes.truncated) truncated = true;
        for (const item of qRes.items) {
          const prev = byKey.get(item.itemKey);
          if (!prev) {
            byKey.set(item.itemKey, item);
          } else {
            byKey.set(item.itemKey, {
              ...prev,
              autonomy: stricterAutonomy(prev.autonomy, item.autonomy),
            });
          }
        }
      }
      const snap: GithubSourceSnapshot = {
        items: Array.from(byKey.values()),
        truncated,
        fetchedAtMs: options.nowMs,
      };
      // H14: Prevent an older in-flight fetch from repopulating cache after a newer invalidation.
      if (this.fetchGen.get(cacheKey) === gen) {
        this.cache.set(cacheKey, snap);
      }
      return snap;
    } catch (err) {
      const { message, clearCache } = sanitizeGhError(err);
      if (clearCache) {
        this.fetchGen.set(cacheKey, Math.max(gen, this.fetchGen.get(cacheKey) ?? gen) + 1);
        this.cache.delete(cacheKey);
        return {
          items: [],
          truncated: false,
          fetchedAtMs: options.nowMs,
          error: message,
        };
      }
      return {
        items: cached?.items ?? [],
        truncated: cached?.truncated ?? false,
        fetchedAtMs: options.nowMs,
        error: message,
      };
    }
  }

  private async runQuery(
    repo: string,
    query: ProjectOverviewGithubQuery,
  ): Promise<{ items: OverviewExecutionItem[]; truncated: boolean }> {
    const argv: string[] = [
      "issue",
      "list",
      "-R",
      repo,
      "--state",
      query.state,
      "--limit",
      String(query.limit),
      "--json",
      "number,title,url,state,stateReason,labels,updatedAt,createdAt",
    ];
    for (const label of query.labels) {
      argv.push("--label", label);
    }

    const stdout = await this.runGh(argv);
    const parsed = JSON.parse(stdout || "[]");
    if (!Array.isArray(parsed)) {
      throw new Error("Unexpected gh issue list output");
    }

    const truncated = parsed.length >= query.limit;
    const expectedRepoPrefix = `https://github.com/${repo.toLowerCase()}/issues/`;
    const requiredLabelsLower = query.labels.map((l) => l.toLowerCase());
    const excludedLabelsLower = new Set(query.excludeLabels.map((l) => l.toLowerCase()));
    const expectedStateLower = query.state.toLowerCase();

    const items: OverviewExecutionItem[] = [];
    for (const raw of parsed as RawGhIssue[]) {
      const issueNumber = typeof raw.number === "number" && Number.isInteger(raw.number) && raw.number > 0 ? raw.number : null;
      const title = typeof raw.title === "string" ? raw.title.trim() : "";
      const url = typeof raw.url === "string" ? raw.url.trim() : "";
      const stateRaw = typeof raw.state === "string" ? raw.state.toLowerCase() : "";
      if (!issueNumber || !title) continue;

      // B6: Post-verify repo, state, required labels (AND), and excludeLabels.
      if (url && !url.toLowerCase().startsWith(expectedRepoPrefix)) continue;
      if (stateRaw && stateRaw !== expectedStateLower) continue;

      const labelNames = extractLabelNames(raw.labels);
      const labelSet = new Set(labelNames.map((l) => l.toLowerCase()));
      if (requiredLabelsLower.some((req) => !labelSet.has(req))) continue;
      if (labelNames.some((lbl) => excludedLabelsLower.has(lbl.toLowerCase()))) continue;

      const itemKey = canonicalGithubItemKey(repo, issueNumber);
      items.push({
        id: `gh-${issueNumber}`,
        itemKey,
        source: "github",
        // B5: Keep GitHub's open/closed state distinct from local execution status.
        status: "open",
        title,
        origin: "human",
        autonomy: query.autonomy,
        kind: query.itemKind,
        updatedAt:
          typeof raw.updatedAt === "string"
            ? raw.updatedAt
            : typeof raw.createdAt === "string"
              ? raw.createdAt
              : undefined,
        url: url || `https://github.com/${repo}/issues/${issueNumber}`,
        repo,
        issueNumber,
        githubState: stateRaw === "closed" ? "closed" : "open",
      });
    }

    return { items, truncated };
  }
}
