import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPiGoogleUltraModel } from "../shared/pi-fallback";
import { resolveSmartRoute, type ResolveRouteInput } from "../shared/routing-engine";

const WEEK = 7 * 86400;

// Host-only metadata survives object spreads but cannot appear in JSON or RPC responses.
export const OMP_DATABASE = Symbol("ompDatabase");
type OmpStore = { [OMP_DATABASE]?: string | null };

export function ompDatabasePath(
  overrides: Record<string, unknown> = {},
  command?: unknown,
): string | null {
  const env = (key: string) => {
    const value = overrides[key] ?? process.env[key];
    return typeof value === "string" ? value.trim() : undefined;
  };
  if (env("OMP_AUTH_BROKER_URL")) return null;
  let profile = env("OMP_PROFILE") || env("PI_PROFILE");
  if (command && typeof command === "object" && "mode" in command && command.mode === "replace" && "argv" in command) {
    command = command.argv;
  }
  if (Array.isArray(command)) {
    for (let i = 1; i < command.length; i++) {
      const arg = command[i];
      if (arg === "--") break;
      if (arg === "--profile") {
        const value = command[++i];
        if (typeof value !== "string" || !value.trim()) return null;
        profile = value.trim();
      } else if (typeof arg === "string" && arg.startsWith("--profile=")) {
        const value = arg.slice(10).trim();
        if (!value) return null;
        profile = value;
      }
    }
  }
  if (profile && profile !== "default" && !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile)) return null;
  const suffix = profile && profile !== "default" ? ["profiles", profile] : [];
  const agentDir = env("OMP_CODING_AGENT_DIR") || env("PI_CODING_AGENT_DIR");
  if (!suffix.length && agentDir) return resolve(agentDir, "agent.db");
  const xdg = env("XDG_DATA_HOME");
  if (xdg) {
    const root = join(xdg, "omp", ...suffix);
    if (existsSync(root)) return join(root, "agent.db");
  }
  const config = env("OMP_CONFIG_DIR") || env("PI_CONFIG_DIR") || ".omp";
  return resolve(env("HOME") || homedir(), config, ...suffix, "agent", "agent.db");
}

export function missingGoogleGrant(
  file: string | null, reports: ResolveRouteInput["reports"], nowMs: number,
): boolean {
  try {
    if (!file) return false;
    if (!statSync(file, { throwIfNoEntry: false })) return true;
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) return false;
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 100");
      const rows = db.prepare(`
        SELECT created_at, updated_at FROM auth_credentials
        WHERE provider = 'google-ai-ultra' AND credential_type = 'oauth' AND disabled_cause IS NULL
      `).all();
      if (!rows.length) return true;
      const marker = statSync(join(dirname(file), "google-ai-ultra.login"), { throwIfNoEntry: false });
      const stamp = Math.floor((marker?.mtimeMs ?? 0) / 1000);
      const problems = reports.filter((r) => r.sourceId === "omp" && r.ompGoogleProblem);
      // A rejection for one account says nothing about another active account.
      const problem = rows.length === 1 && problems.length === 1 ? problems[0] : undefined;
      const sampled = Date.parse(problem?.observedAt ?? "");
      const now = nowMs / 1000;
      return rows.every(({ created_at: created, updated_at: updated }) => {
        if (typeof created !== "number" || typeof updated !== "number" || created <= 0 || updated < created) {
          return false;
        }
        if (now >= updated + WEEK) return true;
        // A write after the deadline can be an unmarked re-login. A refresh inside it cannot extend a recorded login.
        const recorded = stamp >= created && stamp <= updated + 300;
        const deadline = (recorded ? Math.min(stamp, updated) : created) + WEEK;
        if (recorded && now >= deadline && updated < deadline) return true;
        const age = nowMs - sampled;
        if (!Number.isFinite(age) || age < 0 || age > 300_000 || sampled <= updated * 1000) {
          return false;
        }
        // "expired" alone describes an access token, which may still be refreshable.
        return problem?.ompGoogleProblem === "rejected" ||
          (problem?.ompGoogleProblem === "expired" && now >= deadline && updated < deadline);
      });
    } finally {
      db.close();
    }
  } catch {
    // Busy, incompatible or unreadable stores are not evidence of logout.
    return false;
  }
}

export function resolveHostRoute(input: ResolveRouteInput) {
  const ultra = input.route.candidates.filter(
    (c) => c.enabled && c.provider === "omp" && isPiGoogleUltraModel(c.model),
  );
  if (!ultra.length || input.providerMetaUnavailable) return resolveSmartRoute(input);
  const meta = input.providerMeta;
  const provider = (meta instanceof Map ? meta.get("omp") :
    Array.isArray(meta) ? meta.find((p) => p.id === "omp") : undefined) as OmpStore | undefined;
  const path = provider?.[OMP_DATABASE];
  const file = path === undefined ? ompDatabasePath() : path;
  if (!missingGoogleGrant(file, input.reports, input.nowMs)) return resolveSmartRoute(input);
  return resolveSmartRoute({ ...input, unauthenticatedCandidates: ultra });
}
