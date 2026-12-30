import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  evaluateStrictSubscriptionAdmission,
  quotaReboundWindowRecordSchema,
  stepWindowReboundState,
  type ProviderObservationEvidence,
  type QuotaReboundWindowRecord,
} from "../shared/quota-rebound";
import { parseSmartRouterConfig } from "../shared/settings";
import type { NormalizedUsageReport } from "../shared/usage-types";
import { hashAnonymousAccountId } from "./account-identity";
import { CooldownStore } from "./cooldown-store";
import { probeCodexExtrasForSlots, type CodexExtrasProbeResult } from "./engine-profile-probes";
import { DecisionLogStore } from "./decision-log";
import { enforceStrictNoCreditsBurnAtOpen, handleAgentCreateBefore, verifyStrictSlotAdmission } from "./route-hook";
import { parseUsageEntriesForTest, SmartRouterUsageCache } from "./usage-cache";

const now = Date.parse("2026-12-01T12:00:00Z");
const config = parseSmartRouterConfig({});
const slot = "codex-work";
const account = "account-a";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

function report(sourceId: string, credits: number | null = 0, usedPct = 10, sampleClock = now): NormalizedUsageReport {
  return {
    sourceId, status: "available", planLabel: "Pro", authStatus: "authenticated",
    observedAt: new Date(sampleClock - 10_000).toISOString(),
    windows: [
      { id: "weekly", label: "Weekly", usedPct, remainingPct: 100 - usedPct,
        resetsAt: new Date(sampleClock + 36_000_000).toISOString(), durationSeconds: 604800 },
      { id: "five_hour", label: "Session", usedPct: 10, remainingPct: 90,
        resetsAt: new Date(sampleClock + 3_600_000).toISOString(), durationSeconds: 18000 },
    ],
    balances: [{ id: "credits", label: "Credits", unit: "credits", remaining: credits }],
    hasUnknownCredits: credits === null,
  };
}

