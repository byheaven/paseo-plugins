import { afterEach, describe, expect, jest, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import {
  SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY,
  SMART_ROUTER_ROUTE_METADATA_KEY,
} from "../shared/route-metadata";
import { routerPreviewOutputSchema } from "../shared/rpc";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { AutoResumeCoordinator } from "./auto-resume";
import { CooldownStore } from "./cooldown-store";
import { DecisionLogStore } from "./decision-log";
import { buildRouterPreview, handleAgentCreateBefore } from "./route-hook";
import { SmartRouterUsageCache, parseCliUsageJsonForTest } from "./usage-cache";
import { createSmartRouterUsageSource } from "./usage-source";

const NOW = Date.parse("2026-12-18T10:00:00.000Z");
const HOUR = 3_600_000;

afterEach(() => { jest.useRealTimers(); });

function isoAfterHours(hours: number): string {
  return new Date(NOW + hours * HOUR).toISOString();
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const b = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${b}.sig`;
}

async function writeCodexAuth(dirPath: string, accountId: string, email: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700);
  await writeFile(
    join(dirPath, "auth.json"),
    JSON.stringify({
      tokens: {
        account_id: accountId,
        id_token: makeFakeJwt({ email }),
      },
    }),
    "utf8",
  );
}

function makeCodexMeta(
  overrides: Partial<ProviderRuntimeMeta> & { id: string },
): ProviderRuntimeMeta {
  return {
    label: overrides.label ?? overrides.id,
    extendsProvider: overrides.id === "codex" ? null : "codex",
    baseFamily: "codex",
    enabled: true,
    isCustomProfile: overrides.id !== "codex",
    billingMode: "subscription",
    hasApiKeyEnv: false,
    baseUrlHost: null,
    isolatedHomePath: overrides.isolatedHomePath ?? null,
    authStatus: "authenticated",
    accountLabel: null,
    ...overrides,
  };
}

describe("Option B Red-First: host-summary multi-account exposure + same-family direct reroute", () => {
  test("1. smart-router:host-summary exposes all enabled multi-account windows/credits, Preferred native slot per family, healthy Codex Fast, and zero emails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-summary-"));
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      const freeDir = join(dir, ".ai-accounts/codex/free");
      await writeCodexAuth(join(dir, ".codex"), "acct-prolite", "primary-secret@example.com");
      await writeCodexAuth(plusDir, "acct-plus", "second-secret@example.com");
      await writeCodexAuth(freeDir, "acct-free", "free-secret@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "primary-secret@example.com" }),
        makeCodexMeta({
          id: "codex-plus",
          label: "Codex · plus",
          isolatedHomePath: plusDir,
          accountLabel: "second-secret@example.com",
        }),
        makeCodexMeta({
          id: "codex-free",
          label: "Codex · free",
          isolatedHomePath: freeDir,
          accountLabel: "free-secret@example.com",
        }),
        {
          id: "claude",
          label: "Claude",
          extendsProvider: null,
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "claude-secret@example.com",
        },
        {
          id: "better-paseo-antigravity",
          label: "Antigravity",
          extendsProvider: null,
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "agy-secret@example.com",
        },
      ];

      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-prolite",
              sourceId: "codex",
              account: { label: "primary-secret@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [
                  { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-plus",
              sourceId: "codex",
              account: { label: "second-secret@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [
                  { id: "five_hour", label: "5-hour", usedPct: 18, remainingPct: 82, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
                  { id: "weekly", label: "Weekly", usedPct: 3, remainingPct: 97, resetsAt: isoAfterHours(160), durationSeconds: 604800 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-free",
              sourceId: "codex",
              account: { label: "free-secret@example.com" },
              report: {
                status: "available",
                planLabel: "free",
                windows: [
                  { id: "2592000s", label: "30d", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(700), durationSeconds: 2592000 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 1000, unit: "credits" }],
              },
            },
            {
              id: "claude:u1.o1",
              sourceId: "claude",
              account: { label: "claude-secret@example.com" },
              report: {
                status: "available",
                planLabel: "max",
                windows: [
                  { id: "five_hour", label: "Session", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
                  { id: "seven_day", label: "Weekly", usedPct: 40, remainingPct: 60, resetsAt: isoAfterHours(90), durationSeconds: 604800 },
                ],
                balances: [],
              },
            },
            {
              id: "better-paseo-antigravity:default",
              sourceId: "better-paseo-antigravity",
              account: { label: "agy-secret@example.com" },
              report: {
                status: "available",
                planLabel: "Ultra",
                windows: [
                  { id: "gemini-5h", label: "Gemini · 5h", usedPct: 25, remainingPct: 75, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
                  { id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 60, remainingPct: 40, resetsAt: isoAfterHours(40), durationSeconds: 604800 },
                ],
                balances: [],
              },
            },
          ]),
        ) ?? [];

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-plus", label: "Codex · plus", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-free", label: "Codex · free", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "claude", label: "Claude", available: true, enabled: true, models: [{ id: "claude-opus-5-5" }] },
              { provider: "better-paseo-antigravity", label: "Antigravity", available: true, enabled: true, models: [{ id: "gemini-4-neon" }] },
            ],
          }),
        },
      };

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
            ],
          },
        ],
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });

      const source = createSmartRouterUsageSource({
        getConfig: () => config,
        usageCache: cache,
        now: () => NOW,
      });

      const discovered = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      expect(discovered.length).toBe(1);
      const report = discovered[0]?.report;
      expect(report?.status).toBe("available");
      if (!report || report.status !== "available") return;

      // Windows include unreferenced enabled `codex-plus` as well as `codex`, excluding `codex-free`
      const winIds = report.windows.map((w) => w.id);
      expect(winIds).toContain("codex:weekly");
      expect(winIds).toContain("codex-plus:five_hour");
      expect(winIds).toContain("codex-plus:weekly");
      expect(winIds.some((id) => id.startsWith("codex-free:"))).toBe(false);

      const details = report.details ?? [];
      // Preferred native slot per active family
      const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
      expect(prefOpenAI?.value).toContain("codex-plus");
      expect(prefOpenAI?.value).toContain("35,411 credits");
      expect(prefOpenAI?.tone).toBe("ok");

      // A healthy configured slot must still yield to an earlier deadline on an unlisted peer.
      const primary = cliReports.find(r => r.planLabel === "prolite")!;
      primary.windows[0] = { ...primary.windows[0], usedPct: 20, remainingPct: 80 };
      const plus = cliReports.find(r => r.planLabel === "plus")!;
      plus.windows[1] = { ...plus.windows[1], resetsAt: isoAfterHours(6) };
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const refreshed = await source.discover({ kind: "session", provider: "smart-router", model: "bug", env: {} });
      const updated = refreshed[0]?.report;
      expect(updated?.status === "available" && updated.details?.find(d => d.id === "preferred-native:openai")?.value)
        .toMatch(/^codex-plus .*EDF/);

      const prefAnthropic = details.find((d) => d.id === "preferred-native:anthropic");
      expect(prefAnthropic?.value).toContain("claude");

      const prefGoogle = details.find((d) => d.id === "preferred-native:google");
      expect(prefGoogle?.value).toContain("better-paseo-antigravity");

      // Multi-account pool summaries expose credits & burn state without leaking Free slot
      const plusPool = details.find((d) => d.id === "pool:codex-plus");
      expect(plusPool?.value).toContain("35,411 credits");
      expect(plusPool?.value).toContain("burn ON");
      expect(details.some((d) => d.id === "pool:codex-free")).toBe(false);

      // Codex Fast reports the preferred healthy Codex slot (`codex-plus`), NOT exhausted `codex`
      const codexFastDetail = details.find((d) => d.id === "codex-fast");
      expect(codexFastDetail?.value).toContain("priority");
      expect(codexFastDetail?.label).toContain("plus");

      // Strictly ZERO personal emails anywhere in the serialized host-summary report
      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain("@example.com");
      expect(serialized).not.toContain("secret");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("2. direct creation targeting exhausted codex auto-reroutes within OpenAI family to healthy paid sibling, preserving model/thinking/mode and stripping env", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-reroute-"));
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      await writeCodexAuth(join(dir, ".codex"), "acct-old", "old@example.com");
      await writeCodexAuth(plusDir, "acct-plus", "plus@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "old@example.com" }),
        makeCodexMeta({
          id: "codex-plus",
          label: "Codex · plus",
          isolatedHomePath: plusDir,
          accountLabel: "plus@example.com",
        }),
      ];
      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-old",
              sourceId: "codex",
              account: { label: "old@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [
                  { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-plus",
              sourceId: "codex",
              account: { label: "plus@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [
                  { id: "five_hour", label: "5-hour", usedPct: 18, remainingPct: 82, resetsAt: isoAfterHours(3), durationSeconds: 18000 },
                  { id: "weekly", label: "Weekly", usedPct: 3, remainingPct: 97, resetsAt: isoAfterHours(160), durationSeconds: 604800 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
              },
            },
          ]),
        ) ?? [];
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              {
                provider: "codex",
                label: "Codex",
                available: true,
                enabled: true,
                models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
              },
              {
                provider: "codex-plus",
                label: "Codex · plus",
                available: true,
                enabled: true,
                models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
              },
            ],
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const logPath = join(dir, "decisions.json");
      const log = new DecisionLogStore(logPath);
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              { provider: "codex-plus", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
              { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
            ],
          },
        ],
      });

      const res = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            env: { CODEX_HOME: "/tmp/stale-home", KEEP_ME: "1" },
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              modeId: "read-only",
              thinkingOptionId: "max",
              systemPrompt: "Cross-family read-only review",
              providerOptions: { custom_flag: true },
            },
            metadata: { existing: "yes" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
        },
      );

      expect(res).toBeDefined();
      expect(res!.config.provider).toBe("codex-plus");
      expect(res!.config.model).toBe("gpt-6.3-astra");
      expect(res!.config.modeId).toBe("read-only");
      expect(res!.config.thinkingOptionId).toBe("max");
      expect(res!.config.systemPrompt).toBe("Cross-family read-only review");
      expect((res!.config.providerOptions as Record<string, unknown>)?.custom_flag).toBe(true);
      expect((res!.config.providerOptions as Record<string, unknown>)?.service_tier).toBe("priority");
      expect(res!.env).toEqual({ KEEP_ME: "1" });
      expect(res!.metadata?.existing).toBe("yes");
      // Must stamp dedicated directReroute provenance and NEVER forge smart-router.route (P1 #8)
      expect(res!.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeDefined();
      expect(res!.metadata?.[SMART_ROUTER_ROUTE_METADATA_KEY]).toBeUndefined();

      // list waits for pending writes, but only a fresh store reads the file back.
      await log.list(10);
      const entries = await new DecisionLogStore(logPath).list(10);
      expect(entries.length).toBe(1);
      expect(entries[0]?.provider).toBe("codex-plus");
      expect(entries[0]?.fromProvider).toBe("codex");
      expect(entries[0]?.reason).toBe("direct_same_family_reroute");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("3. hard invariants: never crosses model family, never reroutes into Free/paused/cooldown/unauthenticated/metered/unauthorized-credits, skips internal & same-account alias, fails closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-invariants-"));
    try {
      const freeDir = join(dir, ".ai-accounts/codex/free");
      const pausedDir = join(dir, ".ai-accounts/codex/paused");
      const coolDir = join(dir, ".ai-accounts/codex/cool");
      const credoffDir = join(dir, ".ai-accounts/codex/credoff");
      const aliasDir = join(dir, ".ai-accounts/codex/alias");
      await writeCodexAuth(join(dir, ".codex"), "acct-same", "same@example.com");
      await writeCodexAuth(freeDir, "acct-free", "free@example.com");
      await writeCodexAuth(pausedDir, "acct-paused", "paused@example.com");
      await writeCodexAuth(coolDir, "acct-cool", "cool@example.com");
      await writeCodexAuth(credoffDir, "acct-credoff", "credoff@example.com");
      await writeCodexAuth(aliasDir, "acct-same", "same@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "same@example.com" }),
        makeCodexMeta({ id: "codex-free", label: "Codex · free", isolatedHomePath: freeDir }),
        makeCodexMeta({ id: "codex-paused", label: "Codex · paused", isolatedHomePath: pausedDir }),
        makeCodexMeta({ id: "codex-cool", label: "Codex · cool", isolatedHomePath: coolDir }),
        makeCodexMeta({ id: "codex-credits-off", label: "Codex · credoff", isolatedHomePath: credoffDir }),
        makeCodexMeta({ id: "codex-alias", label: "Codex · alias", isolatedHomePath: aliasDir }),
        makeCodexMeta({
          id: "codex-api",
          label: "Codex · api",
          billingMode: "metered",
          hasApiKeyEnv: true,
        }),
        {
          id: "claude",
          label: "Claude",
          extendsProvider: null,
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "claude@example.com",
        },
      ];

      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-same",
              sourceId: "codex",
              account: { label: "same@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-free",
              sourceId: "codex",
              account: { label: "free@example.com" },
              report: {
                status: "available",
                planLabel: "free",
                windows: [{ id: "2592000s", label: "30d", usedPct: 0, remainingPct: 100, resetsAt: isoAfterHours(700), durationSeconds: 2592000 }],
                balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-paused",
              sourceId: "codex",
              account: { label: "paused@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(150), durationSeconds: 604800 }],
                balances: [],
              },
            },
            {
              id: "codex:acct-cool",
              sourceId: "codex",
              account: { label: "cool@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(150), durationSeconds: 604800 }],
                balances: [],
              },
            },
            {
              id: "codex:acct-credoff",
              sourceId: "codex",
              account: { label: "credoff@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(150), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 9000, unit: "credits" }],
              },
            },
            {
              id: "claude:u1.o1",
              sourceId: "claude",
              account: { label: "claude@example.com" },
              report: {
                status: "available",
                planLabel: "max",
                windows: [{ id: "seven_day", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [],
              },
            },
          ]),
        ) ?? [];

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: meta.map((m) => ({
              provider: m.id,
              label: m.label,
              available: true,
              enabled: true,
              models:
                m.baseFamily === "codex"
                  ? [{ id: "gpt-6.3-astra", label: "Astra" }]
                  : [{ id: "claude-opus-5-5", label: "Opus" }],
            })),
          }),
        },
      };

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const cooldowns = new CooldownStore(join(dir, "cooldowns.json"));
      await cooldowns.setCooldown({
        provider: "codex-cool",
        untilMs: NOW + 3600_000,
        reason: "5h limit",
        nowMs: NOW,
      });

      // Even with excludeFreePlans: false, auto-reroute MUST unconditionally refuse codex-free!
      const config = parseSmartRouterConfig({
        policy: { excludeFreePlans: false, exhaustionBehavior: "allow_fallback_tier" },
        providerControls: {
          "codex-paused": { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "" },
          "codex-credits-off": { paused: false, billingMode: "auto", allowCreditsBurn: false, note: "" },
        },
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // None of the OpenAI siblings qualify -> fail closed (returns undefined, NEVER crosses to claude or free/paused/cool/api/alias!)
      const blocked = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              thinkingOptionId: "max",
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(blocked?.config.provider ?? "codex").toBe("codex");
      expect(blocked?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(blocked?.config.providerOptions?.service_tier).toBe("default");

      // Enable allowCreditsBurn on codex-credits-off -> direct call reroutes to codex-credits-off,
      // EXCEPT internal sessions, explicit opt-outs, and explicit OPENAI_API_KEY overrides stay untouched!
      const configBurnOn = parseSmartRouterConfig({
        policy: { excludeFreePlans: true },
        providerControls: {
          "codex-paused": { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "" },
          "codex-credits-off": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });

      const internalSkipped = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
              internal: true,
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => configBurnOn,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(internalSkipped).toBeUndefined();

      const optOutSkipped = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            metadata: { [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: false },
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => configBurnOn,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(optOutSkipped?.config.provider ?? "codex").toBe("codex");
      expect(optOutSkipped?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBe(false);
      expect(optOutSkipped?.config.providerOptions?.service_tier).toBe("default");

      const apiOverrideSkipped = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            env: { OPENAI_API_KEY: "test-placeholder-key" },
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => configBurnOn,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(apiOverrideSkipped).toBeUndefined();

      const reroutedToBurn = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: {
              provider: "codex" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => configBurnOn,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(reroutedToBurn?.config.provider).toBe("codex-credits-off");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("4. healthy slot stays untouched, incompatible model skips sibling, and stale cache refuses credits-burn reroute", async () => {
    jest.useFakeTimers({ now: NOW });
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-edge-"));
    let cache: SmartRouterUsageCache | undefined;
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      await writeCodexAuth(join(dir, ".codex"), "acct-a", "a@example.com");
      await writeCodexAuth(plusDir, "acct-b", "b@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex" }),
        makeCodexMeta({ id: "codex-plus", label: "Codex · plus", isolatedHomePath: plusDir }),
      ];

      let now = NOW;
      let codexUsedPct = 10;
      let probeFailing = false;
      const makeReports = (): NormalizedUsageReport[] =>
        probeFailing
          ? []
          : (parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-a",
              sourceId: "codex",
              account: { label: "a@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: codexUsedPct, remainingPct: 100 - codexUsedPct, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-b",
              sourceId: "codex",
              account: { label: "b@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 5000, unit: "credits" }],
              },
            },
          ]),
        ) ?? []);

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }, { id: "special-only", label: "Special" }] },
              { provider: "codex-plus", label: "Codex · plus", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }] },
            ],
          }),
        },
      };
      cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => now,
        probeUsage: async () => makeReports(),
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const config = parseSmartRouterConfig({
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // 4a: Healthy requested slot stays untouched
      const healthyUntouched = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(healthyUntouched?.config.provider ?? "codex").toBe("codex");
      expect(healthyUntouched?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(healthyUntouched?.config.providerOptions?.service_tier).toBe("priority");

      // 4b: Exhaust codex -> requesting model NOT supported by codex-plus skips codex-plus
      codexUsedPct = 100;
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const incompatModel = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "special-only" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(incompatModel?.config.provider ?? "codex").toBe("codex");
      expect(incompatModel?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(incompatModel?.config.providerOptions?.service_tier).toBe("default");

      // 4c: Compatible model succeeds while reports are fresh, then stale cache (> 5m) refuses credits-burn reroute
      const freshBurnReroute = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(freshBurnReroute?.config.provider).toBe("codex-plus");

      probeFailing = true;
      now += 4.5 * 60_000;
      const refreshed = Promise.withResolvers<void>();
      const stop = cache.subscribeRefreshCycle(cycle => {
        if (cycle.source === "base") refreshed.resolve();
      });
      // Between 4m and STALE_TTL_MS (5m) when live refresh cannot update cache, getUsageForCreateHook
      // returns cached reports while isStale(4m) is true -> credits-burn reroute must fail closed.
      const staleBurnBlocked = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(staleBurnBlocked?.config.provider ?? "codex").toBe("codex");
      expect(staleBurnBlocked?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);
      await refreshed.promise;
      stop();

      // 4d: Expired cache (> 5m STALE_TTL_MS) suppresses Preferred/Fast and surfaces usage-freshness warning in host-summary
      now += 2 * 60_000;
      const source = createSmartRouterUsageSource({
        getConfig: () => config,
        usageCache: cache,
        now: () => now,
      });
      const expiredDiscovered = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const expiredReport = expiredDiscovered[0]?.report;
      expect(expiredReport?.status).toBe("available");
      if (expiredReport && expiredReport.status === "available") {
        expect(expiredReport.windows).toEqual([]);
        const ids = (expiredReport.details ?? []).map((d) => d.id);
        expect(ids).toContain("usage-freshness");
        expect(ids).not.toContain("preferred-native:openai");
        expect(ids).not.toContain("codex-fast");
        expect(ids.some((id) => id.startsWith("route:"))).toBe(false);
      }
    } finally {
      cache?.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("5. custom slot falls back to implicit built-in base provider absent from config.json, and excludes cooled-down same-account aliases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-reverse-"));
    try {
      const customDir = join(dir, ".ai-accounts/codex/custom");
      const coolDir = join(dir, ".ai-accounts/codex/cool");
      const coolAliasDir = join(dir, ".ai-accounts/codex/cool-alias");
      await writeCodexAuth(join(dir, ".codex"), "acct-base", "base@example.com");
      await writeCodexAuth(customDir, "acct-custom", "custom@example.com");
      await writeCodexAuth(coolDir, "acct-cool", "cool@example.com");
      await writeCodexAuth(coolAliasDir, "acct-cool", "cool@example.com");

      // Note: built-in `codex` is deliberately OMITTED from `providerMeta` (normal Paseo config.json state).
      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex-custom", label: "Codex · custom", isolatedHomePath: customDir }),
        makeCodexMeta({ id: "codex-cool", label: "Codex · cool", isolatedHomePath: coolDir }),
        makeCodexMeta({ id: "codex-cool-alias", label: "Codex · cool-alias", isolatedHomePath: coolAliasDir }),
      ];

      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-base",
              sourceId: "codex",
              account: { label: "base@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 30, remainingPct: 70, resetsAt: isoAfterHours(90), durationSeconds: 604800 }],
                balances: [],
              },
            },
            {
              id: "codex:acct-custom",
              sourceId: "codex",
              account: { label: "custom@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-cool",
              sourceId: "codex",
              account: { label: "cool@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(150), durationSeconds: 604800 }],
                balances: [],
              },
            },
          ]),
        ) ?? [];

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }] },
              { provider: "codex-custom", label: "Codex · custom", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }] },
              { provider: "codex-cool", label: "Codex · cool", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }] },
              { provider: "codex-cool-alias", label: "Codex · cool-alias", available: true, enabled: true, models: [{ id: "gpt-6.3-astra", label: "Astra" }] },
            ],
          }),
        },
      };

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const cooldowns = new CooldownStore(join(dir, "cooldowns.json"));
      await cooldowns.setCooldown({
        provider: "codex-cool",
        untilMs: NOW + 3600_000,
        reason: "5h rate limit",
        nowMs: NOW,
      });

      const config = parseSmartRouterConfig({});
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // Request exhausted `codex-custom`: `codex-cool` is in cooldown AND `codex-cool-alias` shares
      // its underlying `acct-cool` identity, so reroute MUST skip both and pick implicit built-in `codex`!
      const res = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: {
              provider: "codex-custom" as never,
              cwd: "/tmp/proj",
              model: "gpt-6.3-astra",
            },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          cooldownStore: cooldowns,
          now: () => NOW,
        },
      );
      expect(res?.config.provider).toBe("codex");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("6. P0 #1: unreadable config metadata never cross-family reroutes a misnamed custom slot (codex-red extending claude)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-p0-1-"));
    try {
      await writeCodexAuth(join(dir, ".codex"), "acct-codex", "codex@example.com");
      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-codex",
              sourceId: "codex",
              account: { label: "codex@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(100), durationSeconds: 604800 }],
                balances: [],
              },
            },
          ]),
        ) ?? [];
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-red", label: "Claude custom named codex-red", available: true, enabled: true, models: [{ id: "claude-opus-5-5" }] },
            ],
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        // Simulate config.json read failure: meta is empty & readError=true!
        readProviderMetaResult: async () => ({ readError: true, meta: [] }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // Caller omits model and calls `codex-red` -> MUST NOT cross-family reroute to built-in `codex`!
      const res = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex-red" as never, cwd: "/tmp/proj" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => parseSmartRouterConfig({}), usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(res).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("7. P0 #2 & P1 #11: revoking allowCreditsBurn/pause/guard or reload during workspace await aborts reroute and mode upgrade", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-p0-2-"));
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      await writeCodexAuth(join(dir, ".codex"), "acct-a", "a@example.com");
      await writeCodexAuth(plusDir, "acct-b", "b@example.com");
      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex" }),
        makeCodexMeta({ id: "codex-plus", label: "Codex · plus", isolatedHomePath: plusDir }),
      ];
      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-a",
              sourceId: "codex",
              account: { label: "a@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-b",
              sourceId: "codex",
              account: { label: "b@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 200, unit: "credits" }],
              },
            },
          ]),
        ) ?? [];

      let liveConfig = parseSmartRouterConfig({
        policy: { nativeUnattendedModeGuard: true },
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      let settingsUsable = true;
      let releaseWorkspace!: () => void;
      const workspaceEntered = new Promise<void>((resolve) => {
        releaseWorkspace = resolve;
      });
      let unblockWorkspace!: () => void;
      const workspaceGate = new Promise<void>((resolve) => {
        unblockWorkspace = resolve;
      });

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }], modes: [{ id: "full-access", isUnattended: true }] },
              { provider: "codex-plus", label: "Codex · plus", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }], modes: [{ id: "full-access", isUnattended: true }] },
            ],
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => {
              releaseWorkspace();
              await workspaceGate;
              return { background: false };
            },
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      const pending = handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => liveConfig,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
          isSettingsUsable: () => settingsUsable,
        },
      );

      await workspaceEntered;
      // Mid-flight revocation during the last async await!
      liveConfig = parseSmartRouterConfig({
        policy: { nativeUnattendedModeGuard: false },
        providerControls: {
          "codex-plus": { paused: true, billingMode: "auto", allowCreditsBurn: false, note: "" },
        },
      });
      unblockWorkspace();

      const res = await pending;
      // Both reroute AND unattended mode upgrade must be aborted, with zero decision log entries!
      expect(res?.config.provider ?? "codex").toBe("codex");
      expect(res?.config.modeId).toBeUndefined();
      expect(res?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(await log.list(10)).toEqual([]);

      // Also verify settings reload (`isSettingsUsable() === false`) skips Option B cleanly (P1 #11).
      liveConfig = parseSmartRouterConfig({
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      settingsUsable = false;
      const reloadSkipped = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        {
          paseo: fakePaseo as never,
          getConfig: () => liveConfig,
          usageCache: cache,
          decisionLog: log,
          now: () => NOW,
          isSettingsUsable: () => settingsUsable,
        },
      );
      expect(reloadSkipped).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("8. P0 #3 & P1 #10: 61s failed refresh, zeroed balance during refresh, stale upstream observedAt, and invalidateHostProviders+empty refresh all fail closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-p0-3-"));
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      await writeCodexAuth(join(dir, ".codex"), "acct-a", "a@example.com");
      await writeCodexAuth(plusDir, "acct-b", "b@example.com");
      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex" }),
        makeCodexMeta({ id: "codex-plus", label: "Codex · plus", isolatedHomePath: plusDir }),
      ];

      let now = NOW;
      let plusCredits = 200;
      let plusObservedAt: string | null = new Date(NOW).toISOString();
      let failProbe = false;
      const makeReports = () =>
        failProbe
          ? []
          : (parseCliUsageJsonForTest(
              JSON.stringify([
                {
                  id: "codex:acct-a",
                  sourceId: "codex",
                  account: { label: "a@example.com" },
                  report: {
                    status: "available",
                    planLabel: "prolite",
                    observedAt: new Date(now).toISOString(),
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
                  },
                },
                {
                  id: "codex:acct-b",
                  sourceId: "codex",
                  account: { label: "b@example.com" },
                  report: {
                    status: "available",
                    planLabel: "plus",
                    observedAt: plusObservedAt,
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: plusCredits, unit: "credits" }],
                  },
                },
              ]),
            ) ?? []);

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-plus", label: "Codex · plus", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => now,
        probeUsage: async () => makeReports(),
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({
        providerControls: {
          "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // 8a: 61 seconds later + refresh failure -> MUST refuse credits burn!
      now = NOW + 61_000;
      failProbe = true;
      const blocked61s = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(blocked61s?.config.provider ?? "codex").toBe("codex");
      expect(blocked61s?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();

      // 8b: 270 seconds later + refresh returns explicit credits: 0 -> MUST refuse credits burn!
      now = NOW + 270_000;
      failProbe = false;
      plusCredits = 0;
      plusObservedAt = new Date(now).toISOString();
      const blockedZero = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(blockedZero?.config.provider ?? "codex").toBe("codex");
      expect(blockedZero?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(blockedZero?.config.providerOptions?.service_tier).toBe("default");

      // 8c: Upstream CLI report carries positive credits but stale observedAt (>60s old) -> MUST refuse credits burn!
      plusCredits = 200;
      plusObservedAt = new Date(now - 120_000).toISOString();
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const blockedStaleObserved = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(blockedStaleObserved?.config.provider ?? "codex").toBe("codex");
      expect(blockedStaleObserved?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(blockedStaleObserved?.config.providerOptions?.service_tier).toBe("default");

      // 8d: P1 #10 — invalidateHostProviders() + empty refresh must purge expired reports completely
      cache.invalidateHostProviders();
      failProbe = true;
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: false });
      expect(cache.peekReports()).toEqual([]);
      expect(cache.isExpired()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("9. P1 #4, #5, #6, #7, #8, #9: Codex specialty/cap guards, cross-family Free ban, CODEX_API_KEY/GOOGLE_GEMINI_BASE_URL skip, mixed identity alias, disk unauthenticated, Claude weekly_model_* + global", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-p1-all-"));
    try {
      const specDir = join(dir, ".ai-accounts/codex/spec");
      const capDir = join(dir, ".ai-accounts/codex/cap");
      const unauthDir = join(dir, ".ai-accounts/codex/unauth");
      const claudeFreeDir = join(dir, ".ai-accounts/claude/free");
      const claudeOpusDir = join(dir, ".ai-accounts/claude/opus");
      const claudeGlobalDir = join(dir, ".ai-accounts/claude/global");
      const agyFreeDir = join(dir, ".ai-accounts/agy/free");
      await writeCodexAuth(join(dir, ".codex"), "acct-main", "main@example.com");
      await writeCodexAuth(specDir, "acct-spec", "spec@example.com");
      await writeCodexAuth(capDir, "acct-cap", "cap@example.com");
      await writeCodexAuth(unauthDir, "acct-unauth", "unauth@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "main@example.com" }),
        makeCodexMeta({ id: "codex-spec", label: "Codex · spec", isolatedHomePath: specDir }),
        makeCodexMeta({ id: "codex-cap", label: "Codex · cap", isolatedHomePath: capDir }),
        // Explicit disk unauthenticated (P1 #8)
        makeCodexMeta({ id: "codex-unauth", label: "Codex · unauth", isolatedHomePath: unauthDir, authStatus: "unauthenticated" }),
        // Mixed identity alias: shares main@example.com email with default `codex`, lacks accountId (P1 #7)
        makeCodexMeta({ id: "codex-email-alias", label: "Codex · alias", accountLabel: "main@example.com" }),
        {
          id: "claude",
          label: "Claude",
          extendsProvider: null,
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "claude-main@example.com",
        },
        {
          id: "claude-free",
          label: "Claude · free",
          extendsProvider: "claude",
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: claudeFreeDir,
          authStatus: "authenticated",
          accountLabel: "claude-free@example.com",
        },
        {
          id: "claude-opus-out",
          label: "Claude · opus-out",
          extendsProvider: "claude",
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: claudeOpusDir,
          authStatus: "authenticated",
          accountLabel: "claude-opus@example.com",
        },
        {
          id: "claude-global-out",
          label: "Claude · global-out",
          extendsProvider: "claude",
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: claudeGlobalDir,
          authStatus: "authenticated",
          accountLabel: "claude-global@example.com",
        },
        {
          id: "better-paseo-antigravity",
          label: "Antigravity",
          extendsProvider: null,
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "agy-main@example.com",
        },
        {
          id: "better-paseo-antigravity-free",
          label: "Antigravity · free",
          extendsProvider: "better-paseo-antigravity",
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: agyFreeDir,
          authStatus: "authenticated",
          accountLabel: "agy-free@example.com",
        },
      ];

      const reports: NormalizedUsageReport[] = [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "prolite",
          accountLabel: "main@example.com",
          authStatus: "authenticated",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
          balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
        },
        // P1 #4a: credits-only with ONLY `code_review:weekly` specialty window
        {
          sourceId: "codex-spec",
          status: "available",
          planLabel: "credits-only",
          accountLabel: "spec@example.com",
          authStatus: "authenticated",
          windows: [{ id: "code_review:weekly", label: "Code Review Weekly", usedPct: 1, remainingPct: 99, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [{ id: "credits", label: "Credits", remaining: 110, unit: "credits" }],
        },
        // P1 #4b: exhausted weekly, real `credits: 0`, spending cap `individual_limit_credits: 11`
        {
          sourceId: "codex-cap",
          status: "available",
          planLabel: "plus",
          accountLabel: "cap@example.com",
          authStatus: "authenticated",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [
            { id: "credits", label: "Credits", remaining: 0, unit: "credits" },
            { id: "individual_limit_credits", label: "Individual limit", remaining: 11, unit: "credits" },
          ],
        },
        // P1 #8: cached authenticated report contradicting disk `authStatus: "unauthenticated"`
        {
          sourceId: "codex-unauth",
          status: "available",
          planLabel: "plus",
          accountLabel: "unauth@example.com",
          authStatus: "authenticated",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [],
        },
        // P1 #7: email alias lacking accountId matching default codex's email
        {
          sourceId: "codex-email-alias",
          status: "available",
          planLabel: "plus",
          accountLabel: "main@example.com",
          authStatus: "authenticated",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [],
        },
        // Claude exhausted primary + Free sibling + Opus-exhausted sibling + Global-exhausted sibling
        {
          sourceId: "claude",
          status: "available",
          planLabel: "max",
          accountLabel: "claude-main@example.com",
          authStatus: "authenticated",
          windows: [{ id: "seven_day", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
          balances: [],
        },
        {
          sourceId: "claude-free",
          status: "available",
          planLabel: "Free",
          accountLabel: "claude-free@example.com",
          authStatus: "authenticated",
          windows: [{ id: "seven_day", label: "Weekly", usedPct: 1, remainingPct: 99, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [],
        },
        {
          sourceId: "claude-opus-out",
          status: "available",
          planLabel: "max",
          accountLabel: "claude-opus@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "seven_day", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
            { id: "weekly_model_opus", label: "Opus Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
          ],
          balances: [],
        },
        {
          sourceId: "claude-global-out",
          status: "available",
          planLabel: "max",
          accountLabel: "claude-global@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "seven_day", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
            { id: "seven_day_opus", label: "Opus Weekly", usedPct: 1, remainingPct: 99, resetsAt: isoAfterHours(120), durationSeconds: 604800 },
          ],
          balances: [],
        },
        // Antigravity exhausted primary + Free sibling
        {
          sourceId: "better-paseo-antigravity",
          status: "available",
          planLabel: "Ultra",
          accountLabel: "agy-main@example.com",
          authStatus: "authenticated",
          windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(40), durationSeconds: 604800 }],
          balances: [],
        },
        {
          sourceId: "better-paseo-antigravity-free",
          status: "available",
          planLabel: "Free",
          accountLabel: "agy-free@example.com",
          authStatus: "authenticated",
          windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 1, remainingPct: 99, resetsAt: isoAfterHours(40), durationSeconds: 604800 }],
          balances: [],
        },
      ];

      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: meta.map((m) => ({
              provider: m.id,
              label: m.label,
              available: true,
              enabled: true,
              models:
                m.baseFamily === "codex"
                  ? [{ id: "gpt-6.3-astra" }]
                  : m.baseFamily === "claude"
                    ? [{ id: "claude-opus-5-5" }]
                    : [{ id: "gemini-4-neon" }],
            })),
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => reports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const config = parseSmartRouterConfig({
        policy: { excludeFreePlans: false },
        providerControls: {
          "codex-cap": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      // None of codex-spec / codex-cap / codex-unauth / codex-email-alias may be selected!
      const codexNoReroute = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(codexNoReroute?.config.provider ?? "codex").toBe("codex");
      expect(codexNoReroute?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();

      // None of claude-free / claude-opus-out / claude-global-out may be selected for Claude Opus!
      expect(
        await handleAgentCreateBefore(
          { request: { workspaceId: "wks_1", config: { provider: "claude" as never, cwd: "/tmp/proj", model: "claude-opus-5-5" } } },
          { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
        ),
      ).toBeUndefined();

      // Antigravity Free must never be selected (stays on requested provider; no directReroute)!
      const agyFreeRes = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "better-paseo-antigravity" as never, cwd: "/tmp/proj", model: "gemini-4-neon" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(agyFreeRes?.config.provider ?? "better-paseo-antigravity").toBe("better-paseo-antigravity");
      expect(agyFreeRes?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();

      // P1 #6: CODEX_API_KEY and GOOGLE_GEMINI_BASE_URL must skip reroute AND not be stripped!
      const healthyReports: NormalizedUsageReport[] = [
        ...reports.filter((r) => r.sourceId !== "codex-unauth"),
        {
          sourceId: "codex-healthy",
          status: "available",
          planLabel: "plus",
          accountLabel: "h@example.com",
          authStatus: "authenticated",
          windows: [{ id: "weekly", label: "Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
          balances: [],
        },
        {
          sourceId: "better-paseo-antigravity-healthy",
          status: "available",
          planLabel: "Ultra",
          accountLabel: "agy-h@example.com",
          authStatus: "authenticated",
          windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 5, remainingPct: 95, resetsAt: isoAfterHours(40), durationSeconds: 604800 }],
          balances: [],
        },
      ];
      const metaWithHealthy: ProviderRuntimeMeta[] = [
        ...meta,
        makeCodexMeta({ id: "codex-healthy", label: "Codex · healthy" }),
        {
          id: "better-paseo-antigravity-healthy",
          label: "AGY · healthy",
          extendsProvider: "better-paseo-antigravity",
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "agy-h@example.com",
        },
      ];
      const fakePaseo2 = {
        providers: {
          snapshot: async () => ({
            providers: metaWithHealthy.map((m) => ({
              provider: m.id,
              label: m.label,
              available: true,
              enabled: true,
              models: m.baseFamily === "codex" ? [{ id: "gpt-6.3-astra" }] : [{ id: "gemini-4-neon" }],
            })),
          }),
        },
      };
      const cache2 = new SmartRouterUsageCache({
        statePath: join(dir, "state2.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => healthyReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta: metaWithHealthy }),
      });
      await cache2.getHostProviders(fakePaseo2 as never, { forceRefresh: true });
      await cache2.refreshUsage(fakePaseo2 as never, { forceRefresh: true });

      expect(
        await handleAgentCreateBefore(
          {
            request: {
              workspaceId: "wks_1",
              env: { CODEX_API_KEY: "test-placeholder-codex-key" },
              config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
            },
          },
          { paseo: fakePaseo2 as never, getConfig: () => config, usageCache: cache2, decisionLog: log, now: () => NOW },
        ),
      ).toBeUndefined();

      const agyBaseUrlRes = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: {
              provider: "better-paseo-antigravity" as never,
              cwd: "/tmp/proj",
              model: "gemini-4-neon",
              env: { GOOGLE_GEMINI_BASE_URL: "https://example.invalid/gemini" },
            } as never,
          },
        },
        { paseo: fakePaseo2 as never, getConfig: () => config, usageCache: cache2, decisionLog: log, now: () => NOW },
      );
      expect(agyBaseUrlRes?.config.provider ?? "better-paseo-antigravity").toBe("better-paseo-antigravity");
      expect(agyBaseUrlRes?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(
        ((agyBaseUrlRes?.config as { env?: Record<string, string> } | undefined)?.env ??
          { GOOGLE_GEMINI_BASE_URL: "https://example.invalid/gemini" }).GOOGLE_GEMINI_BASE_URL,
      ).toBe("https://example.invalid/gemini");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("10. P1 #12, #13, #14 & P2 #15, #16, #17: route/direct mutual exclusion, failed summary privacy, omitted-model decision log reload + RPC schema, listAvailable model refusal, Preferred parity & no Free Codex Fast", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-p1-p2-"));
    try {
      const plusDir = join(dir, ".ai-accounts/codex/plus");
      await writeCodexAuth(join(dir, ".codex"), "acct-old", "old@example.com");
      await writeCodexAuth(plusDir, "acct-plus", "plus@example.com");
      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "old@example.com" }),
        makeCodexMeta({ id: "codex-plus", label: "Codex · plus", isolatedHomePath: plusDir, accountLabel: "plus@example.com" }),
      ];
      const cliReports =
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-old",
              sourceId: "codex",
              account: { label: "old@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-plus",
              sourceId: "codex",
              account: { label: "plus@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: isoAfterHours(140), durationSeconds: 604800 }],
                balances: [],
              },
            },
          ]),
        ) ?? [];

      const fakePaseoFull = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-plus", label: "Codex · plus", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseoFull as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseoFull as never, { forceRefresh: true });

      const logPath = join(dir, "decisions.json");
      const log = new DecisionLogStore(logPath);
      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bad-route",
            name: "Route secret@example.com /private/var/tmp/x /tmp/y C:\\Users\\bob\\proj",
            strategy: "priority",
            candidates: [{ provider: "claude", model: "claude-opus-5-5", tier: "primary" }],
          },
        ],
      });

      // P1 #12a: carried `smart-router.route` skips Option B direct reroute
      const carriedSkipped = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            metadata: {
              [SMART_ROUTER_ROUTE_METADATA_KEY]: {
                routeId: "bad-route",
                routeName: "Multi",
                decidedAt: new Date(NOW).toISOString(),
                provider: "codex",
                model: "gpt-6.3-astra",
                reason: "primary_order",
                reasonSummary: "old",
                switches: [],
              },
            },
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseoFull as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(carriedSkipped).toBeUndefined();

      // P1 #12b: AutoResumeCoordinator refuses in-route failover when `smart-router.directReroute` is stamped
      const switchCalls: string[] = [];
      const coord = new AutoResumeCoordinator(
        { reportFailure: async () => {} } as never,
        {
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          indexPath: join(dir, "ar.json"),
          legacyIndexPath: join(dir, "ar-legacy.json"),
          switchProvider: async (p) => {
            switchCalls.push(p.provider);
          },
        },
      );
      const arRes = await coord.tryInRouteAutoFailover({
        paseo: fakePaseoFull as never,
        handle: { setMetadata: async () => {} } as never,
        snapshot: {
          id: "ag_1",
          provider: "codex-plus",
          currentModeId: "full-access",
          metadata: {
            [SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]: {
              fromProvider: "codex",
              toProvider: "codex-plus",
              reason: "exhausted",
              at: new Date(NOW).toISOString(),
            },
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "bad-route",
              routeName: "Multi",
              decidedAt: new Date(NOW).toISOString(),
              provider: "codex",
              model: "gpt-6.3-astra",
              reason: "primary_order",
              reasonSummary: "old",
              switches: [],
            },
          },
        } as never,
        model: "gpt-6.3-astra",
        entries: [],
        turnId: "t1",
        reports: cliReports,
        waitMs: 3_600_000,
        reasonText: "5h limit",
        nowMs: NOW,
      });
      expect(arRes.switched).toBe(false);
      expect(switchCalls).toEqual([]);

      // P1 #14: Omitted model direct reroute writes valid `(default)` entry, reloads in fresh store, and passes routerPreviewOutputSchema
      const omittedModelRes = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj" },
          },
        },
        { paseo: fakePaseoFull as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => NOW },
      );
      expect(omittedModelRes?.config.provider).toBe("codex-plus");
      await log.list(10); // flush write queue deterministically (no sleep!)
      const reloadedLog = new DecisionLogStore(logPath);
      const reloadedEntries = await reloadedLog.list(10);
      expect(reloadedEntries.length).toBe(1);
      expect(reloadedEntries[0]?.model).toBe("(default)");
      const preview = await buildRouterPreview({
        paseo: fakePaseoFull as never,
        config,
        usageCache: cache,
        decisionLog: reloadedLog,
        nowMs: NOW,
      });
      expect(routerPreviewOutputSchema.safeParse(preview).success).toBe(true);

      // P1 #13: Failed route with emails, /private/var, /tmp, Windows path in route name must NEVER leak into host-summary
      const source = createSmartRouterUsageSource({
        getConfig: () => config,
        usageCache: cache,
        now: () => NOW,
      });
      const summaryDiscovered = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bad-route",
        env: {},
      });
      const summaryJson = JSON.stringify(summaryDiscovered[0]?.report);
      expect(summaryJson).not.toContain("secret@example.com");
      expect(summaryJson).not.toContain("/private/var");
      expect(summaryJson).not.toContain("/tmp/y");
      expect(summaryJson).not.toContain("C:\\\\Users");

      // P2 #15: listAvailable fallback (no model lists) must refuse explicit requestedModel reroute
      const fakePaseoFallback = {
        providers: {
          snapshot: async () => {
            throw new Error("snapshot unavailable");
          },
          listAvailable: async () => ({
            providers: [
              { provider: "codex", available: true },
              { provider: "codex-plus", available: true },
            ],
          }),
        },
      };
      const cacheFallback = new SmartRouterUsageCache({
        statePath: join(dir, "state-fb.json"),
        homeOverride: dir,
        now: () => NOW,
        probeUsage: async () => cliReports,
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cacheFallback.getHostProviders(fakePaseoFallback as never, { forceRefresh: true });
      await cacheFallback.refreshUsage(fakePaseoFallback as never, { forceRefresh: true });
      const unknownModelBlocked = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseoFallback as never, getConfig: () => config, usageCache: cacheFallback, decisionLog: log, now: () => NOW },
      );
      expect(unknownModelBlocked?.config.provider ?? "codex").toBe("codex");
      expect(unknownModelBlocked?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(unknownModelBlocked?.config.providerOptions?.service_tier).toBe("default");

      // P2 #16 & #17: Preferred parity (cooled-down alias excluded) + NO Codex Fast when no healthy paid Codex exists
      const cooldowns = new CooldownStore(join(dir, "cd.json"));
      await cooldowns.setCooldown({
        provider: "codex-plus",
        untilMs: NOW + 3_600_000,
        reason: "5h limit",
        nowMs: NOW,
      });
      const sourceNoHealthy = createSmartRouterUsageSource({
        getConfig: () => parseSmartRouterConfig({ policy: { excludeFreePlans: false } }),
        usageCache: cache,
        cooldownStore: cooldowns,
        now: () => NOW,
      });
      const noHealthyDiscovered = await sourceNoHealthy.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const noHealthyRep = noHealthyDiscovered[0]?.report;
      expect(noHealthyRep?.status).toBe("available");
      if (noHealthyRep && noHealthyRep.status === "available") {
        const prefOpenAI = (noHealthyRep.details ?? []).find((d) => d.id === "preferred-native:openai");
        expect(prefOpenAI?.value).toContain("none healthy");
        expect((noHealthyRep.details ?? []).some((d) => d.id === "codex-fast")).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("11. Red-First: 60s–300s cached burning-credits slot stays Preferred with Fast off, never prints contradictory 'none healthy (slot: healthy)', and hook handles >1.5s live refresh cleanly", async () => {
    jest.useFakeTimers({ now: NOW });
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-freshness-"));
    let activeCache: SmartRouterUsageCache | undefined;
    const finishBurnRefresh = Promise.withResolvers<void>();
    const finishHealthyRefresh = Promise.withResolvers<void>();
    const finishTimeoutRefresh = Promise.withResolvers<void>();
    try {
      const burnDir = join(dir, ".ai-accounts/codex/burn");
      const aliasDir = join(dir, ".ai-accounts/codex/alias");
      await writeCodexAuth(join(dir, ".codex"), "acct-old", "old@example.com");
      await writeCodexAuth(burnDir, "acct-burn", "burn@example.com");
      await writeCodexAuth(aliasDir, "acct-burn", "burn@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "old@example.com" }),
        makeCodexMeta({ id: "codex-burn", label: "Codex · burn", isolatedHomePath: burnDir, accountLabel: "burn@example.com" }),
      ];

      let now = NOW;
      const makeReports = () =>
        parseCliUsageJsonForTest(
          JSON.stringify([
            {
              id: "codex:acct-old",
              sourceId: "codex",
              account: { label: "old@example.com" },
              report: {
                status: "available",
                planLabel: "prolite",
                windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              },
            },
            {
              id: "codex:acct-burn",
              sourceId: "codex",
              account: { label: "burn@example.com" },
              report: {
                status: "available",
                planLabel: "plus",
                windows: [
                  { id: "five_hour", label: "5-hour", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(2), durationSeconds: 18000 },
                  { id: "weekly", label: "Weekly", usedPct: 16, remainingPct: 84, resetsAt: isoAfterHours(150), durationSeconds: 604800 },
                ],
                balances: [{ id: "credits", label: "Credits", remaining: 33990, unit: "credits" }],
              },
            },
          ]),
        ) ?? [];

      let workspaceRead = false;
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-burn", label: "Codex · burn", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
        workspaces: {
          ref: () => ({
            refresh: async () => {
              workspaceRead = true;
              return { background: false };
            },
          }),
        },
      };

      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => now,
        probeUsage: async () => makeReports(),
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      activeCache = cache;
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const config = parseSmartRouterConfig({
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              { provider: "codex-burn", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
              { provider: "codex", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
            ],
          },
        ],
        providerControls: {
          "codex-burn": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });

      // 11a: Exact M4 live regression — cache is 88s old (!isFresh && !isExpired) while codex-burn is burning credits
      now = NOW + 88_000;
      const source = createSmartRouterUsageSource({
        getConfig: () => config,
        usageCache: cache,
        now: () => now,
      });
      const discovered = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const rep = discovered[0]?.report;
      expect(rep?.status).toBe("available");
      if (rep && rep.status === "available") {
        const details = rep.details ?? [];
        const poolBurn = details.find((d) => d.id === "pool:codex-burn");
        expect(poolBurn?.value).toContain("burning credits");
        expect(poolBurn?.value).toContain("33,990 credits");

        const prefOpenAI = details.find((d) => d.id === "preferred-native:openai");
        expect(prefOpenAI?.value).toContain("codex-burn");
        expect(prefOpenAI?.value).toContain("refreshing");
        expect(prefOpenAI?.value).not.toContain("none healthy");
        expect(prefOpenAI?.tone).toBe("warning");

        const codexFast = details.find((d) => d.id === "codex-fast");
        expect(codexFast).toBeDefined();
        expect(codexFast?.label).toContain("burn");
        expect(codexFast?.value).toMatch(/^default .*credits.*Fast/);
      }

      // 11b: Structural anti-contradiction — when a `healthy` slot is legitimately excluded (e.g. model incompatible),
      // `preferred-native:openai` MUST report the real exclusion reason instead of `none healthy (slot: healthy)`.
      const fakePaseoNoModel = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-burn", label: "Codex · burn", available: true, enabled: true, models: [{ id: "other-model-only" }] },
            ],
          }),
        },
      };
      await cache.getHostProviders(fakePaseoNoModel as never, { forceRefresh: true });
      const excludedDiscovered = await source.discover({
        kind: "session",
        provider: "smart-router",
        model: "bug",
        env: {},
      });
      const excludedRep = excludedDiscovered[0]?.report;
      expect(excludedRep?.status).toBe("available");
      if (excludedRep && excludedRep.status === "available") {
        const prefOpenAI = (excludedRep.details ?? []).find((d) => d.id === "preferred-native:openai");
        expect(prefOpenAI?.value).toContain("none healthy");
        expect(prefOpenAI?.value).not.toContain("codex-burn: healthy");
        expect(prefOpenAI?.value).toContain("codex-burn: model_incompatible");
      }

      // Restore compatible catalog for 11c
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      cache.dispose();

      // 11c: Sibling route-hook bug — at 88s old, a live refresh taking 1,700ms (> legacy 1,500ms timeout)
      // MUST still succeed cleanly for a credits-burn reroute instead of timing out and failing closed!
      let now2 = NOW;
      const burnRefreshStarted = Promise.withResolvers<void>();
      const cache2 = new SmartRouterUsageCache({
        statePath: join(dir, "state2.json"),
        homeOverride: dir,
        now: () => now2,
        probeUsage: async () => {
          if (now2 > NOW) {
            burnRefreshStarted.resolve();
            await finishBurnRefresh.promise;
          }
          return makeReports();
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      activeCache = cache2;
      await cache2.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache2.refreshUsage(fakePaseo as never, { forceRefresh: true });

      const log2 = new DecisionLogStore(join(dir, "decisions2.json"));
      now2 = NOW + 88_000;
      const rerouting = handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache2, decisionLog: log2, now: () => now2 },
      );
      await burnRefreshStarted.promise;
      await jest.advanceTimersByTimeAsync(1_700);
      // The workspace read follows the usage wait and precedes the final disk checks.
      expect(workspaceRead).toBe(false);
      finishBurnRefresh.resolve();
      const reroutedSlow = await rerouting;
      expect(workspaceRead).toBe(true);
      expect(reroutedSlow?.config.provider).toBe("codex-burn");
      cache2.dispose();

      // 11d: At 88s old, a direct call to a HEALTHY requested slot must return immediately without
      // waiting for the slow credits-burn live refresh (zero latency tax on healthy calls).
      let now3 = NOW;
      const healthyRefreshStarted = Promise.withResolvers<void>();
      const cache3 = new SmartRouterUsageCache({
        statePath: join(dir, "state3.json"),
        homeOverride: dir,
        now: () => now3,
        probeUsage: async () => {
          if (now3 > NOW) {
            healthyRefreshStarted.resolve();
            await finishHealthyRefresh.promise;
          }
          return (
            parseCliUsageJsonForTest(
              JSON.stringify([
                {
                  id: "codex:acct-old",
                  sourceId: "codex",
                  account: { label: "old@example.com" },
                  report: {
                    status: "available",
                    planLabel: "prolite",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
                  },
                },
                {
                  id: "codex:acct-burn",
                  sourceId: "codex",
                  account: { label: "burn@example.com" },
                  report: {
                    status: "available",
                    planLabel: "plus",
                    windows: [
                      { id: "five_hour", label: "5-hour", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(2), durationSeconds: 18000 },
                      { id: "weekly", label: "Weekly", usedPct: 16, remainingPct: 84, resetsAt: isoAfterHours(150), durationSeconds: 604800 },
                    ],
                    balances: [{ id: "credits", label: "Credits", remaining: 33990, unit: "credits" }],
                  },
                },
              ]),
            ) ?? []
          );
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      activeCache = cache3;
      await cache3.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache3.refreshUsage(fakePaseo as never, { forceRefresh: true });
      now3 = NOW + 88_000;
      const healthyFast = await handleAgentCreateBefore(
        {
          request: {
            workspaceId: "wks_1",
            config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" },
          },
        },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache3, decisionLog: log2, now: () => now3 },
      );
      expect(healthyFast?.config.provider ?? "codex").toBe("codex");
      expect(healthyFast?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(healthyFast?.config.providerOptions?.service_tier).toBe("priority");
      await jest.advanceTimersByTimeAsync(1);
      await healthyRefreshStarted.promise;
      const healthyRefresh = cache3.refreshUsage(fakePaseo as never);
      finishHealthyRefresh.resolve();
      await healthyRefresh;
      cache3.dispose();

      // 11e: On `requireFresh` timeout while cache is still within STALE_TTL_MS (88s), snapshot
      // retains non-expired reports (`isFresh: false, isExpired: false`) instead of wiping `reports: []`.
      let now4 = NOW;
      const timeoutRefreshStarted = Promise.withResolvers<void>();
      const cache4 = new SmartRouterUsageCache({
        statePath: join(dir, "state4.json"),
        homeOverride: dir,
        now: () => now4,
        probeUsage: async () => {
          if (now4 > NOW) {
            timeoutRefreshStarted.resolve();
            await finishTimeoutRefresh.promise;
          }
          return makeReports();
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      activeCache = cache4;
      await cache4.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache4.refreshUsage(fakePaseo as never, { forceRefresh: true });
      now4 = NOW + 88_000;
      const waitingForFresh = cache4.getUsageSnapshotForCreateHook(fakePaseo as never, {
        requireFresh: true,
        waitBudgetMs: 30,
      });
      await timeoutRefreshStarted.promise;
      await jest.advanceTimersByTimeAsync(29);
      expect(Bun.peek(waitingForFresh)).toBe(waitingForFresh);
      await jest.advanceTimersByTimeAsync(1);
      const timedOutSnap = await waitingForFresh;
      expect(timedOutSnap.reports.length).toBeGreaterThan(0);
      expect(timedOutSnap.isFresh).toBe(false);
      expect(timedOutSnap.isExpired).toBe(false);
      const timeoutRefresh = cache4.refreshUsage(fakePaseo as never);
      finishTimeoutRefresh.resolve();
      await timeoutRefresh;
      expect(cache4.peekUsageSnapshot().isFresh).toBe(true);
    } finally {
      finishBurnRefresh.resolve();
      finishHealthyRefresh.resolve();
      finishTimeoutRefresh.resolve();
      activeCache?.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("12. Cross-family review P0 #1 & P1 #2–#5: outer successfulAt forces --refresh, requested burning slot refreshes & reroutes to healthy peer, virtual route/pin & auto-resume refuse stale credits, mid-wait host disable aborts reroute", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-optb-r2-p0p1-"));
    try {
      const burnDir = join(dir, ".ai-accounts/codex/burn");
      const peerDir = join(dir, ".ai-accounts/codex/peer");
      await writeCodexAuth(join(dir, ".codex"), "acct-old", "old@example.com");
      await writeCodexAuth(burnDir, "acct-burn", "burn@example.com");
      await writeCodexAuth(peerDir, "acct-peer", "peer@example.com");

      const meta: ProviderRuntimeMeta[] = [
        makeCodexMeta({ id: "codex", label: "Codex", accountLabel: "old@example.com" }),
        makeCodexMeta({ id: "codex-burn", label: "Codex · burn", isolatedHomePath: burnDir, accountLabel: "burn@example.com" }),
        makeCodexMeta({ id: "codex-peer", label: "Codex · peer", isolatedHomePath: peerDir, accountLabel: "peer@example.com" }),
      ];

      // 12a (P0 #1): Paseo host UsageSourceRegistry returns 88s-old `successfulAt` with positive credits on
      // non-forced read, and real `0` credits on forced `--refresh` -> hook MUST force refresh and refuse burn!
      let now = NOW;
      const forceFlags: boolean[] = [];
      let peerUsedPct = 100;
      const fakePaseo = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-burn", label: "Codex · burn", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              { provider: "codex-peer", label: "Codex · peer", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
            ],
          }),
        },
      };
      const cache = new SmartRouterUsageCache({
        statePath: join(dir, "state.json"),
        homeOverride: dir,
        now: () => now,
        probeUsage: async (_p, opts) => {
          const forced = opts?.forceRefresh === true;
          forceFlags.push(forced);
          const sampledAt = forced ? new Date(now).toISOString() : new Date(NOW).toISOString();
          const burnCredits = forced && now > NOW ? 0 : 231;
          return (
            parseCliUsageJsonForTest(
              JSON.stringify([
                {
                  id: "codex:acct-old",
                  sourceId: "codex",
                  successfulAt: sampledAt,
                  account: { label: "old@example.com" },
                  report: {
                    status: "available",
                    planLabel: "prolite",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
                  },
                },
                {
                  id: "codex:acct-burn",
                  sourceId: "codex",
                  successfulAt: sampledAt,
                  account: { label: "burn@example.com" },
                  report: {
                    status: "available",
                    planLabel: "plus",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: burnCredits, unit: "credits" }],
                  },
                },
                {
                  id: "codex:acct-peer",
                  sourceId: "codex",
                  successfulAt: sampledAt,
                  account: { label: "peer@example.com" },
                  report: {
                    status: "available",
                    planLabel: "plus",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: peerUsedPct, remainingPct: 100 - peerUsedPct, resetsAt: isoAfterHours(140), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
                  },
                },
              ]),
            ) ?? []
          );
        },
        readDisabledProviders: async () => new Set(),
        readProviderMetaResult: async () => ({ readError: false, meta }),
      });
      await cache.getHostProviders(fakePaseo as never, { forceRefresh: true });
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      const config = parseSmartRouterConfig({
        policy: { exhaustionBehavior: "fail_closed" },
        routes: [
          {
            id: "bug",
            name: "Bug",
            strategy: "priority",
            candidates: [
              { provider: "codex-burn", model: "gpt-6.3-astra", thinkingOptionId: "max", tier: "primary" },
            ],
          },
        ],
        providerControls: {
          "codex-burn": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
        },
      });
      const log = new DecisionLogStore(join(dir, "decisions.json"));

      now = NOW + 88_000;
      forceFlags.length = 0;
      const p0Blocked = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(p0Blocked?.config.provider ?? "codex").toBe("codex");
      expect(p0Blocked?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(p0Blocked?.config.providerOptions?.service_tier).toBe("default");
      // Must perform ONE forced refresh without launching a redundant non-forced probe first (P0 #1 + P2 #1)
      expect(forceFlags).toEqual([true]);

      // 12b (P1 #2): Requesting `codex-burn` ITSELF when 88s cache thought it had credits while `codex-peer`
      // has normal subscription headroom -> forces refresh, sees `codex-burn` at 0 credits, and reroutes to `codex-peer`!
      now = NOW;
      peerUsedPct = 10;
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      now = NOW + 88_000;
      const p1RequestedBurnRerouted = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex-burn" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
      );
      expect(p1RequestedBurnRerouted?.config.provider).toBe("codex-peer");

      // 12c (P1 #3): Virtual `smart-router/bug` refuses stale 88s credits burn when live refresh confirms 0 credits
      now = NOW;
      peerUsedPct = 100;
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      now = NOW + 88_000;
      await expect(
        handleAgentCreateBefore(
          { request: { workspaceId: "wks_1", config: { provider: "smart-router" as never, cwd: "/tmp/proj", model: "bug" } } },
          { paseo: fakePaseo as never, getConfig: () => config, usageCache: cache, decisionLog: log, now: () => now },
        ),
      ).rejects.toThrow();

      // 12d (P1 #4): Auto-resume in-route failover refuses 88s stale credits burn when cache wasn't refreshed
      now = NOW;
      await cache.refreshUsage(fakePaseo as never, { forceRefresh: true });
      now = NOW + 88_000;
      const switchCalls: string[] = [];
      const coord = new AutoResumeCoordinator(
        { reportFailure: async () => {} } as never,
        {
          getConfig: () => config,
          usageCache: cache,
          decisionLog: log,
          indexPath: join(dir, "ar.json"),
          legacyIndexPath: join(dir, "ar-legacy.json"),
          switchProvider: async (p) => {
            switchCalls.push(p.provider);
          },
        },
      );
      const failoverRes = await coord.tryInRouteAutoFailover({
        paseo: fakePaseo as never,
        handle: { setMetadata: async () => {} } as never,
        snapshot: {
          id: "ag_1",
          provider: "codex",
          currentModeId: "full-access",
          metadata: {
            [SMART_ROUTER_ROUTE_METADATA_KEY]: {
              routeId: "bug",
              routeName: "Bug",
              decidedAt: new Date(NOW).toISOString(),
              provider: "codex",
              model: "gpt-6.3-astra",
              reason: "primary_order",
              reasonSummary: "init",
              switches: [],
            },
          },
        } as never,
        model: "gpt-6.3-astra",
        entries: [],
        turnId: "t1",
        reports: cache.peekReports(),
        waitMs: 3_600_000,
        reasonText: "5h limit",
        nowMs: now,
      });
      expect(failoverRes.switched).toBe(false);
      expect(switchCalls).toEqual([]);

      // 12e (P1 #5): Mid-wait host catalog disable committed during refresh aborts direct reroute at final barrier
      let burnDisabledMidWait = false;
      let now5 = NOW;
      const fakePaseo5 = {
        providers: {
          snapshot: async () => ({
            providers: [
              { provider: "codex", label: "Codex", available: true, enabled: true, models: [{ id: "gpt-6.3-astra" }] },
              {
                provider: "codex-burn",
                label: "Codex · burn",
                available: !burnDisabledMidWait,
                enabled: !burnDisabledMidWait,
                models: [{ id: "gpt-6.3-astra" }],
              },
            ],
          }),
        },
      };
      let cache5!: SmartRouterUsageCache;
      cache5 = new SmartRouterUsageCache({
        statePath: join(dir, "state5.json"),
        homeOverride: dir,
        now: () => now5,
        probeUsage: async () => {
          if (now5 > NOW) {
            burnDisabledMidWait = true;
            await cache5.getHostProviders(fakePaseo5 as never, { forceRefresh: true });
          }
          return (
            parseCliUsageJsonForTest(
              JSON.stringify([
                {
                  id: "codex:acct-old",
                  sourceId: "codex",
                  successfulAt: new Date(now5).toISOString(),
                  account: { label: "old@example.com" },
                  report: {
                    status: "available",
                    planLabel: "prolite",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(80), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
                  },
                },
                {
                  id: "codex:acct-burn",
                  sourceId: "codex",
                  successfulAt: new Date(now5).toISOString(),
                  account: { label: "burn@example.com" },
                  report: {
                    status: "available",
                    planLabel: "plus",
                    windows: [{ id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: isoAfterHours(120), durationSeconds: 604800 }],
                    balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
                  },
                },
              ]),
            ) ?? []
          );
        },
        readDisabledProviders: async () => (burnDisabledMidWait ? new Set(["codex-burn"]) : new Set()),
        readProviderMetaResult: async () => ({ readError: false, meta: meta.slice(0, 2) }),
      });
      await cache5.getHostProviders(fakePaseo5 as never, { forceRefresh: true });
      await cache5.refreshUsage(fakePaseo5 as never, { forceRefresh: true });
      now5 = NOW + 88_000;
      const midWaitDisabled = await handleAgentCreateBefore(
        { request: { workspaceId: "wks_1", config: { provider: "codex" as never, cwd: "/tmp/proj", model: "gpt-6.3-astra" } } },
        { paseo: fakePaseo5 as never, getConfig: () => config, usageCache: cache5, decisionLog: log, now: () => now5 },
      );
      expect(midWaitDisabled?.config.provider ?? "codex").toBe("codex");
      expect(midWaitDisabled?.metadata?.[SMART_ROUTER_DIRECT_REROUTE_METADATA_KEY]).toBeUndefined();
      expect(midWaitDisabled?.config.providerOptions?.service_tier).toBe("default");
      cache5.dispose();
      cache.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
