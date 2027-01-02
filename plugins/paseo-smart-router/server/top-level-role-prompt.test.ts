import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createSmartRouterServer } from "../index.server";
import { AGY_SUBAGENT_WAIT_GUARD_MARKER } from "../shared/agy-subagent-wait-guard";
import type { ProviderRuntimeMeta } from "../shared/provider-family";
import {
  TOP_LEVEL_ROLE_PROMPT_METADATA_KEY,
  TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY,
  TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY,
  readTopLevelRolePromptStamp,
} from "../shared/route-metadata";
import { parseSmartRouterConfig, type TopLevelRolePromptPolicyConfig } from "../shared/settings";
import {
  MAX_ROLE_PROMPT_BYTES,
  TOP_LEVEL_ROLE_PROMPT_MARKER,
  TOP_LEVEL_ROLE_PROMPT_VERSION,
  appendTopLevelRolePromptIfStamped,
  isManagerWorkspaceCwd,
  readSafeRolePromptFile,
  shouldStampTopLevelRolePrompt,
} from "./top-level-role-prompt";

async function withTempHome(fn: (homeDir: string, outsideDir: string) => Promise<void>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "sr-role-prompt-"));
  const homeDir = path.join(root, "home");
  const outsideDir = path.join(root, "outside");
  await mkdir(homeDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  try {
    await fn(homeDir, outsideDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("top-level role prompt injection", () => {
  test("stamps eligible top-level sessions (including Claude starts for failover) and skips bots, children, schedules, helpers, supplied role prompts, and opt-outs", async () => {
    await withTempHome(async (homeDir) => {
      const skillFile = path.join(homeDir, ".skills/task-owner/SKILL.md");
      await mkdir(path.dirname(skillFile), { recursive: true });
      await writeFile(skillFile, "---\nname: task-owner\n---\n\n# Task owner\n\nOwn one task.\n", "utf8");

      const normalWs = path.join(homeDir, "work/app");
      await mkdir(normalWs, { recursive: true });

      const managerWs = path.join(homeDir, "work/mgr");
      const managerSub = path.join(managerWs, ".claude");
      await mkdir(managerSub, { recursive: true });
      await writeFile(path.join(managerSub, "settings.json"), '{"agent":"manager"}\n', "utf8");

      const policy: TopLevelRolePromptPolicyConfig = {
        enabled: true,
        promptFilePath: "~/.skills/task-owner/SKILL.md",
        families: ["antigravity", "codex"],
      };

      expect(
        await shouldStampTopLevelRolePrompt({
          settingsReady: true,
          policy,
          cwd: normalWs,
          background: false,
          internal: false,
          metadata: {},
          labels: {},
          homeDir,
        }),
      ).toBe(true);

      expect(await shouldStampTopLevelRolePrompt({ settingsReady: false, policy, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy: { ...policy, enabled: false }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, metadata: { "personal-assistants.bot-id": "primary" }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, labels: { "paseo.parent-agent-id": "parent-1" }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, labels: { '"paseo.schedule-id"': '"sched-1"' }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, background: true, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, metadata: { [TOP_LEVEL_ROLE_PROMPT_OPT_OUT_METADATA_KEY]: true }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, labels: { [`"${TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY}"`]: '"true"' }, homeDir })).toBe(false);
      expect(await shouldStampTopLevelRolePrompt({ settingsReady: true, policy, cwd: managerSub, homeDir })).toBe(false);

      // Creation with the full role contract already in config.systemPrompt skips stamping (prevents 2x duplication).
      expect(
        await shouldStampTopLevelRolePrompt({
          settingsReady: true,
          policy,
          cwd: normalWs,
          systemPrompt: "# Task owner\n\nOwn one task.\n",
          homeDir,
        }),
      ).toBe(false);

      // Loose heading alone in config.systemPrompt does NOT suppress stamping.
      expect(
        await shouldStampTopLevelRolePrompt({
          settingsReady: true,
          policy,
          cwd: normalWs,
          systemPrompt: "# Task owner\nPlease inspect logs only.",
          homeDir,
        }),
      ).toBe(true);
    });
  });

  test("injects stripped role prompt for stamped top-level AGY/Codex sessions and enforces exclusions (quoted labels, manager subdirs/symlinks, custom providerMeta, dedup)", async () => {
    await withTempHome(async (homeDir) => {
      const skillFile = path.join(homeDir, ".skills/task-owner/SKILL.md");
      await mkdir(path.dirname(skillFile), { recursive: true });
      await writeFile(
        skillFile,
        "\uFEFF---\nname: task-owner\ndescription: \"test\"\n---\n\n# Task owner\n\nOwn one task.\n",
        "utf8",
      );

      const normalWs = path.join(homeDir, "work/app");
      await mkdir(normalWs, { recursive: true });

      const managerWs = path.join(homeDir, "work/mgr");
      const managerSub = path.join(managerWs, ".claude");
      const managerDeep = path.join(managerWs, "nested/subdir");
      await mkdir(managerSub, { recursive: true });
      await mkdir(managerDeep, { recursive: true });
      await writeFile(path.join(managerSub, "settings.json"), '{"agent":"manager"}\n', "utf8");
      const managerLink = path.join(homeDir, "work/mgr-link");
      await symlink(managerDeep, managerLink);

      // User home .claude/settings.json with task-owner must not affect workspace ancestor walk.
      await mkdir(path.join(homeDir, ".claude"), { recursive: true });
      await writeFile(path.join(homeDir, ".claude/settings.json"), '{"agent":"task-owner"}\n', "utf8");

      expect(await isManagerWorkspaceCwd(managerWs, homeDir)).toBe(true);
      expect(await isManagerWorkspaceCwd(managerSub, homeDir)).toBe(true);
      expect(await isManagerWorkspaceCwd(managerDeep, homeDir)).toBe(true);
      expect(await isManagerWorkspaceCwd(managerLink, homeDir)).toBe(true);
      expect(await isManagerWorkspaceCwd(normalWs, homeDir)).toBe(false);

      const policy: TopLevelRolePromptPolicyConfig = {
        enabled: true,
        promptFilePath: "~/.skills/task-owner/SKILL.md",
        families: ["antigravity", "codex"],
      };
      const stampedMeta = {
        [TOP_LEVEL_ROLE_PROMPT_METADATA_KEY]: { version: TOP_LEVEL_ROLE_PROMPT_VERSION, eligibility: "pending" },
      };
      const customMeta: ProviderRuntimeMeta[] = [
        { id: "codex-alt", baseFamily: "claude", extendsProvider: "claude" } as ProviderRuntimeMeta,
        { id: "work", baseFamily: "codex", extendsProvider: "codex" } as ProviderRuntimeMeta,
      ];

      for (const provider of ["antigravity", "better-paseo-antigravity", "codex", "work"]) {
        const res = await appendTopLevelRolePromptIfStamped(
          {
            provider,
            purpose: "interactive",
            cwd: normalWs,
            metadata: stampedMeta,
            labels: {},
            capabilities: { appendSystemPrompt: true },
            appendSystemPrompt: ["Existing guard"],
          },
          policy,
          customMeta,
          { homeDir },
        );
        expect(res).not.toBeNull();
        expect(res?.length).toBe(2);
        expect(res?.[0]).toBe("Existing guard");
        expect(res?.[1]).toBe(`${TOP_LEVEL_ROLE_PROMPT_MARKER}\n# Task owner\n\nOwn one task.`);
        expect(res?.[1]).not.toContain("name: task-owner");
      }

      // Custom slot extending Claude or missing from providerMeta must NEVER be injected.
      expect(
        await appendTopLevelRolePromptIfStamped(
          { provider: "codex-alt", purpose: "interactive", cwd: normalWs, metadata: stampedMeta, labels: {}, capabilities: { appendSystemPrompt: true } },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();
      expect(
        await appendTopLevelRolePromptIfStamped(
          { provider: "codex-alt", purpose: "interactive", cwd: normalWs, metadata: stampedMeta, labels: {}, capabilities: { appendSystemPrompt: true } },
          policy,
          [],
          { homeDir },
        ),
      ).toBeNull();

      // Claude Code natively loads agent: task-owner; never inject even when stamped.
      expect(
        await appendTopLevelRolePromptIfStamped(
          { provider: "claude", purpose: "interactive", cwd: normalWs, metadata: stampedMeta, labels: {}, capabilities: { appendSystemPrompt: true } },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();

      // Unstamped pre-existing sessions stay untouched.
      expect(
        await appendTopLevelRolePromptIfStamped(
          { provider: "antigravity", purpose: "interactive", cwd: normalWs, metadata: {}, labels: {}, capabilities: { appendSystemPrompt: true } },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();

      // Quoted MCP schedule labels, opt-out labels, and parent labels are all excluded.
      for (const labels of [
        { '"paseo.schedule-id"': '"s1"', '"paseo.schedule-run"': '"r1"' },
        { [`"${TOP_LEVEL_ROLE_PROMPT_OPT_OUT_LABEL_KEY}"`]: '"true"' },
        { '"paseo.parent-agent-id"': '"parent-1"' },
      ]) {
        expect(
          await appendTopLevelRolePromptIfStamped(
            { provider: "codex", purpose: "interactive", cwd: normalWs, metadata: stampedMeta, labels, capabilities: { appendSystemPrompt: true } },
            policy,
            customMeta,
            { homeDir },
          ),
        ).toBeNull();
      }

      // Manager workspace root, .claude subdir, nested subdir, and symlink are all excluded.
      for (const cwd of [
        managerWs,
        managerSub,
        managerDeep,
        managerLink,
        path.join(homeDir, ".paseo/plugin-data/personal-assistants/bots/primary/workspace"),
      ]) {
        expect(
          await appendTopLevelRolePromptIfStamped(
            { provider: "antigravity", purpose: "interactive", cwd, metadata: stampedMeta, labels: {}, capabilities: { appendSystemPrompt: true } },
            policy,
            customMeta,
            { homeDir },
          ),
        ).toBeNull();
      }

      // A loose '# Task owner' heading without the contract must NOT block injection.
      const withLooseHeading = await appendTopLevelRolePromptIfStamped(
        {
          provider: "antigravity",
          purpose: "interactive",
          cwd: normalWs,
          metadata: stampedMeta,
          labels: {},
          capabilities: { appendSystemPrompt: true },
          appendSystemPrompt: ["# Task owner\nJust a short note."],
        },
        policy,
        customMeta,
        { homeDir },
      );
      expect(withLooseHeading).toHaveLength(2);

      // Exact marker or exact body prevents duplication.
      expect(
        await appendTopLevelRolePromptIfStamped(
          {
            provider: "antigravity",
            purpose: "interactive",
            cwd: normalWs,
            metadata: stampedMeta,
            labels: {},
            capabilities: { appendSystemPrompt: true },
            appendSystemPrompt: [`${TOP_LEVEL_ROLE_PROMPT_MARKER}\n# Task owner\n`],
          },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();
      expect(
        await appendTopLevelRolePromptIfStamped(
          {
            provider: "antigravity",
            purpose: "interactive",
            cwd: normalWs,
            metadata: stampedMeta,
            labels: {},
            capabilities: { appendSystemPrompt: true },
            appendSystemPrompt: ["# Task owner\n\nOwn one task."],
          },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();

      // Provider capability false respected.
      expect(
        await appendTopLevelRolePromptIfStamped(
          { provider: "antigravity", purpose: "interactive", cwd: normalWs, metadata: stampedMeta, labels: {}, capabilities: { appendSystemPrompt: false } },
          policy,
          customMeta,
          { homeDir },
        ),
      ).toBeNull();
    });
  });

  test("handles BOM, empty/EOF frontmatter and fails closed on symlink escape, relative path, missing file, directory, and oversized file", async () => {
    await withTempHome(async (homeDir, outsideDir) => {
      const secretFile = path.join(outsideDir, "secret.md");
      await writeFile(secretFile, "# Secret\n", "utf8");
      const escapeLink = path.join(homeDir, "escape.md");
      await symlink(secretFile, escapeLink);

      expect(await readSafeRolePromptFile(escapeLink, homeDir)).toBeNull();
      expect(await readSafeRolePromptFile("relative/SKILL.md", homeDir)).toBeNull();
      expect(await readSafeRolePromptFile(path.join(homeDir, "missing.md"), homeDir)).toBeNull();
      expect(await readSafeRolePromptFile(homeDir, homeDir)).toBeNull();

      const hugeFile = path.join(homeDir, "huge.md");
      await writeFile(hugeFile, "x".repeat(MAX_ROLE_PROMPT_BYTES + 1), "utf8");
      expect(await readSafeRolePromptFile(hugeFile, homeDir)).toBeNull();

      const bomEmptyFm = path.join(homeDir, "bom-empty.md");
      await writeFile(bomEmptyFm, "\uFEFF---\n---\nBody after empty fm\n", "utf8");
      expect(await readSafeRolePromptFile(bomEmptyFm, homeDir)).toBe("Body after empty fm");

      const eofOnlyFm = path.join(homeDir, "eof-fm.md");
      await writeFile(eofOnlyFm, "---\nname: only\n---", "utf8");
      expect(await readSafeRolePromptFile(eofOnlyFm, homeDir)).toBeNull();
    });
  });

  test("server hook chain persists eligibility across parent-archive detach, refreshes partial providerMeta, and preserves top-level Claude->Codex failover", async () => {
    await withTempHome(async (homeDir) => {
      const paseoHome = path.join(homeDir, ".paseo");
      const skillFile = path.join(homeDir, ".skills/task-owner/SKILL.md");
      const projectWs = path.join(homeDir, "work/demo");
      await mkdir(path.dirname(skillFile), { recursive: true });
      await mkdir(projectWs, { recursive: true });
      await writeFile(
        skillFile,
        "---\nname: task-owner\n---\n\n# Task owner\n\nOwn delivery end-to-end.\n",
        "utf8",
      );

      let metaFetchCalls = 0;
      const fullProviderMeta: ProviderRuntimeMeta[] = [
        { id: "codex-alt", baseFamily: "claude", extendsProvider: "claude" } as ProviderRuntimeMeta,
        { id: "work", baseFamily: "codex", extendsProvider: "codex" } as ProviderRuntimeMeta,
      ];

      const hooks = new Map<string, Array<(...args: any[]) => unknown>>();
      const mockServer = {
        registerSettings: () => ({
          read: async () => ({
            status: "ready",
            values: parseSmartRouterConfig({
              policy: {
                antigravitySubagentWaitGuard: true,
                topLevelRolePrompt: {
                  enabled: true,
                  promptFilePath: "~/.skills/task-owner/SKILL.md",
                  families: ["antigravity", "codex"],
                },
              },
            }),
          }),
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
        usageCacheDeps: {
          statePath: path.join(paseoHome, "router-state.json"),
          homeOverride: homeDir,
          readProviderMeta: async () => {
            metaFetchCalls += 1;
            // First fetch returns partial cache lacking `work` & `codex-alt`; subsequent refreshes return full meta.
            if (metaFetchCalls === 1) {
              return [{ id: "antigravity", baseFamily: "better-paseo-antigravity" } as ProviderRuntimeMeta];
            }
            return fullProviderMeta;
          },
          probeUsage: async () => [
            {
              sourceId: "claude", status: "available", planLabel: "Pro", authStatus: "authenticated",
              observedAt: new Date().toISOString(), balances: [],
              windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null }],
            },
            {
              sourceId: "codex", status: "available", planLabel: "Pro", authStatus: "authenticated",
              observedAt: new Date().toISOString(), balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
              windows: [{ id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: null }],
            },
          ],
        },
        agyScheduleHookDeps: {
          paseoHome,
          homeOverride: homeDir,
          platform: "darwin",
        },
      });

      try {
        const childOpened = Promise.withResolvers<void>();
        const childSaved = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const repaired = Promise.withResolvers<void>();
        const storedMetadata = new Map<string, Record<string, unknown>>();
        const mockPaseo = {
          providers: {
            refresh: async () => {},
            snapshot: async () => ({ providers: [], entries: [] }),
            list: async () => [],
          },
          usage: { list: async () => [] },
          agents: {
            list: async () => ({ entries: [] }),
            ref: (agentId: string) => ({
              refresh: async () => null,
              setMetadata: async (patch: Record<string, unknown>) => {
                if (agentId === "child-1") await childOpened.promise;
                if (agentId === "attaching" && readTopLevelRolePromptStamp(patch)?.eligibility === "eligible") {
                  writing.resolve();
                  await resume.promise;
                }
                const prev = storedMetadata.get(agentId) ?? {};
                const next = { ...prev, ...patch };
                storedMetadata.set(agentId, next);
                if (agentId === "child-1") childSaved.resolve();
                if (agentId === "attaching" && readTopLevelRolePromptStamp(prev)?.eligibility === "eligible") {
                  repaired.resolve();
                }
                return next;
              },
            }),
          },
          workspaces: { ref: () => ({ refresh: async () => null }) },
        } as unknown as PluginHandlerContext["paseo"];

        const createBefore = hooks.get("agent.create.before")?.[0]!;
        const createAfter = hooks.get("agent.create.after")?.[0]!;
        const openBefore = hooks.get("agent.open.before")?.[0]!;
        const existingTools = [
          { name: "switch_agent_provider" },
          { name: "get_cluster_routing_status" },
        ];

        // 1) Direct AGY session gets stamped pending -> settled eligible, receives BOTH wait-guard and role prompt.
        const createdAgy = (await createBefore(
          { request: { config: { provider: "antigravity", cwd: projectWs, model: "gemini-4-neon" }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        expect(readTopLevelRolePromptStamp(createdAgy?.metadata)).toEqual({ version: 1, eligibility: "pending" });
        storedMetadata.set("agy-top-1", { ...(createdAgy?.metadata ?? {}) });

        const openedAgy = (await openBefore(
          {
            request: {
              agentId: "agy-top-1",
              provider: "antigravity",
              purpose: "interactive",
              reason: "create",
              cwd: projectWs,
              background: false,
              metadata: storedMetadata.get("agy-top-1") ?? {},
              labels: {},
              capabilities: { appendSystemPrompt: true },
              tools: existingTools,
              appendSystemPrompt: [],
            },
          },
          { paseo: mockPaseo },
        )) as { appendSystemPrompt?: string[] } | undefined;
        expect(openedAgy?.appendSystemPrompt).toHaveLength(2);
        expect(openedAgy?.appendSystemPrompt?.[0]).toContain(AGY_SUBAGENT_WAIT_GUARD_MARKER);
        expect(openedAgy?.appendSystemPrompt?.[1]).toBe(
          `${TOP_LEVEL_ROLE_PROMPT_MARKER}\n# Task owner\n\nOwn delivery end-to-end.`,
        );
        expect(readTopLevelRolePromptStamp(storedMetadata.get("agy-top-1"))).toEqual({ version: 1, eligibility: "eligible" });

        // 2) Attached child created without create-time labels/parentAgentId -> blocked on open, permanently excluded
        //    even after parent archives (detaching labels) and child switches provider or reopens.
        const createdChild = (await createBefore(
          { request: { config: { provider: "claude", cwd: projectWs, model: "claude-opus-5-6" }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        storedMetadata.set("child-1", { ...(createdChild?.metadata ?? {}) });

        const openedAttached = await openBefore(
          {
            request: {
              agentId: "child-1",
              provider: "claude",
              purpose: "interactive",
              reason: "create",
              cwd: projectWs,
              background: false,
              metadata: storedMetadata.get("child-1") ?? {},
              env: {},
              labels: { "paseo.parent-agent-id": "parent-1", "smart-router.no-credits-burn": "true" },
              capabilities: { appendSystemPrompt: true },
              tools: existingTools,
              appendSystemPrompt: [],
            },
          },
          { paseo: mockPaseo },
        );
        expect(openedAttached).toBeUndefined();
        expect(readTopLevelRolePromptStamp(storedMetadata.get("child-1"))?.eligibility).toBe("pending");
        childOpened.resolve();
        await childSaved.promise;
        expect(readTopLevelRolePromptStamp(storedMetadata.get("child-1"))).toEqual({ version: 1, eligibility: "excluded" });

        // Parent archives -> labels stripped, switches provider -> MUST STAY EXCLUDED!
        const openedAfterDetach = await openBefore(
          {
            request: {
              agentId: "child-1",
              provider: "antigravity",
              purpose: "interactive",
              reason: "resume",
              cwd: projectWs,
              background: false,
              metadata: storedMetadata.get("child-1") ?? {},
              labels: {},
              capabilities: { appendSystemPrompt: true },
              tools: existingTools,
              appendSystemPrompt: [],
            },
          },
          { paseo: mockPaseo },
        );
        expect(openedAfterDetach).toBeUndefined();

        // 2b) Attached child excluded at agent.create.after BEFORE any open (e.g., parent archives pre-open).
        const createdChild2 = (await createBefore(
          { request: { config: { provider: "codex", cwd: projectWs }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        storedMetadata.set("child-2", { ...(createdChild2?.metadata ?? {}) });
        await createAfter(
          {
            agent: {
              id: "child-2",
              workspaceId: "w1",
              parentAgentId: "parent-2",
              provider: "codex",
              cwd: projectWs,
              title: "verifier",
              background: false,
              metadata: storedMetadata.get("child-2") ?? {},
            },
          },
          { paseo: mockPaseo },
        );
        expect(readTopLevelRolePromptStamp(storedMetadata.get("child-2"))).toEqual({ version: 1, eligibility: "excluded" });
        expect(
          await openBefore(
            {
              request: {
                agentId: "child-2",
                provider: "codex",
                purpose: "interactive",
                reason: "create",
                cwd: projectWs,
                background: false,
                metadata: storedMetadata.get("child-2") ?? {},
                labels: {},
                workspaceId: "w1",
                capabilities: { appendSystemPrompt: true, tools: true, disabledTools: [] },
                tools: existingTools,
                appendSystemPrompt: [],
              },
            },
            { paseo: mockPaseo },
          ),
        ).toMatchObject({ appendSystemPrompt: [expect.stringContaining("create_agent")] });

        // Parent discovery can finish while the earlier open is still saving its provisional result.
        const attaching = { id: "attaching", provider: "codex", cwd: projectWs, background: false, metadata: createdChild?.metadata };
        storedMetadata.set(attaching.id, { ...attaching.metadata });
        const opening = openBefore({
          request: { ...attaching, agentId: attaching.id, purpose: "interactive", reason: "create",
            labels: {}, capabilities: { appendSystemPrompt: true }, tools: existingTools, appendSystemPrompt: [] },
        }, { paseo: mockPaseo });
        await writing.promise;
        try {
          await createAfter({ agent: { ...attaching, parentAgentId: "parent" } }, { paseo: mockPaseo });
          // Paseo cannot finish a write to the opening agent until the blocking hook returns.
          expect(await opening).toBeUndefined();
        } finally {
          resume.resolve();
        }
        await repaired.promise;
        expect(readTopLevelRolePromptStamp(storedMetadata.get(attaching.id))?.eligibility).toBe("excluded");

        // 3) Direct top-level Claude session gets settled eligible, skips Claude, and injects on failover to Codex.
        const createdClaude = (await createBefore(
          { request: { config: { provider: "claude", cwd: projectWs, model: "claude-opus-5-6" }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        storedMetadata.set("claude-top-1", { ...(createdClaude?.metadata ?? {}) });

        expect(
          await openBefore(
            {
              request: {
                agentId: "claude-top-1",
                provider: "claude",
                purpose: "interactive",
                reason: "create",
                cwd: projectWs,
                background: false,
                metadata: storedMetadata.get("claude-top-1") ?? {},
                labels: {},
                capabilities: { appendSystemPrompt: true },
                tools: existingTools,
                appendSystemPrompt: [],
              },
            },
            { paseo: mockPaseo },
          ),
        ).toBeUndefined();
        expect(readTopLevelRolePromptStamp(storedMetadata.get("claude-top-1"))).toEqual({ version: 1, eligibility: "eligible" });

        const openedFailoverToCodex = (await openBefore(
          {
            request: {
              agentId: "claude-top-1",
              provider: "codex",
              purpose: "interactive",
              reason: "resume",
              cwd: projectWs,
              background: false,
              metadata: storedMetadata.get("claude-top-1") ?? {},
              labels: {},
              capabilities: { appendSystemPrompt: true },
              tools: existingTools,
              appendSystemPrompt: [],
            },
          },
          { paseo: mockPaseo },
        )) as { appendSystemPrompt?: string[] } | undefined;
        expect(openedFailoverToCodex?.appendSystemPrompt).toEqual([
          `${TOP_LEVEL_ROLE_PROMPT_MARKER}\n# Task owner\n\nOwn delivery end-to-end.`,
        ]);

        // 4) Partial providerMeta cache refreshes for custom provider slots (`work` extends codex -> injected;
        //    `codex-alt` extends claude -> skipped).
        const createdWork = (await createBefore(
          { request: { config: { provider: "work", cwd: projectWs }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        const openedWork = (await openBefore(
          {
            request: {
              agentId: "work-top-1",
              provider: "work",
              purpose: "interactive",
              reason: "create",
              cwd: projectWs,
              background: false,
              metadata: createdWork?.metadata ?? {},
              labels: {},
              capabilities: { appendSystemPrompt: true },
              tools: existingTools,
              appendSystemPrompt: [],
            },
          },
          { paseo: mockPaseo },
        )) as { appendSystemPrompt?: string[] } | undefined;
        expect(openedWork?.appendSystemPrompt).toEqual([
          expect.stringContaining("create_agent"),
          `${TOP_LEVEL_ROLE_PROMPT_MARKER}\n# Task owner\n\nOwn delivery end-to-end.`,
        ]);

        const createdCodexAlt = (await createBefore(
          { request: { config: { provider: "codex-alt", cwd: projectWs }, metadata: {} } },
          { paseo: mockPaseo },
        )) as { metadata?: Record<string, unknown> } | undefined;
        expect(
          await openBefore(
            {
              request: {
                agentId: "codex-alt-top-1",
                provider: "codex-alt",
                purpose: "interactive",
                reason: "create",
                cwd: projectWs,
                background: false,
                metadata: createdCodexAlt?.metadata ?? {},
                labels: {},
                capabilities: { appendSystemPrompt: true },
                tools: existingTools,
                appendSystemPrompt: [],
              },
            },
            { paseo: mockPaseo },
          ),
        ).toBeUndefined();
      } finally {
        await cleanup?.();
      }
    });
  });
});
