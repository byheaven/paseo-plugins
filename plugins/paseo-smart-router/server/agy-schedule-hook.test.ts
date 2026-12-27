import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import {
  AGY_SUBAGENT_WAIT_GUARD_MARKER,
  AGY_SUBAGENT_WAIT_GUARD_PROMPT,
} from "../shared/agy-subagent-wait-guard";
import {
  AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY,
  readAgySubagentWaitGuardStamp,
} from "../shared/route-metadata";
import { DEFAULT_SMART_ROUTER_CONFIG, parseSmartRouterConfig } from "../shared/settings";
import {
  AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
  AGY_RUN_TIMEOUT_SENTINEL_DIRNAME,
  AGY_SCHEDULE_HOOK_KEY,
  AGY_SCHEDULE_SENTINEL_DIRNAME,
  AgyScheduleHookManager,
  discoverAntigravityGeminiDirs,
} from "./agy-schedule-hook";

type Paseo = PluginHandlerContext["paseo"];

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function runPreToolHookCommand(
  command: string,
  stdinPayload: Record<string, unknown>,
  envOverrides: Record<string, string | undefined>,
): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v !== undefined) env[k] = v;
  }
  const res = spawnSync("/bin/sh", ["-c", command], {
    input: JSON.stringify(stdinPayload),
    env,
    encoding: "utf8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function extractInstalledCommand(hooksJson: Record<string, unknown>): {
  matcher: string;
  command: string;
} {
  const entry = hooksJson[AGY_SCHEDULE_HOOK_KEY] as {
    PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>;
  };
  const group = entry?.PreToolUse?.[0];
  const hook = group?.hooks?.[0];
  if (!group?.matcher || !hook?.command) {
    throw new Error(`Missing ${AGY_SCHEDULE_HOOK_KEY} PreToolUse hook in hooks.json`);
  }
  return { matcher: group.matcher, command: hook.command };
}

describe("AgyScheduleHookManager — root PreToolUse schedule ban (Option 1A)", () => {
  test("Escape 1 & 2: blocks schedule (TimerCondition=never, any, omitted, CronExpression/IsDaemon) even on pre-existing standing sessions with NO creation stamp", async () => {
    const home = await makeTempDir("agy-hook-home-");
    const paseoHome = join(home, ".paseo");
    const geminiConfigDir = join(home, ".gemini", "config");
    await mkdir(geminiConfigDir, { recursive: true });
    await mkdir(paseoHome, { recursive: true });
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: {} } }));

    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });

    await manager.sync({ enabled: true });

    const hooksRaw = await readFile(join(geminiConfigDir, "hooks.json"), "utf8");
    const hooksJson = JSON.parse(hooksRaw) as Record<string, unknown>;
    const { matcher, command } = extractInstalledCommand(hooksJson);

    // Anchored matcher matches ONLY built-in `schedule`, never run_command or Paseo MCP tools.
    const matcherRe = new RegExp(matcher);
    expect(matcherRe.test("schedule")).toBe(true);
    expect(matcherRe.test("run_command")).toBe(false);
    expect(matcherRe.test("paseo.send_agent_prompt")).toBe(false);
    expect(matcherRe.test("paseo.create_heartbeat")).toBe(false);
    expect(matcherRe.test("paseo.subscribe_change_request")).toBe(false);
    expect(matcherRe.test("paseo.schedule_list")).toBe(false);
    expect(matcherRe.test("read_file")).toBe(false);

    // Simulate pre-existing standing Bot session (no metadata stamp, only Paseo's native PASEO_AGENT_ID + PASEO_HOME)
    const schedulePayloads = [
      { DurationSeconds: 4320, Prompt: "quota reset", TimerCondition: "never" },
      { DurationSeconds: 180, Prompt: "wait child", TimerCondition: "any" },
      { DurationSeconds: 60, Prompt: "wait omitted condition" },
      { CronExpression: "*/5 * * * *", Prompt: "poll", IsDaemon: true },
      { CronExpression: "0 10 * * *", Prompt: "single cron workaround", MaxIterations: 1 },
    ];

    for (const args of schedulePayloads) {
      const res = runPreToolHookCommand(
        command,
        {
          hookEventName: "PreToolUse",
          toolCall: { id: "call-1", name: "schedule", args },
        },
        {
          HOME: home,
          PASEO_HOME: paseoHome,
          PASEO_AGENT_ID: "11111111-2222-4333-8444-555555555555",
        },
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim()) as { decision?: string; reason?: string };
      expect(parsed.decision).toBe("deny");
      expect(parsed.reason).toContain("schedule");
      expect(parsed.reason).toContain("create_heartbeat");
      expect(parsed.reason).toContain("subscribe_change_request");
    }

    manager.dispose();
  });

  test("Non-Paseo agy sessions (PASEO_AGENT_ID unset) receive empty stdout no-op (never decision=allow)", async () => {
    const home = await makeTempDir("agy-hook-nonpaseo-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    await manager.sync({ enabled: true });

    const hooksJson = JSON.parse(
      await readFile(join(home, ".gemini", "config", "hooks.json"), "utf8"),
    ) as Record<string, unknown>;
    const { command } = extractInstalledCommand(hooksJson);

    const res = runPreToolHookCommand(
      command,
      {
        hookEventName: "PreToolUse",
        toolCall: { id: "call-2", name: "schedule", args: { DurationSeconds: 60, Prompt: "ok" } },
      },
      {
        HOME: home,
        PASEO_HOME: paseoHome,
        PASEO_AGENT_ID: undefined,
      },
    );
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");

    manager.dispose();
  });

  test("Multi-daemon isolation: toggling OFF or disposing QA daemon never breaks production daemon sharing ~/.gemini/config/hooks.json", async () => {
    const home = await makeTempDir("agy-hook-multidaemon-");
    const prodPaseoHome = join(home, ".paseo");
    const qaPaseoHome = join(home, "qa paseo home with spaces");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(prodPaseoHome, { recursive: true });
    await mkdir(qaPaseoHome, { recursive: true });

    const prod = new AgyScheduleHookManager({
      paseoHome: prodPaseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    const qa = new AgyScheduleHookManager({
      paseoHome: qaPaseoHome,
      homeOverride: home,
      platform: "darwin",
    });

    await prod.sync({ enabled: true });
    await qa.sync({ enabled: true });

    const hooksPath = join(home, ".gemini", "config", "hooks.json");
    const { command } = extractInstalledCommand(
      JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, unknown>,
    );

    // Both daemons deny (including QA path containing spaces!)
    const qaWhileOn = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: qaPaseoHome, PASEO_AGENT_ID: "qa-agent-1" },
    );
    expect(JSON.parse(qaWhileOn.stdout.trim()).decision).toBe("deny");

    // QA toggles OFF and disposes -> QA becomes no-op, hooks.json stays intact, PROD still denies!
    await qa.sync({ enabled: false });
    qa.dispose();

    const qaAfterOff = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: qaPaseoHome, PASEO_AGENT_ID: "qa-agent-1" },
    );
    expect(qaAfterOff.status).toBe(0);
    expect(qaAfterOff.stdout).toBe("");

    const prodStillOn = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: prodPaseoHome, PASEO_AGENT_ID: "prod-agent-1" },
    );
    expect(JSON.parse(prodStillOn.stdout.trim()).decision).toBe("deny");

    // Legacy older Paseo without PASEO_HOME set falls back to ${HOME}/.paseo
    const legacyProdFallback = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: undefined, PASEO_AGENT_ID: "legacy-agent-1" },
    );
    expect(JSON.parse(legacyProdFallback.stdout.trim()).decision).toBe("deny");

    prod.dispose();
  });

  test("Reload race safety (F2): per-instance markers prevent old instance sync(false) or dispose() from removing a newer instance's marker, and dead-PID orphans are pruned", async () => {
    const home = await makeTempDir("agy-hook-reload-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const oldInstance = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    const newInstance = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });

    await oldInstance.sync({ enabled: true });
    await newInstance.sync({ enabled: true });

    // Plant a dead-PID orphan marker (PID 999999 does not exist)
    const orphanMarker = join(newInstance.getSentinelDir(), "pid-999999-deadbeef.enabled");
    await writeFile(orphanMarker, "orphan\n");

    const hooksJson = JSON.parse(
      await readFile(join(home, ".gemini", "config", "hooks.json"), "utf8"),
    ) as Record<string, unknown>;
    const { command } = extractInstalledCommand(hooksJson);

    // Old instance toggles OFF AND disposes while new instance is active -> new instance's marker MUST survive!
    await oldInstance.sync({ enabled: false });
    oldInstance.dispose();

    expect((await readFile(newInstance.getMarkerPath(), "utf8")).trim().length).toBeGreaterThan(0);
    // Orphan from dead PID was cleaned up too
    await expect(readFile(orphanMarker, "utf8")).rejects.toThrow();

    // Hook MUST still deny while newInstance is alive
    const stillDenied = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-reload-1" },
    );
    expect(JSON.parse(stillDenied.stdout.trim()).decision).toBe("deny");

    // Once newInstance disposes, its marker is removed and hook becomes empty-stdout no-op
    newInstance.dispose();
    await expect(readFile(newInstance.getMarkerPath(), "utf8")).rejects.toThrow();
    const afterAllDisposed = runPreToolHookCommand(
      command,
      { hookEventName: "PreToolUse", toolCall: { name: "schedule", args: { DurationSeconds: 60 } } },
      { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent-reload-1" },
    );
    expect(afterAllDisposed.status).toBe(0);
    expect(afterAllDisposed.stdout).toBe("");
  });

  test("Disable cleanup failure (F3) reports error and retries on ensureSynced once directory is writable", async () => {
    const home = await makeTempDir("agy-hook-disable-retry-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    await manager.sync({ enabled: true });
    const sentinelDir = manager.getSentinelDir();
    const markerPath = manager.getMarkerPath();

    // Make sentinelDir read-only so unlinking marker fails with EACCES
    await chmod(sentinelDir, 0o500);
    try {
      const failOff = await manager.sync({ enabled: false });
      expect(failOff.errors.length).toBeGreaterThan(0);
      expect(manager.getStatus().errors.length).toBeGreaterThan(0);
      // Marker still exists because unlink failed
      expect((await readFile(markerPath, "utf8")).trim().length).toBeGreaterThan(0);

      // Restore write permission -> ensureSynced MUST retry pending disable cleanup and clear errors
      await chmod(sentinelDir, 0o700);
      await manager.ensureSynced();
      expect(manager.getStatus().errors).toEqual([]);
      await expect(readFile(markerPath, "utf8")).rejects.toThrow();
    } finally {
      await chmod(sentinelDir, 0o700).catch(() => {});
      manager.dispose();
    }
  });

  test("Preserves unrelated hooks (e.g. orca-status), preserves file mode, deduplicates symlinked isolated slot config, and syncs separate isolated slots", async () => {
    const home = await makeTempDir("agy-hook-slots-");
    const paseoHome = join(home, ".paseo");
    const defaultGeminiConfig = join(home, ".gemini", "config");
    const sharedSlotGemini = join(home, ".ai-accounts", "antigravity", "shared-slot", ".gemini");
    const independentSlotGemini = join(home, ".ai-accounts", "antigravity", "solo-slot", ".gemini");
    await mkdir(defaultGeminiConfig, { recursive: true });
    await mkdir(sharedSlotGemini, { recursive: true });
    await mkdir(join(independentSlotGemini, "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    // Simulate prepareIsolatedAntigravityHome symlinking slot/.gemini/config -> ~/.gemini/config
    await symlink(defaultGeminiConfig, join(sharedSlotGemini, "config"));

    const defaultHooksPath = join(defaultGeminiConfig, "hooks.json");
    const existingHooks = {
      "orca-status": {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "cat >/dev/null" }] }],
      },
    };
    await writeFile(defaultHooksPath, JSON.stringify(existingHooks, null, 2));
    await chmod(defaultHooksPath, 0o644);

    await writeFile(
      join(paseoHome, "config.json"),
      JSON.stringify({
        agents: {
          providers: {
            "better-paseo-antigravity-shared": {
              extends: "better-paseo-antigravity",
              command: ["agy", "acp", "--gemini-dir", sharedSlotGemini],
            },
            "better-paseo-antigravity-solo": {
              extends: "better-paseo-antigravity",
              command: `agy acp --gemini_dir=${independentSlotGemini}`,
            },
          },
        },
      }),
    );

    const discovered = await discoverAntigravityGeminiDirs({
      paseoHome,
      homeOverride: home,
    });
    expect(discovered).toContain(join(home, ".gemini"));
    expect(discovered).toContain(sharedSlotGemini);
    expect(discovered).toContain(independentSlotGemini);

    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    const result = await manager.sync({ enabled: true });
    expect(result.errors).toEqual([]);
    // Shared slot deduplicated with default ~/.gemini/config/hooks.json -> only 2 real targets!
    expect(result.syncedPaths.length).toBe(2);

    const updatedDefault = JSON.parse(await readFile(defaultHooksPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(updatedDefault["orca-status"]).toEqual(existingHooks["orca-status"]);
    expect(updatedDefault[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();
    expect((await stat(defaultHooksPath)).mode & 0o777).toBe(0o644);

    const updatedSolo = JSON.parse(
      await readFile(join(independentSlotGemini, "config", "hooks.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(updatedSolo[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();

    // Self-healing: if hooks.json is overwritten externally, ensureSynced restores our key
    await writeFile(defaultHooksPath, JSON.stringify({ "user-new-hook": { Stop: [] } }, null, 2));
    await manager.ensureSynced({ forceIncludeDefault: true });
    const healed = JSON.parse(await readFile(defaultHooksPath, "utf8")) as Record<string, unknown>;
    expect(healed["user-new-hook"]).toEqual({ Stop: [] });
    expect(healed[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();

    manager.dispose();
  });

  test("Fails closed on malformed JSON, symlinked hooks.json, and symlinked config escaping homedir", async () => {
    const home = await makeTempDir("agy-hook-safety-");
    const outsideDir = await makeTempDir("agy-hook-outside-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    // 1. Malformed JSON must NOT be overwritten
    const hooksPath = join(home, ".gemini", "config", "hooks.json");
    const brokenText = "{ broken json";
    await writeFile(hooksPath, brokenText);

    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    const res1 = await manager.sync({ enabled: true });
    expect(res1.errors.length).toBeGreaterThan(0);
    expect(await readFile(hooksPath, "utf8")).toBe(brokenText);

    // 2. Symlinked hooks.json file must be rejected
    await rm(hooksPath);
    const outsideTarget = join(outsideDir, "outside-hooks.json");
    await writeFile(outsideTarget, "{}");
    await symlink(outsideTarget, hooksPath);
    const res2 = await manager.sync({ enabled: true });
    expect(res2.errors.length).toBeGreaterThan(0);
    expect(await readFile(outsideTarget, "utf8")).toBe("{}");

    // 3. Symlinked config directory escaping homedir must be rejected
    await rm(join(home, ".gemini", "config"), { recursive: true, force: true });
    await symlink(outsideDir, join(home, ".gemini", "config"));
    const res3 = await manager.sync({ enabled: true });
    expect(res3.errors.length).toBeGreaterThan(0);
    expect(await readFile(outsideTarget, "utf8")).toBe("{}");

    manager.dispose();
  });

  test("Skips writing hooks.json on win32 and when host has neither ~/.gemini nor Antigravity providers", async () => {
    const home = await makeTempDir("agy-hook-empty-");
    const paseoHome = join(home, ".paseo");
    await mkdir(paseoHome, { recursive: true });

    // No ~/.gemini and no AGY providers -> should not create ~/.gemini out of thin air
    const manager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "darwin",
    });
    const resEmpty = await manager.sync({ enabled: true });
    expect(resEmpty.syncedPaths).toEqual([]);
    await expect(stat(join(home, ".gemini"))).rejects.toThrow();

    // Windows skips hook file mutation cleanly
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    const winManager = new AgyScheduleHookManager({
      paseoHome,
      homeOverride: home,
      platform: "win32",
    });
    const resWin = await winManager.sync({ enabled: true });
    expect(resWin.syncedPaths).toEqual([]);
    expect(resWin.errors).toEqual([]);
    await expect(stat(join(home, ".gemini", "config", "hooks.json"))).rejects.toThrow();

    manager.dispose();
    winManager.dispose();
  });

  test("createSmartRouterServer wires root hook sync, never registers agent.permission.before, and preserves Layer-1 creation stamp without marking legacy sessions stale", async () => {
    const home = await makeTempDir("agy-server-wire-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    let settingsListener: ((state: any) => void) | null = null;
    let initialResolve!: (state: any) => void;
    const initialPromise = new Promise<any>((resolve) => {
      initialResolve = resolve;
    });

    const readers = new Map<string, (input: unknown) => Promise<unknown>>();
    const mockServer = {
      registerSettings: () => ({
        read: () => initialPromise,
        subscribe: (fn: (state: any) => void) => {
          settingsListener = fn;
          return () => {};
        },
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: ({ name }: { name: string }, read: (input: unknown) => Promise<unknown>) => {
        readers.set(name, read);
        return () => readers.delete(name);
      },
      addHook(name: string, fn: (...args: any[]) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      usageCacheDeps: {
        statePath: join(paseoHome, "router-state.json"),
        homeOverride: home,
        readProviderMeta: async () => [],
        probeUsage: async () => [{
          sourceId: "codex", status: "available", planLabel: "Plus", balances: [],
          windows: [{ id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: null }],
        }],
      },
      agyScheduleHookDeps: {
        paseoHome,
        homeOverride: home,
        platform: "darwin",
      },
    });

    // A cold health read cannot trigger provider discovery or require a client.
    expect(await readers.get("smart-router.antigravity-usage")?.({})).toEqual({ report: null });
    const mockPaseo = {
      providers: {
        refresh: async () => {},
        snapshot: async () => ({ providers: [], entries: [] }),
        list: async () => [],
      },
      usage: { list: async () => [] },
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({ refresh: async () => null }),
      },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;

    expect(DEFAULT_SMART_ROUTER_CONFIG.policy.antigravitySubagentWaitGuard).toBe(true);
    initialResolve({ status: "ready", values: parseSmartRouterConfig({}) });

    // Root PreToolUse hook + per-instance marker MUST be installed automatically on startup
    const hooksPath = join(home, ".gemini", "config", "hooks.json");
    const sentinelDir = join(
      paseoHome,
      "plugin-data",
      "paseo-smart-router",
      AGY_SCHEDULE_SENTINEL_DIRNAME,
    );
    const { readdir } = await import("node:fs/promises");
    // Settings and turn hooks schedule file updates in the background.
    const eventually = async (check: () => Promise<void>) => {
      const deadline = performance.now() + 1_000;
      for (;;) {
        try {
          return await check();
        } catch (error) {
          if (performance.now() >= deadline) throw error;
          await Bun.sleep(10);
        }
      }
    };
    const expectHook = async () => {
      const doc = JSON.parse(await readFile(hooksPath, "utf8")) as Record<string, unknown>;
      expect(doc[AGY_SCHEDULE_HOOK_KEY]).toBeDefined();
    };
    const expectMarkers = async (count: number) => {
      expect((await readdir(sentinelDir)).filter((f) => f.endsWith(".enabled"))).toHaveLength(count);
    };
    await eventually(expectHook);
    await expectMarkers(1);
    expect(hooks.get("agent.permission.before")?.length ?? 0).toBe(0);

    // Layer 1: new AGY session stamped; pre-existing legacy session gets NO appendSystemPrompt
    const createBefore = hooks.get("agent.create.before")?.[0]!;
    const createdAgy = (await createBefore(
      {
        request: {
          config: { provider: "better-paseo-antigravity", cwd: "/tmp/ws", model: "gemini-4-neon" },
          metadata: {},
        },
      },
      { paseo: mockPaseo },
    )) as { metadata?: Record<string, unknown> } | undefined;
    expect(readAgySubagentWaitGuardStamp(createdAgy?.metadata)).toEqual({ version: 1 });

    const openBefore = hooks.get("agent.open.before")?.[0]!;
    const strictRequest = {
      agentId: "worker", purpose: "interactive", reason: "resume", provider: "codex",
      labels: { "smart-router.no-credits-burn": "true" }, metadata: {}, tools: [],
      env: { OPENAI_API_KEY: "synthetic", CODEX_HOME: home },
    };
    const open = (fields: object) =>
      openBefore({ request: { ...strictRequest, ...fields } }, { paseo: mockPaseo });
    await expect(open({ background: true, purpose: "history" })).resolves.toBeUndefined();
    for (const fields of [{ background: true }, { internal: true },
      { labels: { ...strictRequest.labels, "paseo-bots.helper": "true" } }]) {
      await expect(open(fields)).rejects.toThrow(/API/);
      const allowed = await open({ ...fields, env: { CODEX_HOME: home, KEEP: "yes" } });
      expect(allowed).toMatchObject({ env: { KEEP: "yes" }, tools: [] });
      expect(allowed.env).not.toHaveProperty("CODEX_HOME");
    }
    const existingToolStubs = [
      { name: "switch_agent_provider" },
      { name: "get_cluster_routing_status" },
    ];
    const openedLegacy = (await openBefore(
      {
        request: {
          agentId: "legacy-bot-1",
          provider: "better-paseo-antigravity",
          purpose: "interactive",
          reason: "resume",
          background: false,
          metadata: {},
          capabilities: { appendSystemPrompt: true },
          tools: existingToolStubs,
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;
    expect(openedLegacy).toBeUndefined();

    // F4: Even if hooks.json is wiped externally right before open.before, open.before AWAITS sync
    // synchronously before returning (no fire-and-forget race window!).
    await writeFile(hooksPath, "{}\n");
    const openedStamped = (await openBefore(
      {
        request: {
          agentId: "new-agy-1",
          provider: "better-paseo-antigravity",
          purpose: "interactive",
          reason: "create",
          background: false,
          metadata: { [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: { version: 1 } },
          capabilities: { appendSystemPrompt: true },
          tools: existingToolStubs,
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;
    expect(openedStamped?.appendSystemPrompt).toEqual([AGY_SUBAGENT_WAIT_GUARD_PROMPT]);
    expect(openedStamped?.appendSystemPrompt?.[0]).toContain(AGY_SUBAGENT_WAIT_GUARD_MARKER);
    expect(openedStamped?.appendSystemPrompt?.[0]).toContain("create_heartbeat");
    expect(openedStamped?.appendSystemPrompt?.[0]).toContain("subscribe_change_request");
    await expectHook();

    const dispatchLabels = { "paseo.schedule-id": "demo", "paseo.schedule-run": "run-a" };
    const scheduleOpen = async (
      metadata: Record<string, unknown> | undefined,
      labels: Record<string, string> = dispatchLabels,
      reason = "create",
    ) => (await openBefore(
      {
        request: {
          agentId: "run-a", provider: "better-paseo-antigravity", purpose: "interactive",
          reason, labels, metadata, background: false, env: { PRESERVED: "yes" },
          capabilities: { appendSystemPrompt: true }, tools: existingToolStubs, appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { env?: Record<string, string>; appendSystemPrompt?: string[] };

    const hookOutput = async (env: Record<string, string> | undefined, name: string,
      args: Record<string, string> | null, agent = "run-a") => {
      const installed = JSON.parse(await readFile(hooksPath, "utf8"))[AGY_SCHEDULE_HOOK_KEY];
      const decisions = [];
      for (const group of installed.PreToolUse) {
        if (!new RegExp(group.matcher).test(name)) continue;
        for (const { command } of group.hooks) {
          const result = runPreToolHookCommand(command, { toolCall: { name, args } },
            { ...env, PASEO_HOME: paseoHome, PASEO_AGENT_ID: agent });
          expect(result.stderr).toBe("");
          expect(result.status).toBe(0);
          if (result.stdout) decisions.push(JSON.parse(result.stdout).decision);
        }
      }
      return decisions;
    };

    const worktree = { CommandLine: 'mkdir -p out && git -C "a repo" worktree add --detach out HEAD' };
    const prior = await scheduleOpen(createdAgy?.metadata);
    expect(await hookOutput(prior.env, "run_command", worktree)).toEqual([]);
    settingsListener?.({
      status: "ready",
      values: parseSmartRouterConfig({ policy: { antigravityScheduledDispatchOnly: true } }),
    });
    const opted = await createBefore(
      { request: { config: { provider: "better-paseo-antigravity", cwd: home }, metadata: {} } },
      { paseo: mockPaseo },
    ) as { metadata: Record<string, unknown> };
    expect((await scheduleOpen(createdAgy?.metadata, dispatchLabels, "refresh")).env).toEqual(prior.env);
    const scoped = await scheduleOpen(opted.metadata);
    expect(await hookOutput(scoped.env, "run_command", worktree)).toEqual(["deny"]);
    expect(scoped.appendSystemPrompt?.join(" ")).toContain("Scheduled dispatcher");
    expect(scoped.appendSystemPrompt?.join(" ")).not.toContain("subscribe_change_request");
    expect(scoped.env?.PRESERVED).toBe("yes");
    expect(await hookOutput({ ...scoped.env, PASEO_AGY_GUARD_ACTIVE: "1" }, "run_command", worktree))
      .toContain("deny");
    const quoted = { '"paseo.schedule-id"': '"demo"', '"paseo.schedule-run"': "run-a" };
    expect((await scheduleOpen(opted.metadata, quoted, "resume")).env).toEqual(scoped.env);
    for (const labels of [{}, { "paseo.schedule-id": "demo" }, { "paseo.schedule-run": "run-a" }]) {
      const plain = await scheduleOpen(opted.metadata, labels);
      expect(await hookOutput(plain.env, "run_command", worktree)).toEqual([]);
    }
    expect(await hookOutput(scoped.env, "run_command", worktree, "another-agent")).toEqual([]);
    const repo = join(home, "repo");
    await mkdir(repo);
    await writeFile(join(repo, ".git"), "gitdir: elsewhere");
    await symlink(repo, join(home, "alias"));
    for (const name of ["write_file", "edit_file"]) {
      expect(await hookOutput(scoped.env, name, { Path: join(home, "alias", "lib", "src.ts") })).toEqual(["deny"]);
      expect(await hookOutput(scoped.env, name, { Path: join(home, "report.md") })).toEqual([]);
    }
    expect(await hookOutput(scoped.env, "run_command", { CommandLine: "git status" })).toEqual([]);
    expect(await hookOutput(scoped.env, "call_mcp_tool",
      { ServerName: "paseo", ToolName: "subscribe_change_request" })).toEqual(["deny"]);
    expect(await hookOutput(scoped.env, "edit_file", null)).toEqual([]);
    expect(await hookOutput(scoped.env, "mcp_paseo_subscribe_change_request", {})).toEqual(["deny"]);
    for (const ToolName of ["create_agent", "send_agent_prompt", "unsubscribe_change_request"]) {
      expect(await hookOutput(scoped.env, "call_mcp_tool", { ServerName: "paseo", ToolName })).toEqual([]);
    }
    expect(await hookOutput(scoped.env, "call_mcp_tool",
      { ServerName: "other", ToolName: "subscribe_change_request" })).toEqual([]);

    // Toggling policy OFF removes marker immediately
    settingsListener?.({
      status: "ready",
      values: parseSmartRouterConfig({ policy: { antigravitySubagentWaitGuard: false } }),
    });
    await eventually(() => expectMarkers(0));
    expect(await hookOutput(scoped.env, "run_command", worktree)).toEqual([]);

    // Observe the enable write before testing a second, independent wipe on the turn.
    await writeFile(hooksPath, "{}\n");
    settingsListener?.({
      status: "ready",
      values: parseSmartRouterConfig({ policy: { antigravitySubagentWaitGuard: true } }),
    });
    await eventually(expectHook);
    await expectMarkers(1);
    await writeFile(hooksPath, "{}\n");
    const turnBefore = hooks.get("agent.turn.before")?.[0]!;
    await turnBefore(
      {
        agent: {
          id: "legacy-bot-1",
          workspaceId: null,
          parentAgentId: null,
          provider: "better-paseo-antigravity",
          cwd: "/tmp/ws",
          title: "Bot",
          background: false,
          metadata: {},
        },
        turnId: "turn-1",
      },
      { paseo: mockPaseo },
    );
    await eventually(expectHook);

    cleanup();
  });

  test("custom-named extended Antigravity provider stays deterministic on cold open.before refresh", async () => {
    const home = await makeTempDir("agy-custom-alias-");
    const paseoHome = join(home, ".paseo");
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    await mkdir(paseoHome, { recursive: true });

    const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
    const mockServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: DEFAULT_SMART_ROUTER_CONFIG }),
        subscribe: () => () => {},
      }),
      registerProvider: () => () => {},
      registerUsageSource: () => () => {},
      handle: () => () => {},
      addHook(name: string, fn: (...args: any[]) => unknown) {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
      notifications: { send: async () => ({ status: "sent" }) },
    } as unknown as PluginServerContext;

    const cleanup = createSmartRouterServer(mockServer, {
      agyScheduleHookDeps: {
        paseoHome,
        homeOverride: home,
        platform: "darwin",
      },
      usageCacheDeps: {
        readProviderMeta: async () => [
          {
            id: "work-gemini-slot",
            label: "Work Gemini Slot",
            extendsProvider: "better-paseo-antigravity",
            baseFamily: "better-paseo-antigravity",
            enabled: true,
            isCustomProfile: true,
            billingMode: "subscription",
            hasApiKeyEnv: false,
            baseUrlHost: null,
            isolatedHomePath: null,
            authStatus: "authenticated",
            accountLabel: null,
          },
        ],
      },
    });

    const mockPaseo = {
      providers: {
        refresh: async () => {},
        snapshot: async () => ({ providers: [], entries: [] }),
        list: async () => [],
      },
      usage: { list: async () => [] },
      agents: { list: async () => ({ entries: [] }), ref: () => ({ refresh: async () => null }) },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as Paseo;

    const openBefore = hooks.get("agent.open.before")?.[0]!;
    const openedCustomAlias = (await openBefore(
      {
        request: {
          agentId: "custom-agy-1",
          provider: "work-gemini-slot",
          purpose: "interactive",
          reason: "refresh",
          background: false,
          metadata: { [AGY_SUBAGENT_WAIT_GUARD_METADATA_KEY]: { version: 1 } },
          capabilities: { appendSystemPrompt: true },
          tools: [{ name: "switch_agent_provider" }, { name: "get_cluster_routing_status" }],
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    )) as { appendSystemPrompt?: string[] } | undefined;

    expect(openedCustomAlias?.appendSystemPrompt).toEqual([AGY_SUBAGENT_WAIT_GUARD_PROMPT]);
    cleanup();
  });
});

test("run_command hook injects default NotificationTimeoutSeconds independently of detach, preserves explicit args/daemons, and coexists with dispatch deny", async () => {
  const home = await makeTempDir("guard-home-");
  await mkdir(join(home, ".gemini", "config"), { recursive: true });
  const paseoHome = join(home, ".paseo");
  await mkdir(paseoHome);
  await writeFile(join(paseoHome, "config.json"), "{}");
  const hooks = new AgyScheduleHookManager({ homeOverride: home, paseoHome, platform: "darwin" });
  try {
    await hooks.sync({ enabled: true });
    const file = JSON.parse(await readFile(join(home, ".gemini/config/hooks.json"), "utf8"));
    const group = file[AGY_SCHEDULE_HOOK_KEY].PreToolUse.find((g: { matcher: string }) => g.matcher === "^run_command$");
    expect(group).toBeDefined();
    expect(hooks.getRunTimeoutMarkerPath()).toContain(AGY_RUN_TIMEOUT_SENTINEL_DIRNAME);
    expect(await stat(hooks.getRunTimeoutMarkerPath()).catch(() => null)).not.toBeNull();

    const baseArgs = { CommandLine: "echo example", IsDaemon: false, WaitMsBeforeAsync: 2500 };
    const run = (
      args: Record<string, unknown> = baseArgs,
      agent?: string,
      active?: string,
    ) =>
      runPreToolHookCommand(
        group.hooks[0].command,
        { hookEventName: "PreToolUse", toolCall: { name: "run_command", args } },
        { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: agent, PASEO_AGY_GUARD_ACTIVE: active },
      );

    // Non-Paseo standalone CLI/IDE stays a strict no-op
    expect(run(baseArgs, undefined, "1").stdout).toBe("");
    // Paseo session without shell-detach guard (e.g. post-v0.22.5) still gets default timeout
    expect(JSON.parse(run(baseArgs, "agent").stdout)).toEqual({
      overwrite: { NotificationTimeoutSeconds: AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS },
    });
    // Wrapped session combines IsDaemon + default NotificationTimeoutSeconds in one overwrite
    expect(JSON.parse(run(baseArgs, "agent", "1").stdout)).toEqual({
      overwrite: {
        IsDaemon: true,
        NotificationTimeoutSeconds: AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
      },
    });
    // Preserves caller's explicit NotificationTimeoutSeconds
    expect(run({ ...baseArgs, NotificationTimeoutSeconds: 600 }, "agent").stdout).toBe("");
    expect(JSON.parse(run({ ...baseArgs, NotificationTimeoutSeconds: 600 }, "agent", "1").stdout)).toEqual({
      overwrite: { IsDaemon: true },
    });
    // Never adds timeout to explicit daemons
    expect(run({ CommandLine: "bun dev", IsDaemon: true, WaitMsBeforeAsync: 500 }, "agent").stdout).toBe("");
    expect(run({ CommandLine: "bun dev", IsDaemon: true, WaitMsBeforeAsync: 500 }, "agent", "1").stdout).toBe("");
    // Malformed stdin fails safe with empty stdout and exit 0
    const bad = spawnSync("/bin/sh", ["-c", group.hooks[0].command], {
      input: "{ not valid json",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "agent", PASEO_AGY_GUARD_ACTIVE: "1" },
      encoding: "utf8",
    });
    expect(bad.status).toBe(0);
    expect(bad.stdout).toBe("");

    // Coexistence with dispatchToolHook: dispatch hook still denies git push
    const dispatchGroup = file[AGY_SCHEDULE_HOOK_KEY].PreToolUse.find((g: { matcher: string }) =>
      g.matcher.includes("edit_file"),
    );
    const dispatchDenied = runPreToolHookCommand(
      dispatchGroup.hooks[0].command,
      { hookEventName: "PreToolUse", cwd: home, toolCall: { name: "run_command", args: { CommandLine: "git push origin main" } } },
      { HOME: home, PASEO_HOME: paseoHome, PASEO_AGENT_ID: "sched-1", SMART_ROUTER_DISPATCH_AGENT: "sched-1" },
    );
    expect(JSON.parse(dispatchDenied.stdout).decision).toBe("deny");

    // Disabling schedule guard clears agy-ban-schedule.d but keeps permanent run-timeout active
    await hooks.sync({ enabled: false });
    expect(await stat(hooks.getMarkerPath()).catch(() => null)).toBeNull();
    expect(await stat(hooks.getRunTimeoutMarkerPath()).catch(() => null)).not.toBeNull();
    expect(JSON.parse(run(baseArgs, "agent").stdout)).toEqual({
      overwrite: { NotificationTimeoutSeconds: AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS },
    });
    expect(JSON.parse(run(baseArgs, "agent", "1").stdout)).toEqual({
      overwrite: {
        IsDaemon: true,
        NotificationTimeoutSeconds: AGY_DEFAULT_RUN_COMMAND_NOTIFICATION_TIMEOUT_SECONDS,
      },
    });

    await rm(join(home, ".gemini/config/hooks.json"));
    await hooks.ensureSessionGuard();
    const restored = JSON.parse(await readFile(join(home, ".gemini/config/hooks.json"), "utf8"));
    expect(restored[AGY_SCHEDULE_HOOK_KEY].PreToolUse).toContainEqual(group);
    expect(await stat(hooks.getMarkerPath()).catch(() => null)).toBeNull();

    // Disposing the plugin removes the run-timeout marker so uninstalled plugins become no-ops
    hooks.dispose();
    expect(await stat(hooks.getRunTimeoutMarkerPath()).catch(() => null)).toBeNull();
    expect(run(baseArgs, "agent").stdout).toBe("");
  } finally { hooks.dispose(); }
});

describe("scheduled dispatcher process", () => {
  async function invoke(input: string, root?: string) {
    const home = root ?? await makeTempDir("dispatch-");
    const { dispatchToolHook } = await import("./scheduled-dispatch");
    const dir = join(home, "plugin-data", "paseo-smart-router", "dispatch");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "active.enabled"), "");
    const result = spawnSync("/bin/sh", ["-c", dispatchToolHook("dispatch").hooks[0].command], {
      input, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, PASEO_HOME: home, PASEO_AGENT_ID: "test", SMART_ROUTER_DISPATCH_AGENT: "test" },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    return result.stdout ? JSON.parse(result.stdout) : null;
  }

  function denied(rule: string) {
    return {
      decision: "deny",
      reason: `Scheduled dispatch blocked ${rule}. Hand repository work and PR waits to the project owner in a separate workspace.`,
    };
  }

  test.each([
    "cat <<'REPORT' >log\ngit push\ngh run watch 23\nREPORT\n",
    "cat <<'REPORT'\n$(git push) and `gh pr merge`\nREPORT\n",
    "cat <<REPORT\nplain text\nREPORT\n",
    "gh pr --repo org/repo checks 7", "gh run -R org/repo view 8",
    "git -C repo log -n 10 && gh pr list", "gh pr view 7", "git worktree list",
    'printf "%s" "git push"', "gh run view 9", "python3 report.py --apply",
    'ADMIN_AGENT_KEY="$(cat ~/.config/example/key)" bun report.ts list --env beta --json',
    'root=$(git rev-parse --show-toplevel) && git -C "$root" status | head && gh pr checks 7',
    'printf "%s" "$(cat "$(pwd)/report")" && echo `git status`',
    'echo "$(printf \'%s\' \'git push\')"',
    "echo '$(git push) `gh pr merge 7`' && echo \"\\$(git push)\"",
    'git -C "$(pwd)" log && gh pr view "$(cat number)"',
    'OUT="`echo \\"foo (bar)\\"`" && git --git-dir="$DIR" log -"$COUNT" && gh --repo="$REPO" pr checks "$(cat pr_num)"',
  ])("allows reads and reports under %s", async CommandLine => {
    expect(await invoke(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine } } }))).toBeNull();
  });

  test.each([
    ['GIT_AUTHOR_NAME="Sample Author" git commit -m fix', "git commit"],
    ["env -i git push", "git push"],
    ['git "push" origin main', "git push"],
    ["timeout 60 gh run watch 23", "gh run watch"],
    ["git push>log", "git push"],
    ["2>/dev/null git push", "git push"],
    ["git >log push", "git push"],
    ["sh <<'EOF'\ngit push origin main\nEOF", "sh"],
    ["bash <<'EOF'\ngit commit -m fix && git push\nEOF", "bash"],
    ['echo "git push" | sh', "sh"],
    ["{ git push; }", "shell control word {"],
    ["if true; then git push; fi", "shell control word if"],
    ["while true; do git push; break; done", "shell control word while"],
    ["! git push", "shell control word !"],
    ["exec git push", "exec"],
    ['eval "git push"', "eval"],
    ['"$GIT" push', "dynamic command name ($)"],
    ["/opt/homebrew/bin/timeout 60 gh run watch 23", "gh run watch"],
    ["git --super-prefix foo push", "git push"],
    ["gh pr create --fill", "gh pr create"], ["gh -R org/repo pr merge 7", "gh pr merge"],
    ["git push origin HEAD", "git push"], ["gh pr -R org/repo merge 7", "gh pr merge"],
    ["gh pr --repo org/repo create --fill", "gh pr create"],
    ["gh pr -R org/repo checks 7 --watch", "gh pr checks --watch"],
    ["gh run -R org/repo watch 23", "gh run watch"],
    ["gh pr --repo=org/repo merge 7", "gh pr merge"], ["gh -R org/repo run watch 23", "gh run watch"],
    ["cat <<'REPORT'\ntext\nREPORT\ngit push", "git push"],
    ["gh pr checks 7 --watch", "gh pr checks --watch"], ["sleep 5 && gh run watch 23 --exit-status", "gh run watch"],
    ["cd repo && git add . && git commit -m task", "git add"],
    ["git -C repo worktree add -b work scratch", "git worktree add"],
    ["echo $(git push)", "git push"],
    ["$(git push)", "git push"],
    ["cat $(git status) # <<'REPORT'\ngit push\nREPORT", "git push"],
    ['VALUE="$(cat input | tee log && gh pr merge 7)" bun report.ts', "gh pr merge"],
    ["echo `git worktree add scratch`", "git worktree add"],
    ['OUT="`git -C \\"a repo\\" push`"', "git push"],
    ["echo `cat <<'EOF'\nhello` ; git push ; echo `echo ok\nEOF\n`", "unterminated <<"],
    ["echo `echo $(echo '` ; git push # ' )`", "unterminated '"],
    ['git -"$(printf C)" repo push', "dynamic git option ($())"],
    ["git --attr-source HEAD push", "git push"],
    ['gh pr checks 7 --"$(printf watch)"', "dynamic gh option ($())"],
    ["cat <<EOF\n$\\\n(git push)\nEOF", "unsupported $( in unquoted <<"],
    ['echo "$\\\n(git push)"', "git push"],
    ['echo "$(echo "$(git push)")"', "git push"],
    ['git -C "$(pwd)" push', "git push"],
    ["echo $(date) && gh pr checks 7 -w", "gh pr checks --watch"],
    ["gh pr checks 7 --watch=$(cat flag)", "gh pr checks --watch"],
    ["cat <<REPORT\n'$(git push)'\nREPORT", "unsupported $( in unquoted <<"],
    ['git "$(cat action)"', "dynamic git command ($())"],
    ["echo $(cat input", "unterminated $("],
    ["echo `cat input", "unterminated `"],
    ["echo ok &&", "trailing &&"],
    ["bash -c 'echo ok'", "bash"], ["echo ok | xargs cat", "xargs"],
    ...["merge", "rebase", "cherry-pick"].map(verb => [`git ${verb} topic`, `git ${verb}`]),
    ...["edit", "close", "ready", "reopen", "review"].map(verb => [`gh pr ${verb} 7`, `gh pr ${verb}`]),
  ])("explains the dispatch rule under %s", async (CommandLine, rule) => {
    expect(await invoke(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine } } }))).toEqual(denied(rule));
  });

  test.each(["edit_file", "write_file"])("denies %s only inside a checkout", async name => {
    const cwd = await makeTempDir("dispatch-");
    await mkdir(join(cwd, "repo", ".git"), { recursive: true });
    const write = (TargetFile: string) => invoke(JSON.stringify({ cwd, toolCall: { name, args: { TargetFile } } }), cwd);
    expect(await write("repo/file.ts")).toEqual(denied("write inside Git checkout"));
    expect(await write("report.txt")).toBeNull();
  });

  test.each([
    { name: "mcp_paseo_subscribe_change_request" },
    { name: "paseo.subscribe_change_request" },
    { name: "call_mcp_tool", args: { ServerName: "paseo", ToolName: "subscribe_change_request" } },
  ])("explains a change request subscription via $name", async toolCall => {
    expect(await invoke(JSON.stringify({ toolCall }))).toEqual(denied("subscribe_change_request"));
  });

  test("refuses malformed hook input without crashing", async () => {
    expect(await invoke("{")).toEqual(denied("invalid hook JSON"));
  });

  test.each(["", "/file.ts"])("checks dangling symlink targets before creating %s", async suffix => {
    const home = await makeTempDir("dispatch-");
    await mkdir(join(home, "repo", ".git"), { recursive: true });
    await symlink("repo/uncreated", join(home, "link"));
    const toolCall = { name: "write_file", args: { Path: "link" + suffix } };
    expect(await invoke(JSON.stringify({ cwd: home, toolCall }), home)).toEqual(denied("write inside Git checkout"));
  });
});

test("timeout protection repairs overwritten hooks with schedule enforcement off", async () => {
  const home = await makeTempDir("timeout-");
  const paseoHome = join(home, ".paseo");
  const hooksPath = join(home, ".gemini/config/hooks.json");
  await mkdir(join(home, ".gemini/config"), { recursive: true });
  await mkdir(paseoHome);
  await writeFile(join(paseoHome, "config.json"), "{}");
  const manager = new AgyScheduleHookManager({ homeOverride: home, paseoHome, platform: "darwin" });
  try {
    await manager.sync({ enabled: false });
    await writeFile(hooksPath, "{}");
    await manager.ensureSynced();
    const hooks = JSON.parse(await readFile(hooksPath, "utf8"))[AGY_SCHEDULE_HOOK_KEY];
    expect(hooks?.PreToolUse).toContainEqual(expect.objectContaining({ matcher: "^run_command$" }));
    expect(await stat(manager.getMarkerPath()).catch(() => null)).toBeNull();
  } finally { manager.dispose(); }
});