function extrasResult(
  sourceId: string,
  accountId: string | null,
  credits: number | null | "absent" = 0,
  status: CodexExtrasProbeResult["status"] = "available",
  observedAtMs = now - 10_000,
): CodexExtrasProbeResult {
  const creditsState =
    credits === "absent"
      ? "absent"
      : credits === null
        ? "unknown"
        : credits > 0
          ? "positive"
          : "zero";
  return {
    sourceId,
    status,
    authStatus: status === "available" ? "authenticated" : "unknown",
    accountId,
    resetCredits: null,
    additionalWindows: [],
    ...(status === "available" ? { creditsState, creditsRemaining: typeof credits === "number" ? credits : null } : {}),
    observedAt: status === "available" ? new Date(observedAtMs).toISOString() : null,
  };
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "quota-evidence-"));
  const statePath = join(dir, "router-state.json");
  const home = join(dir, "account");
  await mkdir(home, { mode: 0o700 });
  await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: account } }));
  const input = {
    clock: now, metaError: false, allowRecovery: true, loggedOut: false, enabled: true,
    base: [{ ...report("codex"), _accountId: account }] as Array<NormalizedUsageReport & { _accountId?: string | null }>,
    extras: [extrasResult(slot, account, 0)] as CodexExtrasProbeResult[],
  };
  const cache = new SmartRouterUsageCache({
    statePath, homeOverride: dir, now: () => input.clock,
    canRecoverSubscription: () => input.allowRecovery,
    probeUsage: async () => input.base,
    readProviderMetaResult: async () => ({
      readError: input.metaError, meta: input.metaError ? [] : [{
        id: slot, baseFamily: "codex", label: "Work", extendsProvider: "codex", enabled: input.enabled,
        isCustomProfile: true, billingMode: "subscription", hasApiKeyEnv: false,
        baseUrlHost: null, isolatedHomePath: home, accountLabel: null,
        authStatus: input.loggedOut ? "unauthenticated" : "authenticated",
      }],
    }),
    readDisabledProviders: async () => new Set(),
    probeCodexExtras: async () => (input.metaError ? [] : input.extras),
  });
  const samples: ProviderObservationEvidence[] = [];
  const forgotten: string[] = [];
  cache.subscribeObservations(batch => samples.push(...batch));
  cache.subscribeProviderForget(id => { if (id) forgotten.push(id); });
  const refresh = async (forceRefresh = true) => {
    const out = await cache.refreshUsage(null, { forceRefresh });
    await cache.waitForCodexExtras();
    return cache.peekReports().length > 0 ? cache.peekReports() : out;
  };
  cleanup.push(async () => {
    cache.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { input, cache, dir, home, statePath, samples, forgotten, refresh };
}

const workspace = "workspace";
// Fixed output of Paseo 0.23.1 codexAccountKey for the OIDC subject below.
const opaque = "37e2faf5a6401c66e281078f8bddcac7e4e05c17f33c0d9e0d698d4e42204752";

async function writeSeat(home: string, user: string | null) {
  const jwt = (claims: object) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`;
  await writeFile(join(home, "auth.json"), JSON.stringify({
    tokens: user === null ? {} : {
      account_id: workspace,
      access_token: jwt(user.includes("|") ? { sub: user } : {
        "https://api.openai.com/auth": { chatgpt_user_id: user },
      }),
      id_token: jwt({ sub: "lower-priority", email: "same@example.test" }),
    },
  }));
}

test.each([
  ["member", "workspace"],
  ["member", "member.workspace"],
  ["auth0|opaque", opaque],
])("Codex seat %s retains strict subscription access with report key %s", async (user, key) => {
  const dir = await mkdtemp(join(tmpdir(), "quota-seat-"));
  const home = join(dir, ".codex");
  await mkdir(home, { mode: 0o700 });
  await writeSeat(home, user);
  const sampleClock = Date.now() + 12_000;
  const reading = (balance: number | null = 0) => report("codex", balance, 10, sampleClock);
  const row = {
    fetchedAt: new Date(sampleClock - 11_000).toISOString(),
    refreshDeferred: false,
    id: `codex:${key}`, sourceId: "codex", providerInstances: [{ id: "codex" }],
    account: { label: "same@example.test" }, report: reading(),
  };
  const cache = new SmartRouterUsageCache({
    statePath: join(dir, "router-state.json"), homeOverride: dir, now: () => sampleClock,
    canRecoverSubscription: () => true,
    readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    readDisabledProviders: async () => new Set(),
    probeUsage: async () => parseUsageEntriesForTest([row]) ?? [],
  });
  cleanup.push(async () => {
    cache.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const context = {
    paseo: {} as never, usageCache: cache, getConfig: () => config, now: () => sampleClock,
    decisionLog: new DecisionLogStore(join(dir, "decisions.json")),
  };
  const refresh = () => cache.refreshUsage(null, { forceRefresh: true });
  const check = async (allowed: boolean) => {
    for (const label of ["smart-router.no-credits-burn", '"smart-router.no-credits-burn"']) {
      const request = {
        workspaceId: "ws", config: { provider: "codex" as const, cwd: dir, model: "gpt-6" },
        provider: "codex", purpose: "interactive" as const, env: {}, metadata: {}, labels: { [label]: "true" },
      };
      const create = () => handleAgentCreateBefore({ request }, context);
      const open = () => enforceStrictNoCreditsBurnAtOpen(request, context);
      if (allowed) {
        expect((await create())?.config.provider ?? "codex").toBe("codex");
        await open();
      } else {
        await expect(create()).rejects.toThrow();
        await expect(open()).rejects.toThrow();
      }
      const resume = await verifyStrictSlotAdmission(request, { provider: "codex" }, context, {
        handle: { refresh: async () => ({ agent: request }) } as never,
      });
      expect(resume).toMatchObject({ strict: true, admitted: allowed, usingCreditsBurn: false });
    }
  };
  expect(await refresh()).toHaveLength(1);
  const original = cache.getStableAccountKey("codex");
  expect(original).toBeTruthy();
  expect(cache.peekLatestEvidence("codex")?.accountKey).toBe(original);
  await check(true);
  for (const bad of ["codex:Member.workspace", "codex:other.workspace", "codex:member.other", "codex:unknown", "codex:", ""]) {
    row.id = bad;
    expect(await refresh()).toHaveLength(0);
    await check(false);
  }
  row.id = `codex:${key}`;
  await refresh();
  await check(true);
  for (const balance of [10, null]) {
    row.report = reading(balance);
    await refresh();
    await check(false);
  }
  row.report = reading();
  await refresh();
  await check(true);
  await writeSeat(home, "replacement");
  await cache.refreshDefaultHomeApiKeys();
  expect(cache.getStableAccountKey("codex")).not.toBe(original);
  expect(cache.peekReports()).toHaveLength(0);
  if (key === workspace) {
    const changed = new Date(sampleClock - 5_000);
    await utimes(join(home, "auth.json"), changed, changed);
    // A cached success and an in-flight request both belong to the previous seat.
    row.refreshDeferred = true;
    row.fetchedAt = new Date(sampleClock - 100).toISOString();
    expect(await refresh()).toHaveLength(0);
    await check(false);
    row.refreshDeferred = false;
    row.report.observedAt = new Date(sampleClock).toISOString();
    for (const start of ["", new Date(sampleClock - 11_000).toISOString(), changed.toISOString()]) {
      row.fetchedAt = start;
      expect(await refresh()).toHaveLength(0);
      await check(false);
    }
    row.fetchedAt = new Date(sampleClock - 100).toISOString();
    expect(await refresh()).toHaveLength(1);
    await check(true);
  }
  await writeSeat(home, null);
  expect(await refresh()).toHaveLength(0);
  await check(false);
});

test("a shared Codex workspace cannot lend a seat to another instance or a legacy workspace-only report", async () => {
  const { cache, input, dir, home, refresh } = await fixture();
  const base = join(dir, ".codex");
  await mkdir(base, { mode: 0o700 });
  await writeSeat(base, "member");
  await writeSeat(home, "other");
  input.extras = [];
  const observed = new Date(Date.now() + 1000).toISOString();
  const read = async (key: string, ids: string[]) => {
    const rows = parseUsageEntriesForTest([{
      sourceId: "codex", id: `codex:${key}`, account: { label: "same@example.test" },
      fetchedAt: observed, providerInstances: ids.map(id => ({ id })),
      report: { ...report("codex"), observedAt: observed },
    }])!;
    input.base = rows;
    return (await refresh()).map(r => r.sourceId);
  };
  expect(await read("workspace", ["codex"])).toEqual([]);
  expect(await read("workspace", ["codex", slot])).toEqual([]);
  expect(await read("workspace", [])).toEqual([]);
  expect(await read("member.workspace", ["codex", slot])).toEqual([]);
  expect(await read("member.workspace", ["codex", "pi", "opencode"])).toEqual(["codex"]);
  expect(await read("member.workspace", ["pi"])).toEqual([]);
  expect(await read("member.workspace", ["codex", "pi", slot])).toEqual([]);
  expect(await read("member.workspace", ["codex", "unknown"])).toEqual([]);
  expect(await read("member.workspace", ["codex", "pi-unknown"])).toEqual([]);
  expect(await read("member.workspace", [slot])).toEqual([]);
  expect(await read("member.workspace", ["codex"])).toEqual(["codex"]);
  expect(await read("other.workspace", [slot])).toEqual([slot]);
  expect(cache.getStableAccountKey("codex")).not.toBe(cache.getStableAccountKey(slot));
  input.enabled = false;
  expect(await read("workspace", ["codex"])).toEqual(["codex"]);
  expect(await read("workspace", ["codex", slot])).toEqual([]);
  expect(await read("workspace", ["codex", "pi"])).toEqual([]);
  input.enabled = true;
  await writeSeat(home, "member");
  expect(await read("member.workspace", ["codex", slot])).toEqual(["codex", slot]);
});

test("Claude retains a verified shared login without forwarding its quota to Pi", async () => {
  const { dir, input, refresh } = await fixture();
  await writeFile(join(dir, ".claude.json"), JSON.stringify({
    oauthAccount: { accountUuid: "member", organizationUuid: "org", hasExtraUsageEnabled: false },
  }));
  input.extras = [];
  const read = async (ids: string[]) => {
    input.base = parseUsageEntriesForTest([{
      id: "claude:member.org", sourceId: "claude", providerInstances: ids.map(id => ({ id })),
      report: { ...report("claude"), balances: [] },
    }])!;
    return (await refresh()).map(r => r.sourceId);
  };
  expect(await read(["claude", "pi"])).toEqual(["claude"]);
  expect(await read(["pi"])).toEqual([]);
  expect(await read(["claude", "opencode"])).toEqual([]);
});

for (const diskFirst of [true, false]) {
  test(`only a clean subscription can adopt a legacy workspace fingerprint (disk first: ${diskFirst})`, async () => {
    for (const risk of ["none", "grant", "protected", "credits", "revoked", "positive", "unknown", "other", "seat"]) {
      const { cache, statePath, home, input, refresh } = await fixture();
      await writeSeat(home, "member");
      const previous = risk === "other" ? "other" : risk === "seat" ? "seat:another" : workspace;
      await writeFile(statePath, JSON.stringify({
        lastKnownAccountKeyByProvider: { [slot]: hashAnonymousAccountId("acct", previous) },
        revokedCreditsBurnProviders: risk === "revoked" ? [slot] : [],
        protectedProviders: risk === "protected" ? [slot] : [],
        creditsProviders: risk === "credits" ? [slot] : [],
        directProbeBalances: risk === "positive" || risk === "unknown" ? {
          [slot]: { creditsState: risk, creditsRemaining: risk === "positive" ? 3 : null, observedAtMs: now },
        } : {},
      }));
      input.allowRecovery = risk !== "grant";
      input.extras = [];
      input.base = parseUsageEntriesForTest([{
        id: "codex:member.workspace", sourceId: "codex", providerInstances: [{ id: slot }],
        report: { ...report("codex"), observedAt: new Date(now - 65_000).toISOString() },
      }])!;
      if (diskFirst) await cache.refreshDefaultHomeApiKeys();
      await refresh(false);
      expect(cache.peekRevokedCreditsBurnProviders().has(slot), risk).toBe(risk !== "none");
      expect(cache.peekLastKnownAccountKey(slot)).not.toBe(hashAnonymousAccountId("acct", previous));
      if (risk === "none") {
        const key = cache.getStableAccountKey(slot);
        expect(key).toBeTruthy();
        await writeSeat(home, "another");
        await cache.refreshDefaultHomeApiKeys();
        expect(cache.getStableAccountKey(slot)).not.toBe(key);
        expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(true);
      }
    }
  });
}

test("Codex app-server balances follow the seat at probe time, including a login change during refresh", async () => {
  const { cache, input, dir, home, refresh } = await fixture();
  const meta = await cache.getProviderMeta();
  const extras = (switchUser: boolean) => probeCodexExtrasForSlots(meta, {
    homeOverride: dir, inspectDefaultHome: false,
    probeSnapshot: async () => {
      if (switchUser) await writeSeat(home, "other");
      return {
        status: "available", authStatus: "authenticated", isApiKey: false, email: null,
        accountId: workspace, resetCredits: null, additionalWindows: [],
        creditsState: "positive", creditsRemaining: 9, observedAt: new Date(now).toISOString(),
      };
    },
  });
  const reading = (user: string) => parseUsageEntriesForTest([{
    id: `codex:${user}.workspace`, sourceId: "codex", providerInstances: [{ id: slot }], report: report("codex"),
  }])!;
  await writeSeat(home, "member");
  input.base = reading("member");
  input.extras = await extras(false);
  expect((await refresh())[0]?.balances[0]?.remaining).toBe(9);
  expect(cache.peekKnownCreditsProviders().has(slot)).toBe(true);
  input.extras = await extras(true);
  input.base = reading("other");
  expect(await refresh()).toEqual([]);
  expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(true);
});

test("one refresh cannot thaw a cooldown even across a store reload", async () => {
  const { dir, input, samples, refresh } = await fixture();
  const path = join(dir, "cooldowns.json");
  let store = new CooldownStore(path);
  try {
    await store.setCooldown({
      provider: slot, windowKind: "weekly", windowId: "weekly", trigger: "threshold",
      reason: "Weekly cutoff", nowMs: now - 60_000, untilMs: now + 600_000, observedUsedPct: 96,
    });
    await refresh();
    expect(samples.map(s => s.sourceKind)).toEqual(["cli"]);
    expect(await store.observeSamplesForThaw(samples, { nowMs: now })).toHaveLength(0);
    store.dispose();
    store = new CooldownStore(path);
    samples.length = 0;
    input.clock += 30_000;
    input.base = [{ ...report("codex"), observedAt: new Date(input.clock).toISOString(), _accountId: account }];
    await refresh();
    expect(await store.observeSamplesForThaw(samples.slice(-1), { nowMs: input.clock })).toHaveLength(1);
  } finally { store.dispose(); }
});

test("cold baseline, spike and rebound need increasing refresh numbers after persistence", () => {
  let existing: QuotaReboundWindowRecord | undefined;
  let time = now;
  const step = (usedPct: number, refreshSeq: number) => {
    time += 1_000;
    const result = stepWindowReboundState({
      existing, provider: slot, accountKey: account, refreshSeq,
      window: { windowId: "weekly", windowKind: "weekly", label: "Weekly", usedPct,
        remainingPct: 100 - usedPct, resetsAtMs: now + 3_600_000, durationSeconds: 604800 },
      observedAtMs: time, probeId: String(time), nowMs: time,
      reboundPolicy: config.recovery.quotaRebound, cutoffPct: 95,
    });
    existing = quotaReboundWindowRecordSchema.parse(result.next);
    return result;
  };
  step(10, 1);
  expect(step(10, 1).next.confirmedBaseline).toBe(false);
  expect(step(10, 2).next.confirmedBaseline).toBe(true);
  step(90, 3);
  expect(step(90, 3).next.highWaterUsedPct).toBe(10);
  expect(step(90, 4).next.highWaterUsedPct).toBe(90);
  step(10, 5);
  expect(step(10, 5).confirmed).toBeNull();
  expect(step(10, 4).confirmed).toBeNull();
  expect(step(10, 5).confirmed).toBeNull();
  expect(step(10, 6).confirmed?.dropPp).toBe(80);
});

test("unreadable configuration and empty CLI results do not revoke or forget a subscription", async () => {
  const { input, cache, forgotten, refresh } = await fixture();
  input.base.push({ ...report("claude"), _accountId: "account-b" });
  await refresh();
  const initial = input.base;
  input.metaError = true;
  input.base = [];
  await refresh();
  expect([...cache.peekRevokedCreditsBurnProviders()]).toEqual([]);
  expect(forgotten).toEqual([]);
  input.metaError = false;
  input.base = initial;
  await refresh();
  expect(cache.getStableAccountKey(slot)).toBe(hashAnonymousAccountId("acct", account));
  expect([...cache.peekRevokedCreditsBurnProviders()]).toEqual([]);
});

test("a timeout on just one default provider is not a logout", async () => {
  const { input, cache, forgotten, refresh } = await fixture();
  input.base.push({ ...report("claude"), _accountId: "account-b" });
  await refresh();
  input.base.pop();
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().has("claude")).toBe(false);
  expect(forgotten).toEqual([]);
});

test("legacy revocation heals on a trusted matching subscription, never on missing settings or stale data", async () => {
  const { input, cache, statePath, refresh } = await fixture();
  await writeFile(statePath, JSON.stringify({
    revokedCreditsBurnProviders: ["claude", slot],
    lastKnownAccountKeyByProvider: {
      claude: hashAnonymousAccountId("acct", "account-b"), [slot]: hashAnonymousAccountId("acct", account),
    },
  }));
  const healthy = { ...report("claude"), balances: [], _accountId: "account-b", _providerInstanceIds: ["claude"] };
  input.base.push(healthy);
  input.allowRecovery = false;
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().size).toBe(2);
  input.allowRecovery = true;
  input.metaError = true;
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().size).toBe(2);
  input.metaError = false;
  healthy.observedAt = new Date(now - 600_000).toISOString();
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().has("claude")).toBe(true);
  healthy.observedAt = new Date(now).toISOString();
  await refresh();
  expect([...cache.peekRevokedCreditsBurnProviders()]).toEqual([]);
  expect(JSON.parse(await readFile(statePath, "utf8")).revokedCreditsBurnProviders).toEqual([]);
});

const claudeAccount = "subscriber.organization";
const claudeKey = hashAnonymousAccountId("acct", claudeAccount);
const locator = "a".repeat(64);
const unavailable = { status: "unavailable", problem: { kind: "expired" } };
const subscription = { ...report("claude"), balances: [] };

async function claudeFixture(state: Record<string, unknown> = {}, sibling = false) {
  const dir = await mkdtemp(join(tmpdir(), "quota-claude-"));
  const statePath = join(dir, "router-state.json");
  await writeFile(statePath, JSON.stringify({
    lastKnownAccountKeyByProvider: { claude: claudeKey }, ...state,
  }));
  const profile = (enabled: boolean | null) => writeFile(join(dir, ".claude.json"), JSON.stringify({
    oauthAccount: { accountUuid: "subscriber", organizationUuid: "organization",
      billingType: "stripe_subscription", hasExtraUsageEnabled: enabled },
  }));
  await profile(false);
  const work = join(dir, "work");
  if (sibling) {
    await mkdir(work, { mode: 0o700 });
    await writeFile(join(work, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "work", organizationUuid: "org",
        billingType: "stripe_subscription", hasExtraUsageEnabled: false },
    }));
  }
  const input = { trusted: true, allowRecovery: true as boolean | undefined, entries: [] as unknown[] };
  const cache = new SmartRouterUsageCache({
    statePath, homeOverride: dir, now: () => now,
    canRecoverSubscription: () => input.allowRecovery,
    probeUsage: async () => parseUsageEntriesForTest(input.entries)!,
    readProviderMetaResult: async () => ({ readError: !input.trusted, meta: sibling ? [{
      id: "claude-work", baseFamily: "claude", label: "Work", extendsProvider: "claude",
      enabled: true, isCustomProfile: true, billingMode: "subscription", hasApiKeyEnv: false,
      baseUrlHost: null, isolatedHomePath: work, accountLabel: null, authStatus: "authenticated",
    }] : [] }),
  });
  cleanup.push(async () => {
    cache.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const refresh = async (id?: string, reading?: unknown) => {
    input.entries = id ? [{ id: "claude:" + id, sourceId: "claude", report: reading }] : [];
    await cache.refreshUsage(null, { forceRefresh: true });
  };
  const open = (strict = true) => enforceStrictNoCreditsBurnAtOpen({
    provider: "claude", purpose: "interactive", env: {}, metadata: {},
    labels: { "smart-router.no-credits-burn": String(strict) },
  }, { paseo: {} as never, usageCache: cache, getConfig: () => config, now: () => now });
  const revoked = async () => JSON.parse(await readFile(statePath, "utf8")).revokedCreditsBurnProviders ?? [];
  return { cache, input, refresh, open, revoked, profile };
}

test("an expired Claude probe identifies a login store, not an account switch", async () => {
  const { cache, refresh, open, revoked } = await claudeFixture();
  await refresh(claudeAccount, subscription);
  await open();
  await refresh(locator, unavailable);
  expect(cache.peekLastKnownAccountKey("claude")).toBe(claudeKey);
  expect(await revoked()).toEqual([]);
  await open(false);
  await expect(open()).rejects.toThrow(/配额/);
  await refresh(claudeAccount, { ...subscription, windows: report("claude", 0, 99).windows });
  await expect(open()).rejects.toThrow(/exhausted/);
  await refresh(claudeAccount, subscription);
  await open();
});

test("a persisted false lock heals without quota only on a verified subscription with extra usage off", async () => {
  const { input, cache, refresh, open, revoked, profile } =
    await claudeFixture({ revokedCreditsBurnProviders: ["claude"] });
  input.allowRecovery = false;
  await refresh();
  expect(await revoked()).toContain("claude");
  input.allowRecovery = true;
  input.trusted = false;
  await refresh();
  expect(await revoked()).toContain("claude");
  input.trusted = true;
  await profile(null);
  await refresh();
  expect(await revoked()).toContain("claude");
  await profile(false);
  await refresh();
  expect(await revoked()).toEqual([]);
  expect(cache.peekRevokedCreditsBurnProviders().has("claude")).toBe(false);
  await expect(open()).rejects.toThrow(/配额/);
  await refresh(claudeAccount, subscription);
  await open();
});

test("failed discovery is scoped to slots without an identified report", async () => {
  const failure = { id: "claude:" + locator, sourceId: "claude", report: unavailable };
  const work = { id: "claude:work.org", sourceId: "claude", report: subscription };
  for (const sibling of [false, true]) {
    const { cache, input, revoked, open } = await claudeFixture({ revokedCreditsBurnProviders: ["claude"] }, sibling);
    input.entries = [failure, sibling ? work : { ...failure, id: "claude:" + "b".repeat(64) }];
    await cache.refreshUsage(null, { forceRefresh: true });
    expect(await revoked()).toEqual([]);
    await expect(open()).rejects.toThrow();
    input.allowRecovery = false;
    await cache.refreshUsage(null, { forceRefresh: true });
    expect(await revoked()).toEqual(["claude"]);
    if (sibling) expect(cache.peekReports().some(r => r.sourceId === "claude-work")).toBe(true);
  }
});

test("a failed lookup cannot hide an unrecognized account or a rejected login", async () => {
  for (const extra of [
    { id: "claude:other.org", report: subscription },
    { id: "claude:" + "c".repeat(64), report: { status: "unavailable", problem: { kind: "rejected" } } },
  ]) {
    const { cache, input, revoked, open } = await claudeFixture({ revokedCreditsBurnProviders: ["claude"] });
    input.entries = [
      { id: "claude:" + locator, sourceId: "claude", report: unavailable }, { ...extra, sourceId: "claude" },
    ];
    await cache.refreshUsage(null, { forceRefresh: true });
    expect(await revoked()).toContain("claude");
    await expect(open()).rejects.toThrow();
  }
});

test("settings loading during failed discovery cannot create a new permanent revocation", async () => {
  const { input, refresh, revoked, open } = await claudeFixture({ revokedCreditsBurnProviders: ["claude"] });
  input.allowRecovery = undefined;
  await refresh(locator, unavailable);
  expect(await revoked()).toContain("claude");
  input.allowRecovery = true;
  await refresh(locator, unavailable);
  expect(await revoked()).toEqual([]);
  await expect(open()).rejects.toThrow(/配额/);
});

test("unknown local billing evidence neither mints nor releases a revocation on outage", async () => {
  for (const initial of [[], ["claude"]]) {
    const { profile, refresh, revoked, open } = await claudeFixture({ revokedCreditsBurnProviders: initial });
    await profile(null);
    await refresh(locator, { status: "error", error: "Rate limited" });
    expect(await revoked()).toEqual(initial);
    await expect(open()).rejects.toThrow();
  }
});

test("Claude identity conflicts, real revocations and balance protection survive failed probes", async () => {
  for (const state of [{ creditsProviders: ["claude"] }, { protectedProviders: ["claude"] }]) {
    const { refresh, revoked, open } = await claudeFixture({ revokedCreditsBurnProviders: ["claude"], ...state });
    await refresh(locator, unavailable);
    await refresh(claudeAccount, subscription);
    expect(await revoked()).toContain("claude");
    await expect(open()).rejects.toThrow();
  }
  const { refresh, input, revoked, open } = await claudeFixture();
  await refresh("different.organization", subscription);
  await refresh();
  expect(await revoked()).toContain("claude");
  await expect(open()).rejects.toThrow();
  input.allowRecovery = false;
  await refresh(claudeAccount, subscription);
  await expect(open()).rejects.toThrow(/credits/);
  expect(await revoked()).toContain("claude");
});

test("Claude extra usage cannot masquerade as an included subscription", async () => {
  for (const risk of [
    { balances: [{ id: "extra_usage_monthly", unit: "usd", remaining: 10 }] },
    { balances: [{ id: "credits", unit: "credits", remaining: null }] },
    { details: [{ id: "extra_usage", value: "Enabled" }] },
  ]) {
    const { refresh, open, revoked } = await claudeFixture({ revokedCreditsBurnProviders: ["claude"] });
    await refresh(claudeAccount, { ...subscription, ...risk });
    await expect(open()).rejects.toThrow();
    await refresh();
    expect(await revoked()).toContain("claude");
  }
});

test("conflicting Claude spend evidence survives stale opt-out until fresh Disabled confirms", async () => {
  const { cache, refresh, open } = await claudeFixture();
  await refresh(claudeAccount, { ...subscription, details: [{ id: "extra_usage", value: "Enabled" }] });
  expect(cache.peekKnownProtectedProviders().has("claude")).toBe(true);
  await expect(open()).rejects.toThrow();
  const disabled = { ...subscription, details: [{ id: "extra_usage", value: "Disabled" }] };
  await refresh(claudeAccount, { ...disabled, observedAt: new Date(now - 600_000).toISOString() });
  expect(cache.peekKnownProtectedProviders().has("claude")).toBe(true);
  await refresh(claudeAccount, disabled);
  await open();
});

test("warm Claude quota cannot hide a change in local billing or an unverified grant", async () => {
  const { refresh, input, revoked, open, profile } = await claudeFixture();
  await refresh(claudeAccount, subscription);
  await open();
  await profile(true);
  await expect(open()).rejects.toThrow();
  await profile(false);
  input.allowRecovery = false;
  await refresh(locator, unavailable);
  await refresh(claudeAccount, subscription);
  expect(await revoked()).toContain("claude");
  await expect(open()).rejects.toThrow();
});

test("explicit rejection and extra-usage history require affirmative recovery evidence", async () => {
  const { refresh, open, profile, cache } = await claudeFixture();
  await refresh(claudeAccount, { status: "unavailable", problem: { kind: "rejected" } });
  expect(cache.peekRevokedCreditsBurnProviders().has("claude")).toBe(true);
  await profile(true);
  await refresh(claudeAccount, subscription);
  await expect(open()).rejects.toThrow();
  await profile(false);
  await refresh(claudeAccount, subscription);
  expect(cache.peekKnownProtectedProviders().has("claude")).toBe(true);
  const confirmed = { ...subscription, details: [{ id: "extra_usage", value: "Disabled" }] };
  await refresh(claudeAccount, confirmed);
  expect(cache.peekRevokedCreditsBurnProviders().has("claude")).toBe(false);
  await open();
});

test("switched and logged-out credit accounts stay revoked through later zero-balance reads", async () => {
  const { input, cache, refresh, home, statePath } = await fixture();
  input.allowRecovery = false;
  input.extras = [extrasResult(slot, account, 500)];
  await refresh();
  await rm(join(home, "auth.json"));
  input.base = [];
  input.extras = [];
  input.loggedOut = true;
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(true);
  input.loggedOut = false;
  input.base = [{ ...report("codex"), _accountId: "account-b" }];
  input.extras = [extrasResult(slot, "account-b", 0)];
  await writeFile(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "account-b" } }));
  await refresh();
  await refresh();
  expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(true);
  expect(JSON.parse(await readFile(statePath, "utf8")).revokedCreditsBurnProviders).toContain(slot);
});

test("direct identity mismatch purges even a warm CLI report from all consumers", async () => {
  const { input, cache, samples, refresh } = await fixture();
  await refresh();
  expect(cache.peekLatestEvidence(slot)).toBeDefined();
  samples.length = 0;
  input.extras = [extrasResult(slot, "account-b", 0)];
  await refresh();
  expect(cache.peekReports().find(r => r.sourceId === slot)).toBeUndefined();
  expect(cache.peekLatestEvidence(slot)).toBeUndefined();
  expect(cache.getStableAccountKey(slot)).toBeNull();
  expect(samples.filter(s => s.provider === slot)).toEqual([]);
  expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(true);
});

test("an unknown direct balance survives stale CLI balances and failed probes until confirmed", async () => {
  const { input, cache, refresh } = await fixture();
  input.extras = [extrasResult(slot, account, null)];
  await refresh();
  expect(cache.peekKnownProtectedProviders().has(slot)).toBe(true);
  input.extras = [extrasResult(slot, null, "absent", "error")];
  for (const credits of [500, 0, undefined]) {
    input.clock += 90_000;
    const cli = report("codex", credits);
    if (credits === undefined) cli.balances = [];
    input.base = [{ ...cli, observedAt: new Date(input.clock).toISOString(), _accountId: account }];
    const current = (await refresh(false)).find(r => r.sourceId === slot)!;
    expect(current.hasUnknownCredits).toBe(true);
    expect(current.balances.some(b => b.remaining != null)).toBe(false);
    expect(cache.peekKnownProtectedProviders().has(slot)).toBe(true);
  }
  input.clock += 90_000;
  input.extras = [extrasResult(slot, account, 0, "available", input.clock)];
  await refresh(false);
  expect(cache.peekKnownProtectedProviders().has(slot)).toBe(false);
});

for (const [cli, direct] of [[500, 0], [0, 500]] as const) {
  test(`authoritative direct ${direct} supersedes CLI ${cli} for both evidence and strict admission`, async () => {
    const { input, cache, refresh } = await fixture();
    input.base = [{ ...report("codex", cli), _accountId: account }];
    input.extras = [extrasResult(slot, account, direct)];
    await refresh();
    const sample = cache.peekLatestEvidence(slot);
    expect(sample).toMatchObject({
      creditsState: direct ? "positive" : "zero", creditsRemaining: direct, hasPaidCredits: direct > 0,
    });
    expect(evaluateStrictSubscriptionAdmission({
      provider: slot, model: "gpt-5.4", sample, nowMs: now, policy: config.policy,
    }).admitted).toBe(direct === 0);
  });
}

test("a config read failure cannot transfer an isolated account to the default slot", async () => {
  const { input, cache, refresh, forgotten } = await fixture();
  input.base.push({ ...report("codex"), _accountId: "account-b" });
  await refresh();
  input.base.pop();
  input.metaError = true;
  await refresh();
  expect(cache.getStableAccountKey("codex")).toBeNull();
  expect(cache.peekReports().some(r => r.sourceId === "codex")).toBe(false);
  expect(cache.peekLatestEvidence("codex")).toBeUndefined();
  expect(forgotten).toEqual([]);
});

test("an empty refresh withdraws a warm account balance without fabricating a logout", async () => {
  const { input, cache, refresh, forgotten } = await fixture();
  input.extras = [extrasResult(slot, account, 500)];
  await refresh();
  expect(cache.peekKnownCreditsProviders().has(slot)).toBe(true);
  input.extras = [];
  input.base = [];
  await refresh();
  expect(cache.peekReports().some(r => r.sourceId === slot)).toBe(false);
  expect(cache.peekKnownCreditsProviders().has(slot)).toBe(true);
  expect(cache.peekRevokedCreditsBurnProviders().has(slot)).toBe(false);
  expect(forgotten).toEqual([]);
});

for (const sdk of [false, true]) {
  test(`a previously identified default slot rejects an anonymous ${sdk ? "SDK" : "CLI"} balance`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "quota-default-"));
    const home = join(dir, ".codex");
    await mkdir(home, { mode: 0o700 });
    const auth = join(home, "auth.json");
    let accountId: string | undefined = account;
    await writeFile(auth, JSON.stringify({ tokens: { account_id: accountId } }));
    const cache = new SmartRouterUsageCache({
      statePath: join(dir, "router-state.json"), homeOverride: dir, now: () => now,
      probeUsage: async () => [{
        ...report("codex", 500, 99),
        _accountId: accountId,
        ...(accountId ? { _providerInstanceIds: ["codex"] } : {}),
        _fromSdkFallback: !accountId && sdk,
      }],
      readProviderMeta: async () => [],
      readDisabledProviders: async () => new Set(),
    });
    const refresh = () => cache.refreshUsage(null, { forceRefresh: true });
    try {
      expect(await refresh()).toHaveLength(1);
      accountId = undefined;
      await rm(auth);
      expect(await refresh()).toHaveLength(0);
      expect(cache.peekLatestEvidence("codex")).toBeUndefined();
      expect(cache.peekLastKnownAccountKey("codex")).toBe(hashAnonymousAccountId("acct", account));
      expect(cache.peekRevokedCreditsBurnProviders().has("codex")).toBe(false);
      accountId = "different-account";
      await writeFile(auth, JSON.stringify({ tokens: { account_id: accountId } }));
      await refresh();
      expect(cache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
    } finally {
      cache.dispose();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}

test("cold-start refreshDefaultHomeApiKeys loads persisted account history and revokes offline switches", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quota-cold-switch-"));
  try {
    const statePath = join(dir, "router-state.json");
    const codexDir = join(dir, ".codex");
    await mkdir(codexDir, { recursive: true, mode: 0o700 });
    await writeFile(
      statePath,
      JSON.stringify({
        creditsProviders: ["codex"],
        lastKnownAccountKeyByProvider: {
          codex: hashAnonymousAccountId("acct", "acct-before-restart"),
        },
      }),
    );
    await writeFile(
      join(codexDir, "auth.json"),
      JSON.stringify({ tokens: { account_id: "acct-after-restart" } }),
    );
    const cache = new SmartRouterUsageCache({
      statePath,
      homeOverride: dir,
      now: () => now,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    });
    const revokedEvents: string[] = [];
    cache.subscribeCreditsAuthRevoked((id) => revokedEvents.push(id));
    try {
      await cache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
      expect(cache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
      expect(revokedEvents).toEqual(["codex"]);
      const persisted = JSON.parse(await readFile(statePath, "utf8"));
      expect(persisted.revokedCreditsBurnProviders).toContain("codex");

      // Missing disk auth.json after confirmed identity must stay revoked even if CLI reports _accountId.
      await rm(join(codexDir, "auth.json"), { force: true });
      await cache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
      await cache.refreshUsage(null, { forceRefresh: true });
      expect(cache.getStableAccountKey("codex")).toBeNull();
      expect(cache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
    } finally {
      cache.dispose();
    }

    // Unreadable router-state.json fails closed and retries once readable instead of setting stateLoaded=true.
    const unreadableStateDir = join(dir, "unreadable-state");
    await mkdir(unreadableStateDir, { recursive: true });
    const failingCache = new SmartRouterUsageCache({
      statePath: unreadableStateDir,
      homeOverride: dir,
      now: () => now,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    });
    try {
      const check = await failingCache.refreshDefaultHomeApiKeys({ creditsProviders: ["codex"] });
      expect(check.verified).toBe(false);
      expect(failingCache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
      expect(failingCache.getStableAccountKey("codex")).toBeNull();
    } finally {
      failingCache.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("concurrent clearCreditsAuthorizationRevocation cannot erase a newer revocation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "quota-clear-race-"));
  try {
    const statePath = join(dir, "router-state.json");
    await writeFile(
      statePath,
      JSON.stringify({
        revokedCreditsBurnProviders: ["codex"],
      }),
    );
    const cache = new SmartRouterUsageCache({
      statePath,
      homeOverride: dir,
      now: () => now,
      readDisabledProviders: async () => new Set(),
      readProviderMetaResult: async () => ({ readError: false, meta: [] }),
    });
    try {
      const clearPromise = cache.clearCreditsAuthorizationRevocation("codex");
      const revokePromise = cache.revokeCreditsAuthorization("codex");
      await Promise.all([clearPromise, revokePromise]);
      expect(cache.peekRevokedCreditsBurnProviders().has("codex")).toBe(true);
      const persisted = JSON.parse(await readFile(statePath, "utf8"));
      expect(persisted.revokedCreditsBurnProviders).toContain("codex");
    } finally {
      cache.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
