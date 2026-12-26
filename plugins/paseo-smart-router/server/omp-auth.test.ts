import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY } from "../shared/route-metadata";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { DecisionLogStore } from "./decision-log";
import { handleAgentCreateBefore } from "./route-hook";
import { ompDatabasePath } from "./omp-auth";
import { readHostProviderMetaResult } from "./provider-profile-store";
import { parseCliUsageJsonForTest, SmartRouterUsageCache } from "./usage-cache";

const now = Date.parse("2026-10-01T12:00:00Z");
const day = 86400;
const source = { provider: "omp", model: "google-ai-ultra/gemini-4-neon" };
const target = { provider: "better-paseo-antigravity", model: "gemini-4-neon" };

function available(sourceId: string): NormalizedUsageReport {
  return {
    sourceId, status: "available", planLabel: null, balances: [],
    windows: [{
      id: sourceId === "omp" ? "monthly" : "gemini-weekly",
      label: "Quota", usedPct: 20, remainingPct: 80, resetsAt: null,
    }],
  };
}

async function withStore(run: (db: DatabaseSync, create: (
  options?: { background?: boolean; child?: boolean; pin?: boolean; model?: string },
) => Promise<unknown>, agentDir: string) => Promise<void>,
  reports = [available("omp"), available(target.provider)], provider?: { command?: string[]; env?: Record<string, string> }) {
  const home = mkdtempSync(join(tmpdir(), "router-omp-"));
  const agentDir = join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  const db = new DatabaseSync(join(agentDir, "agent.db"));
  const originalDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (provider) {
    const env = { HOME: home, ...provider.env };
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { providers: { omp: { ...provider, env } } } }));
  }
  const cache = new SmartRouterUsageCache({
    homeOverride: home,
    now: () => now,
    statePath: join(home, "state.json"),
    probeUsage: async () => reports,
    readProviderMetaResult: () => readHostProviderMetaResult({ paseoHome: home, homeOverride: home }),
    readDisabledProviders: async () => new Set(),
    probeExtendedProfiles: async () => [],
  });
  const log = new DecisionLogStore(join(home, "log.json"));
  const providers = [source, target].map(({ provider }) => ({ provider, label: provider, available: true }));
  try {
    db.exec(`CREATE TABLE auth_credentials (
      provider TEXT, credential_type TEXT, created_at INTEGER, updated_at INTEGER, disabled_cause TEXT
    )`);
    await run(db, async ({ background, child, pin, model = source.model } = {}) => {
      const config = parseSmartRouterConfig({
        routes: [{ id: "general", name: "General", strategy: "priority", candidates: [
          { ...source, model, tier: "primary" }, { ...target, tier: "secondary" },
        ] }],
      });
      const result = await handleAgentCreateBefore({
        request: {
          config: { provider: "smart-router", model: "general", cwd: home, modeId: "full-access" },
          workspaceId: "workspace", background, parentAgentId: child ? "parent" : null,
          metadata: pin ? {
            [SMART_ROUTER_DRAFT_OVERRIDE_METADATA_KEY]: { routeId: "general", candidateIndex: 0, ...source },
          } : {},
        },
      } as never, {
        paseo: { providers: { snapshot: async () => ({ providers }) } } as never,
        getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now,
      });
      return result?.config;
    }, agentDir);
  } finally {
    if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalDir;
    db.close();
    cache.dispose();
    await log.list();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("OMP Google Ultra create hook", () => {
  test("a disabled grant overrides warm usage and a pin across all launch origins, then recovers", async () => {
    await withStore(async (db, create) => {
      const add = db.prepare("INSERT INTO auth_credentials VALUES (?, 'oauth', ?, ?, NULL)");
      add.run("google-ai-ultra", now / 1000, now / 1000);
      expect(await create()).toMatchObject(source);
      db.exec("UPDATE auth_credentials SET disabled_cause = 'oauth refresh failed: invalid_grant'");
      for (const options of [{}, { background: true }, { child: true }, { pin: true }]) {
        expect(await create(options)).toMatchObject(target);
      }
      add.run("google-ai-ultra", now / 1000, now / 1000);
      expect(await create()).toMatchObject(source);
    });
  });

  test("no matching OAuth row skips Ultra without blocking other OMP models", async () => {
    await withStore(async (db, create) => {
      db.exec("INSERT INTO auth_credentials VALUES ('deepseek', 'api_key', 1, 1, NULL)");
      expect(await create()).toMatchObject(target);
      expect(await create({ model: "deepseek/deepseek-flash" })).toMatchObject({ provider: "omp" });
    });
  });

  test("does not fail open to an expired grant or lock out a re-login during a usage outage", async () => {
    await withStore(async (db, create) => {
      const t = now / 1000 - 7 * day;
      db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)").run(t, t);
      expect(await create()).toMatchObject(target);
      db.prepare("UPDATE auth_credentials SET updated_at = ?").run(now / 1000);
      expect(await create()).toMatchObject(source);
      db.exec("DROP TABLE auth_credentials");
      expect(await create()).toMatchObject(source);
    }, [available(target.provider)]);
  });

  test("a routine refresh cannot extend a recorded grant, while early renewal starts a new week", async () => {
    await withStore(async (db, create, agentDir) => {
      const t = now / 1000;
      const marker = join(agentDir, "google-ai-ultra.login");
      writeFileSync(marker, "");
      utimesSync(marker, t - 7 * day, t - 7 * day);
      db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)")
        .run(t - 12 * day, t - day);
      expect(await create()).toMatchObject(target);
      utimesSync(marker, t - day, t - day);
      expect(await create()).toMatchObject(source);
    });
  });

  test("recognizes only current Google Ultra rejection and distinguishes access-token expiry", async () => {
    for (const [provider, status, kind, age, expected] of [
      ["google-ai-ultra", "unavailable", "rejected", 2, target],
      ["google-ai-ultra", "unavailable", "expired", 2, source],
      ["google-ai-ultra", "unavailable", "expired", 7, target],
      ["google-ai-ultra", "error", "rejected", 2, source],
      ["google-ai-ultra", "error", "timeout", 2, source],
      ["other", "unavailable", "rejected", 2, source],
    ] as const) {
      const parsed = parseCliUsageJsonForTest(JSON.stringify([{
        id: "omp:" + provider + ".fixture", sourceId: "omp", fetchedAt: new Date(now - 5000).toISOString(),
        report: { status, problem: { kind, status: 401, refreshedBy: "omp" } },
      }]))!;
      await withStore(async (db, create) => {
        const t = now / 1000;
        db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)")
          .run(t - age * day, t - day);
        expect(await create()).toMatchObject(expected);
        expect(await create({ model: "deepseek/deepseek-flash" })).toMatchObject({ provider: "omp" });
        db.prepare("UPDATE auth_credentials SET updated_at=?").run(t);
        expect(await create()).toMatchObject(source);
      }, [...parsed, available(target.provider)]);
    }
  });

  test("one rejected account cannot block a second active login", async () => {
    const parsed = parseCliUsageJsonForTest(JSON.stringify([{
      id: "omp:google-ai-ultra.first", sourceId: "omp", fetchedAt: new Date(now).toISOString(),
      report: { status: "unavailable", problem: { kind: "rejected", status: 403 } },
    }]))!;
    await withStore(async (db, create) => {
      const add = db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)");
      const t = now / 1000 - day;
      add.run(t, t);
      add.run(t + 1, t + 1);
      expect(await create()).toMatchObject(source);
    }, [...parsed, available(target.provider)]);
  });

  test("selects the provider profile and avoids inferring local logout for brokers", async () => {
    await withStore(async (db, create) => {
      db.prepare("INSERT INTO auth_credentials VALUES ('google-ai-ultra', 'oauth', ?, ?, NULL)")
        .run(now / 1000, now / 1000);
      expect(await create()).toMatchObject(target);
    }, undefined, { command: ["omp", "--profile", "fixture"] });
    await withStore(async (_db, create) => {
      expect(await create()).toMatchObject(target);
    }, undefined, { env: { OMP_PROFILE: "fixture" } });
    await withStore(async (_db, create) => {
      expect(await create()).toMatchObject(source);
    }, undefined, { env: { OMP_AUTH_BROKER_URL: "https://broker.invalid" } });
  });

  test("CL-9: ompDatabasePath falls back on empty OMP_PROFILE, respects absolute OMP_CONFIG_DIR, and rejects empty --profile=", () => {
    const cleanEnv = {
      HOME: "/tmp/h",
      OMP_CODING_AGENT_DIR: "",
      PI_CODING_AGENT_DIR: "",
      XDG_DATA_HOME: "",
      OMP_AUTH_BROKER_URL: "",
      OMP_CONFIG_DIR: "",
      PI_CONFIG_DIR: "",
    };
    expect(
      ompDatabasePath({ ...cleanEnv, OMP_PROFILE: "", PI_PROFILE: "work" }),
    ).toBe("/tmp/h/.omp/profiles/work/agent/agent.db");
    expect(
      ompDatabasePath({ ...cleanEnv, OMP_PROFILE: "", PI_PROFILE: "", OMP_CONFIG_DIR: "/var/lib/omp" }),
    ).toBe("/var/lib/omp/agent/agent.db");
    expect(ompDatabasePath({ ...cleanEnv, OMP_PROFILE: "", PI_PROFILE: "" }, ["omp", "--profile="])).toBeNull();
    expect(ompDatabasePath({ ...cleanEnv, OMP_PROFILE: "", PI_PROFILE: "" }, ["omp", "--profile", "   "])).toBeNull();
  });
});
