import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  tryParseSmartRouterConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  detectShellDeliverySignals,
  extractAntigravitySessionId,
  FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY,
  FRESH_CONTEXT_ADVISORY_OPT_OUT_METADATA_KEY,
  FRESH_CONTEXT_AUDIT_FILENAME,
  FRESH_CONTEXT_STATE_FILENAME,
  FreshContextAdvisoryCoordinator,
  isFreshContextAdvisoryExcluded,
  scanAntigravityTranscriptForCheckpoints,
} from "./fresh-context-advisory";

interface TimelineRowFixture {
  readonly turnId: string;
  readonly seqStart: number;
  readonly seqEnd: number;
  readonly timestamp?: string;
  readonly item: AgentTimelineItem;
}

interface HarnessOptions {
  readonly id?: string;
  readonly provider?: string;
  readonly cwd?: string;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly internal?: boolean;
  readonly parentAgentId?: string | null;
  readonly labels?: Record<string, string>;
  readonly metadata?: Record<string, unknown>;
  readonly persistence?: { sessionId?: string | null; metadata?: Record<string, unknown> } | null;
  readonly runtimeInfo?: { sessionId?: string | null } | null;
  readonly config?: SmartRouterConfig;
  readonly settingsUsable?: boolean;
  readonly dataDir: string;
  readonly homeDir: string;
  readonly transcriptPath?: string | null;
  readonly epoch?: string;
  /** Simulate host page row cap (SDK paginates by entry budget, honoring wholeTurns). */
  readonly maxEntriesPerPage?: number;
  readonly onBeforeAppend?: () => void;
  readonly failNextAppendCount?: number;
}

function makeHarness(opts: HarnessOptions) {
  const agentId = opts.id ?? "agent-owner-1";
  const provider = opts.provider ?? "codex";
  const cwd = opts.cwd ?? opts.homeDir;
  const rows: TimelineRowFixture[] = [];
  const appended: Array<{
    type: string;
    kind: string;
    version: number;
    id: string;
    data: { hint: string };
  }> = [];
  let seq = 1;
  let currentEpoch = opts.epoch ?? "epoch-1";
  let failAppendRemaining = opts.failNextAppendCount ?? 0;

  const pushRow = (turnId: string, item: AgentTimelineItem, timestamp?: string) => {
    const row: TimelineRowFixture = {
      turnId,
      seqStart: seq,
      seqEnd: seq,
      ...(timestamp ? { timestamp } : {}),
      item,
    };
    seq += 1;
    rows.push(row);
    return row;
  };

  const liveAgent = {
    id: agentId,
    workspaceId: "ws-1",
    parentAgentId: opts.parentAgentId ?? null,
    provider,
    cwd,
    title: opts.title ?? "Feature implementation",
    background: opts.background ?? false,
    internal: opts.internal ?? false,
    archivedAt: null,
    labels: { ...(opts.labels ?? {}) },
    metadata: { ...(opts.metadata ?? {}) },
    persistence: opts.persistence ?? null,
    runtimeInfo: opts.runtimeInfo ?? null,
  };

  const hookAgent: PluginHookAgent = {
    id: agentId,
    workspaceId: "ws-1",
    parentAgentId: opts.parentAgentId ?? null,
    provider,
    cwd,
    title: opts.title ?? "Feature implementation",
    background: opts.background ?? false,
    metadata: (opts.metadata ?? {}) as PluginHookAgent["metadata"],
  };

  const groupByTurns = () => {
    const groups: TimelineRowFixture[][] = [];
    for (const row of rows) {
      const prev = groups[groups.length - 1];
      if (prev && prev[0]!.turnId === row.turnId) prev.push(row);
      else groups.push([row]);
    }
    return groups;
  };

  const handle = {
    id: agentId,
    refresh: async () => ({ agent: { ...liveAgent, labels: { ...liveAgent.labels }, metadata: { ...liveAgent.metadata } } }),
    timeline: {
      append: async (item: {
        type: string;
        kind: string;
        version: number;
        id: string;
        data: { hint: string };
      }) => {
        if (failAppendRemaining > 0) {
          failAppendRemaining -= 1;
          throw new Error("transient append failure");
        }
        appended.push(item);
        const turnId = rows[rows.length - 1]?.turnId ?? "notice-turn";
        pushRow(turnId, {
          ...item,
          pluginId: "paseo-smart-router",
        } as unknown as AgentTimelineItem);
        return { seq: seq - 1, epoch: currentEpoch };
      },
      // Mirrors Paseo SDK entry-budget paging (`limit` caps entries while keeping whole turns).
      refetch: async (req?: {
        direction?: "tail" | "before";
        cursor?: { rowEndExclusive: number } | null;
        limit?: number;
        wholeTurns?: boolean;
      }) => {
        opts.onBeforeAppend?.();
        const budget = Math.min(
          Math.max(1, req?.limit ?? 100),
          opts.maxEntriesPerPage ?? Number.MAX_SAFE_INTEGER,
        );
        const endRow =
          req?.direction === "before" && req.cursor
            ? Math.max(0, Math.min(rows.length, req.cursor.rowEndExclusive))
            : rows.length;
        const groups = groupByTurns();
        const sliceGroups: TimelineRowFixture[][] = [];
        let rowCount = 0;
        let consumedUpTo = 0;
        for (let g = 0; g < groups.length; g += 1) {
          consumedUpTo += groups[g]!.length;
          if (consumedUpTo <= endRow) sliceGroups.push(groups[g]!);
        }
        let startGroup = sliceGroups.length;
        for (let i = sliceGroups.length - 1; i >= 0; i -= 1) {
          const gLen = sliceGroups[i]!.length;
          if (rowCount > 0 && rowCount + gLen > budget) break;
          rowCount += gLen;
          startGroup = i;
        }
        const entries = sliceGroups.slice(startGroup).flat();
        const startRow = endRow - entries.length;
        return {
          epoch: currentEpoch,
          entries,
          hasOlder: startRow > 0,
          startCursor: startRow > 0 ? { rowEndExclusive: startRow } : null,
          endCursor: entries.length > 0 ? { seq: entries[entries.length - 1]!.seqEnd } : null,
          error: null,
          gap: false,
          staleCursor: false,
        };
      },
    },
  };

  const paseo = {
    agents: {
      ref: (id: string) => {
        expect(id).toBe(agentId);
        return handle;
      },
    },
  };

  const config = opts.config ?? DEFAULT_SMART_ROUTER_CONFIG;
  const createCoordinator = () =>
    new FreshContextAdvisoryCoordinator({
      getConfig: () => config,
      isSettingsUsable: () => opts.settingsUsable ?? true,
      dataDir: opts.dataDir,
      homeDir: opts.homeDir,
      ...(opts.transcriptPath !== undefined
        ? { resolveAntigravityTranscriptPath: () => opts.transcriptPath ?? null }
        : {}),
    });

  const coordinator = createCoordinator();
  const completed: PluginTurnOutcome = { kind: "completed" };

  return {
    agentId,
    hookAgent,
    liveAgent,
    paseo,
    rows,
    appended,
    coordinator,
    createCoordinator,
    pushRow,
    setEpoch: (next: string) => {
      currentEpoch = next;
    },
    finishTurn: (turnId: string, outcome: PluginTurnOutcome = completed) =>
      coordinator.onTurnAfter(paseo as never, hookAgent, outcome, turnId),
  };
}

async function readAuditRows(dataDir: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(join(dataDir, FRESH_CONTEXT_AUDIT_FILENAME), "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((ln) => ln.trim().length > 0)
    .map((ln) => JSON.parse(ln) as Record<string, unknown>);
}

describe("policy.freshContextAdvisory settings isolation", () => {
  test("defaults to true, honors explicit boolean, and isolates malformed values to false without failing parse", () => {
    const omitted = tryParseSmartRouterConfig({ policy: {} });
    expect(omitted.ok).toBe(true);
    expect(omitted.config.policy.freshContextAdvisory).toBe(true);

    const disabled = tryParseSmartRouterConfig({ policy: { freshContextAdvisory: false } });
    expect(disabled.ok).toBe(true);
    expect(disabled.config.policy.freshContextAdvisory).toBe(false);

    for (const bad of ["false", "true", null, 123, {}]) {
      const res = tryParseSmartRouterConfig({ policy: { freshContextAdvisory: bad } });
      expect(res.ok).toBe(true);
      expect(res.config.policy.freshContextAdvisory).toBe(false);
    }
  });
});

describe("detectShellDeliverySignals", () => {
  test("detects unconditional git commit and unambiguously attributed gh pr create URLs", () => {
    const commitRes = detectShellDeliverySignals('git -C /workspace/repo add -A && git commit -m "feat: add guard"', {
      exitCode: 0,
      status: "completed",
    });
    expect(commitRes.hasGitCommit).toBe(true);
    expect(commitRes.createdPrKeys).toEqual([]);

    const prRes = detectShellDeliverySignals(
      'gh pr create --title "feat: one" --body "$(cat <<\'EOF\'\nSummary:\n1) Don\'t break quoted heredocs!\nEOF\n)"',
      {
        exitCode: 0,
        status: "completed",
        output: "https://github.com/acme/demo-repo/pull/101\n",
      },
    );
    expect(prRes.hasGitCommit).toBe(false);
    expect(prRes.createdPrKeys).toEqual(["github.com/acme/demo-repo#101"]);

    const viewThenCreate = detectShellDeliverySignals(
      'gh pr view 10 && gh pr create --title "feat: two" --fill',
      {
        exitCode: 0,
        status: "completed",
        output: "https://github.com/acme/demo-repo/pull/10\nhttps://github.com/acme/demo-repo/pull/11\n",
      },
    );
    expect(viewThenCreate.createdPrKeys).toEqual(["github.com/acme/demo-repo#11"]);
  });

  test("rejects conditional branches, ambiguous trailing URL emitters, dry-run flags, mentions, and failed calls", () => {
    const nonDeliveryCmds = [
      'gh pr view 101',
      'gh pr list --state open',
      'gh pr merge 101 --squash --delete-branch',
      'gh pr checks 101',
      'gh pr create --help',
      'gh pr create --web',
      'gh pr view --json url -q .url || gh pr create --fill',
      'grep "gh pr create" server/fresh-context-advisory.ts',
      "rg 'gh pr create' plugins/",
      'echo "gh pr create --fill"',
      `python3 -c 'print("gh pr create https://github.com/acme/demo-repo/pull/101")'`,
      `python3 - <<'EOF'\n# gh pr create\nprint("git commit -m fake")\nEOF`,
      'git status && git diff --stat',
      'git log --grep="git commit" -n 5',
      'git commit --dry-run -m "nope"',
      'git commit --short',
      'git commit --porcelain',
      'git commit --long',
      'git commit --branch',
      'git commit --help',
      'true || git commit -m "never ran"',
    ];
    for (const cmd of nonDeliveryCmds) {
      const res = detectShellDeliverySignals(cmd, {
        exitCode: 0,
        status: "completed",
        output: "https://github.com/acme/demo-repo/pull/101\n",
      });
      expect(res.hasGitCommit).toBe(false);
      expect(res.createdPrKeys).toEqual([]);
    }

    // Create followed by viewing a different PR produces ambiguous URLs -> fail closed.
    expect(
      detectShellDeliverySignals('gh pr create --fill && gh pr view 999', {
        exitCode: 0,
        status: "completed",
        output: "https://github.com/acme/demo-repo/pull/101\nhttps://github.com/acme/demo-repo/pull/999\n",
      }).createdPrKeys,
    ).toEqual([]);

    expect(
      detectShellDeliverySignals('gh pr create --title "retry"', {
        exitCode: 1,
        status: "completed",
        output: "https://github.com/acme/demo-repo/pull/101\n",
      }).createdPrKeys,
    ).toEqual([]);

    expect(
      detectShellDeliverySignals('gh pr create --title "dup"', {
        exitCode: null,
        status: "completed",
        output: 'a pull request for branch "feat/a" into branch "main" already exists:\nhttps://github.com/acme/demo-repo/pull/101\n',
      }).createdPrKeys,
    ).toEqual([]);

    expect(
      detectShellDeliverySignals('gh pr create --title "err"', {
        exitCode: null,
        status: "completed",
        output: "Command exited with code 1\nhttps://github.com/acme/demo-repo/pull/101\n",
      }).createdPrKeys,
    ).toEqual([]);

    expect(
      detectShellDeliverySignals('git commit -m "fail"', {
        exitCode: 1,
        status: "completed",
      }).hasGitCommit,
    ).toBe(false);
  });
});

describe("isFreshContextAdvisoryExcluded", () => {
  test("excludes bots, schedules, helpers, children, verifiers across labels/metadata/prompt, canaries, and opt-outs", () => {
    expect(isFreshContextAdvisoryExcluded({ title: "Implement parser" })).toBe(false);
    expect(isFreshContextAdvisoryExcluded({ metadata: { "personal-assistants.bot-id": "primary" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "paseo-bots.bot": "ops" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ metadata: { "bot-identity.id": "assistant", "bot-identity.role": "resident" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "paseo.schedule-id": "sched-1" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "paseo.schedule-run": "run-1" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ parentAgentId: "parent-1" })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "paseo.parent-agent-id": "parent-1" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "paseo.parent-server-id": "host-a" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ background: true })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ internal: true })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "workflow.role": "verifier" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "workflow.access": "ro" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ metadata: { "workflow.role": "verifier" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ metadata: { "workflow.access": "ro" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ title: "Independent verifier: review diff" })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ firstPromptText: "Read-only code review. Do not edit any files." })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { "workflow.canary": "true" } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ metadata: { [FRESH_CONTEXT_ADVISORY_OPT_OUT_METADATA_KEY]: true } })).toBe(true);
    expect(isFreshContextAdvisoryExcluded({ labels: { [FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY]: "true" } })).toBe(true);
  });
});

describe("extractAntigravitySessionId & scanAntigravityTranscriptForCheckpoints", () => {
  test("extracts safe session IDs and rejects traversal inputs", () => {
    expect(extractAntigravitySessionId({ persistence: { sessionId: "conv-1234-abcd" } })).toBe("conv-1234-abcd");
    expect(
      extractAntigravitySessionId({
        persistence: { sessionId: 'plugin:{"data":{"sessionId":"wrapped-sess-9"}}' },
      }),
    ).toBe("wrapped-sess-9");
    expect(extractAntigravitySessionId({ persistence: { sessionId: "../../etc/passwd" } })).toBeNull();
  });

  test("fails open on missing, corrupt, and symlink-escaping transcripts without throwing", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-scan-"));
    const home = join(root, "home");
    const outside = join(root, "outside");
    await mkdir(home, { recursive: true });
    await mkdir(outside, { recursive: true });
    try {
      expect(await scanAntigravityTranscriptForCheckpoints(join(home, "missing.jsonl"), { homeDir: home })).toBeNull();

      const corrupt = join(home, "corrupt.jsonl");
      await writeFile(corrupt, "{not valid json\n\n{\"type\":\"CHECKPOINT\",\"status\":\"RUNNING\",\"step_index\":5}\n");
      const corruptRes = await scanAntigravityTranscriptForCheckpoints(corrupt, { homeDir: home });
      expect(corruptRes?.lastCheckpointStep).toBe(-1);

      const outsideFile = join(outside, "transcript.jsonl");
      await writeFile(outsideFile, '{"step_index":20,"type":"CHECKPOINT","status":"DONE"}\n');
      const escapeLink = join(home, "escape.jsonl");
      await symlink(outsideFile, escapeLink);
      expect(await scanAntigravityTranscriptForCheckpoints(escapeLink, { homeDir: home })).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("FreshContextAdvisoryCoordinator", () => {
  test("fires one deduplicated post_compaction_edit advisory after Paseo compaction and re-fires on a new epoch", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-paseo-"));
    try {
      const h = makeHarness({ dataDir: dir, homeDir: dir });

      h.pushRow("turn-1", { type: "user_message", text: "Fix parser" });
      h.pushRow("turn-1", {
        type: "tool_call",
        callId: "c1",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/a.ts" },
      });
      await h.finishTurn("turn-1");
      expect(h.appended).toHaveLength(0);

      h.pushRow("turn-2", { type: "compaction", status: "completed", trigger: "auto" });
      await h.finishTurn("turn-2");
      expect(h.appended).toHaveLength(0);

      // Post-compaction read-only, str_replace_editor view, and closeout merge produce zero advisories.
      h.pushRow("turn-3", {
        type: "tool_call",
        callId: "c2",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "git status && gh pr checks 101 && gh pr merge 101 --squash", exitCode: 0, output: "Merged\n" },
      });
      h.pushRow("turn-3", {
        type: "tool_call",
        callId: "c2b",
        name: "str_replace_editor",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { command: "view", path: "/workspace/demo/src/a.ts" }, output: "ok" },
      });
      await h.finishTurn("turn-3");
      expect(h.appended).toHaveLength(0);

      // Post-compaction edit triggers exactly ONE soft advisory.
      h.pushRow("turn-4", {
        type: "tool_call",
        callId: "c3",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/b.ts" },
      });
      await h.finishTurn("turn-4");
      expect(h.appended).toHaveLength(1);
      expect(h.appended[0]).toMatchObject({
        type: "plugin",
        kind: "prompt-guard",
        version: 1,
        data: { hint: expect.any(String) },
      });

      // Subsequent edits in the same epoch do not spam.
      h.pushRow("turn-5", {
        type: "tool_call",
        callId: "c4",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: 'git commit -m "chore: follow-up"', exitCode: 0, output: "[main abc1234] ok\n" },
      });
      await h.finishTurn("turn-5");
      expect(h.appended).toHaveLength(1);

      // Reloaded coordinator stays deduplicated.
      const reloaded = h.createCoordinator();
      h.pushRow("turn-6", {
        type: "tool_call",
        callId: "c5",
        name: "write_file",
        status: "completed",
        error: null,
        detail: { type: "write", filePath: "/workspace/demo/src/c.ts" },
      });
      await reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-6");
      expect(h.appended).toHaveLength(1);

      // Second compaction epoch followed by a git commit emits one new advisory.
      h.pushRow("turn-7", { type: "compaction", status: "completed", trigger: "auto" });
      await reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-7");
      h.pushRow("turn-8", {
        type: "tool_call",
        callId: "c6",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: 'git commit -m "fix: epoch 2"', exitCode: 0, output: "[main def5678] ok\n" },
      });
      await reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-8");
      expect(h.appended).toHaveLength(2);

      const audit = await readAuditRows(dir);
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({
        event: "fresh_context_advisory",
        kind: "post_compaction_edit",
        reasonCode: "post_compaction_edit",
        triggered: true,
        notice: "appended",
      });
      const serialized = JSON.stringify(audit);
      expect(serialized).not.toMatch(/Fix parser|\/workspace\/demo|git commit|Feature implementation|agent-owner-1/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("handles cross-source compaction ordering: preserves post-edit CHECKPOINT and coalesces delayed same-compaction CHECKPOINT", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-cross-"));
    try {
      const transcript = join(dir, "transcript.jsonl");
      // 1) Paseo compaction (Turn 1) -> Turn 2 edit (10:05) -> NEW post-edit CHECKPOINT (step 20, 10:06) -> Turn 3 edit (10:08) MUST fire!
      await writeFile(transcript, "");

      const h = makeHarness({
        id: "agent-cross-1",
        provider: "antigravity",
        persistence: { sessionId: "agy-cross-1" },
        dataDir: dir,
        homeDir: dir,
        transcriptPath: transcript,
      });

      h.pushRow("turn-1", { type: "compaction", status: "completed", trigger: "auto" }, "2027-01-02T10:00:00Z");
      await h.finishTurn("turn-1");
      expect(h.appended).toHaveLength(0);

      // During Turn 2: edit occurs at step 15 (10:05), followed by a NEW CHECKPOINT at step 20 (10:06).
      await writeFile(
        transcript,
        [
          JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-02T10:05:00Z", tool_calls: [{ name: "edit_file", args: { Path: "/workspace/demo/a.ts" } }] }),
          JSON.stringify({ step_index: 16, type: "GENERIC", status: "DONE", created_at: "2027-01-02T10:05:01Z" }),
          JSON.stringify({ step_index: 20, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-02T10:06:00Z" }),
        ].join("\n") + "\n",
      );

      h.pushRow(
        "turn-2",
        {
          type: "tool_call",
          callId: "x1",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/a.ts" },
        },
        "2027-01-02T10:05:00Z",
      );
      await h.finishTurn("turn-2");
      expect(h.appended).toHaveLength(1);
      // Checkpoint 20 happened AFTER turn-2's edit, so watermark must remain a-1!
      expect(h.appended[0]!.id).toMatch(/:a-1$/);

      // Turn 3 edits after checkpoint 20 -> MUST fire a 2nd advisory for checkpoint 20!
      await writeFile(
        transcript,
        (await readFile(transcript, "utf8")) +
          JSON.stringify({ step_index: 25, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-02T10:08:00Z", tool_calls: [{ name: "edit_file", args: { Path: "/workspace/demo/b.ts" } }] }) +
          "\n" +
          JSON.stringify({ step_index: 26, type: "GENERIC", status: "DONE", created_at: "2027-01-02T10:08:01Z" }) +
          "\n",
      );
      h.pushRow(
        "turn-3",
        {
          type: "tool_call",
          callId: "x2",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/b.ts" },
        },
        "2027-01-02T10:08:00Z",
      );
      await h.finishTurn("turn-3");
      expect(h.appended).toHaveLength(2);
      expect(h.appended[1]!.id).toMatch(/:a20$/);

      // 2) Delayed same-compaction CHECKPOINT (created BEFORE turn-2's already-advised edit) must NOT duplicate.
      const delayedTranscript = join(dir, "delayed.jsonl");
      await writeFile(delayedTranscript, "");
      const h2 = makeHarness({
        id: "agent-cross-2",
        provider: "antigravity",
        persistence: { sessionId: "agy-cross-2" },
        dataDir: dir,
        homeDir: dir,
        transcriptPath: delayedTranscript,
      });
      h2.pushRow("turn-1", { type: "compaction", status: "completed", trigger: "auto" }, "2027-01-02T11:00:00Z");
      await h2.finishTurn("turn-1");
      h2.pushRow(
        "turn-2",
        {
          type: "tool_call",
          callId: "y1",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/c.ts" },
        },
        "2027-01-02T11:01:00Z",
      );
      await h2.finishTurn("turn-2");
      expect(h2.appended).toHaveLength(1);

      // Now delayed CHECKPOINT from 11:00:02Z (<= 11:01:00Z advised edit) appears on disk before turn-3!
      await writeFile(
        delayedTranscript,
        [
          JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-02T11:00:02Z" }),
          JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-02T11:02:00Z", tool_calls: [{ name: "edit_file", args: { Path: "/workspace/demo/d.ts" } }] }),
          JSON.stringify({ step_index: 16, type: "GENERIC", status: "DONE", created_at: "2027-01-02T11:02:01Z" }),
        ].join("\n") + "\n",
      );
      h2.pushRow(
        "turn-3",
        {
          type: "tool_call",
          callId: "y2",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/d.ts" },
        },
        "2027-01-02T11:02:00Z",
      );
      await h2.finishTurn("turn-3");
      expect(h2.appended).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("handles adjacent-turn interleaving (hydrated and cold) and long-session reloads (>18 turns) via sanitized persisted state", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-long-"));
    try {
      const transcript = join(dir, "long-agy.jsonl");
      await writeFile(
        transcript,
        [
          JSON.stringify({ step_index: 10, type: "CHECKPOINT", status: "DONE", created_at: "2027-01-02T02:00:00Z" }),
          JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2027-01-02T02:01:00Z", tool_calls: [{ name: "edit_file", args: { Path: "/workspace/demo/a.ts" } }] }),
          JSON.stringify({ step_index: 13, type: "GENERIC", status: "DONE", created_at: "2027-01-02T02:01:01Z" }),
        ].join("\n") + "\n",
      );

      // Small page budget forces multi-page paging.
      const h = makeHarness({
        id: "agent-long-1",
        provider: "antigravity",
        persistence: { sessionId: "agy-long-1" },
        dataDir: dir,
        homeDir: dir,
        transcriptPath: transcript,
        maxEntriesPerPage: 2,
      });

      // Turn 1: initial edit + PR #401 (fires post-compaction advisory for checkpoint 10).
      h.pushRow("turn-1", { type: "user_message", text: "Ship track one" }, "2027-01-02T02:01:00Z");
      h.pushRow(
        "turn-1",
        {
          type: "tool_call",
          callId: "l1",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/a.ts" },
        },
        "2027-01-02T02:01:00Z",
      );
      h.pushRow(
        "turn-1",
        {
          type: "tool_call",
          callId: "l-pr1",
          name: "run_command",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: 'gh pr create --title "PR 401" --fill',
            exitCode: 0,
            output: "https://github.com/acme/demo-repo/pull/401\n",
          },
        },
        "2027-01-02T02:01:05Z",
      );
      await h.finishTurn("turn-1");
      expect(h.appended).toHaveLength(1);

      // Push 20 intervening chat turns (exceeding any finite page window).
      for (let t = 2; t <= 21; t += 1) {
        h.pushRow(`turn-${t}`, { type: "user_message", text: `Follow-up ${t}` });
        h.pushRow(`turn-${t}`, { type: "assistant_message", text: `Reply ${t}` });
        await h.finishTurn(`turn-${t}`);
      }
      expect(h.appended).toHaveLength(1);

      // Reload plugin (fresh coordinator instance): persisted state preserves PR #401 and checkpoint 10!
      const reloaded = h.createCoordinator();
      h.pushRow(
        "turn-22",
        {
          type: "tool_call",
          callId: "l-edit-again",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/b.ts" },
        },
        "2027-01-02T02:30:00Z",
      );
      h.pushRow(
        "turn-22",
        {
          type: "tool_call",
          callId: "l-pr2",
          name: "run_command",
          status: "completed",
          error: null,
          detail: {
            type: "shell",
            command: 'gh pr create --title "PR 402" --fill',
            exitCode: 0,
            output: "https://github.com/acme/demo-repo/pull/402\n",
          },
        },
        "2027-01-02T02:30:05Z",
      );
      await reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-22");
      // Checkpoint 10 does NOT re-fire; 2nd PR (#402) DOES fire!
      expect(h.appended).toHaveLength(2);
      expect(h.appended[1]!.id).toBe("fresh-ctx:multi-pr");

      // Persisted state file contains zero raw agent IDs, repo names, PR numbers, or prompts.
      const stateRaw = await readFile(join(dir, FRESH_CONTEXT_STATE_FILENAME), "utf8");
      expect(stateRaw).not.toMatch(/agent-long-1|acme\/demo-repo|401|402|Ship track one/);

      // Adjacent-turn interleaving: turn-23 (compaction) finishes AFTER turn-24 (edit) is ALREADY on timeline!
      h.pushRow("turn-23", { type: "compaction", status: "completed", trigger: "auto" }, "2027-01-02T02:40:00Z");
      h.pushRow(
        "turn-24",
        {
          type: "tool_call",
          callId: "l-interleave",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/c.ts" },
        },
        "2027-01-02T02:41:00Z",
      );
      await Promise.all([
        reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-23"),
        reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-24"),
      ]);
      expect(h.appended).toHaveLength(3);
      expect(h.appended[2]!.id).toMatch(/^fresh-ctx:post-compaction:p\d+:a10$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("ignores failed /compact turns, unproven CHECKPOINT ordering, read-only first prompts, late opt-outs, and recovers after append failure", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-guards-"));
    try {
      // 1. Failed /compact turn followed by edit -> 0 advisories.
      const hFailCompact = makeHarness({ id: "agent-fail-compact", dataDir: dir, homeDir: dir });
      hFailCompact.pushRow("t1", { type: "user_message", text: "/compact", clientMessageId: "paseo-idle-compact:1" });
      hFailCompact.pushRow("t1", { type: "error", message: "Compaction failed" });
      await hFailCompact.finishTurn("t1");
      hFailCompact.pushRow("t2", {
        type: "tool_call",
        callId: "e1",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/a.ts" },
      });
      await hFailCompact.finishTurn("t2");
      expect(hFailCompact.appended).toHaveLength(0);

      // 2. Unproven CHECKPOINT (no timestamps, no PLANNER_RESPONSE) -> stays silent (zero false positive).
      const bareTranscript = join(dir, "bare.jsonl");
      await writeFile(bareTranscript, '{"step_index":10,"type":"CHECKPOINT","status":"DONE"}\n');
      const hBare = makeHarness({
        id: "agent-bare-cp",
        provider: "antigravity",
        persistence: { sessionId: "agy-bare" },
        dataDir: dir,
        homeDir: dir,
        transcriptPath: bareTranscript,
      });
      hBare.pushRow("t1", {
        type: "tool_call",
        callId: "e2",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/b.ts" },
      });
      await hBare.finishTurn("t1");
      expect(hBare.appended).toHaveLength(0);

      // 3. Read-only dispatch identified only by first prompt text -> excluded.
      const hRoPrompt = makeHarness({ id: "agent-ro-prompt", title: "Audit", dataDir: dir, homeDir: dir });
      hRoPrompt.pushRow("t1", { type: "user_message", text: "Independent verifier. Read-only review; do not edit any files." });
      hRoPrompt.pushRow("t1", { type: "compaction", status: "completed", trigger: "auto" });
      await hRoPrompt.finishTurn("t1");
      hRoPrompt.pushRow("t2", {
        type: "tool_call",
        callId: "e3",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/c.ts" },
      });
      await hRoPrompt.finishTurn("t2");
      expect(hRoPrompt.appended).toHaveLength(0);

      // 4. Opt-out label added mid-evaluation (before append) aborts append cleanly.
      let addedOptOut = false;
      const hLateOptOut = makeHarness({
        id: "agent-late-optout",
        dataDir: dir,
        homeDir: dir,
        onBeforeAppend: () => {
          if (addedOptOut) return;
          if (hLateOptOut.rows.length >= 2) {
            addedOptOut = true;
            hLateOptOut.liveAgent.labels[FRESH_CONTEXT_ADVISORY_OPT_OUT_LABEL_KEY] = "true";
          }
        },
      });
      hLateOptOut.pushRow("t1", { type: "compaction", status: "completed", trigger: "auto" });
      await hLateOptOut.finishTurn("t1");
      hLateOptOut.pushRow("t2", {
        type: "tool_call",
        callId: "e4",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/d.ts" },
      });
      await hLateOptOut.finishTurn("t2");
      expect(hLateOptOut.appended).toHaveLength(0);

      // 5. Failed timeline.append does not permanently suppress recovery on next eligible edit.
      const hRetry = makeHarness({
        id: "agent-append-retry",
        dataDir: dir,
        homeDir: dir,
        failNextAppendCount: 1,
      });
      hRetry.pushRow("t1", { type: "compaction", status: "completed", trigger: "auto" });
      await hRetry.finishTurn("t1");
      hRetry.pushRow("t2", {
        type: "tool_call",
        callId: "e5",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/e.ts" },
      });
      await hRetry.finishTurn("t2");
      expect(hRetry.appended).toHaveLength(0);
      hRetry.pushRow("t3", {
        type: "tool_call",
        callId: "e6",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/f.ts" },
      });
      await hRetry.finishTurn("t3");
      expect(hRetry.appended).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fires one deduplicated multi_pr_hot_session advisory only on 2nd distinct succeeded gh pr create", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-pr-"));
    try {
      const h = makeHarness({ dataDir: dir, homeDir: dir });

      h.pushRow("turn-1", {
        type: "tool_call",
        callId: "p1-fail",
        name: "run_command",
        status: "completed",
        error: null,
        detail: { type: "shell", command: 'gh pr create --title "First PR"', exitCode: 1, output: "GraphQL: error\n" },
      });
      h.pushRow("turn-1", {
        type: "tool_call",
        callId: "p1-ok",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "First PR" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/401\n",
        },
      });
      await h.finishTurn("turn-1");
      expect(h.appended).toHaveLength(0);

      h.pushRow("turn-2", {
        type: "tool_call",
        callId: "p-noise-1",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr view 401 && grep "gh pr create" README.md && python3 -c \'print("gh pr create")\'',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/401\nhttps://github.com/acme/demo-repo/pull/402\n",
        },
      });
      await h.finishTurn("turn-2");
      expect(h.appended).toHaveLength(0);

      h.pushRow("turn-3", {
        type: "tool_call",
        callId: "p2-ok",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "Second independent PR" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/402\n",
        },
      });
      await h.finishTurn("turn-3");
      expect(h.appended).toHaveLength(1);

      h.pushRow("turn-4", {
        type: "tool_call",
        callId: "p3-ok",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "Third PR" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/403\n",
        },
      });
      await h.finishTurn("turn-4");
      expect(h.appended).toHaveLength(1);

      const audit = await readAuditRows(dir);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        event: "fresh_context_advisory",
        kind: "multi_pr_hot_session",
        reasonCode: "multi_pr_hot_session",
        triggered: true,
        notice: "appended",
      });
      expect(JSON.stringify(audit)).not.toMatch(/Second independent PR|acme\/demo-repo|pull\/402|\b402\b|gh pr create/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("suppresses all advisories for resident Bots, schedules, verifiers, policy OFF, and corrupt transcripts", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-fp-"));
    try {
      const corruptTranscript = join(dir, "broken.jsonl");
      await writeFile(corruptTranscript, "{{corrupt\n");

      const cases: Array<Partial<HarnessOptions>> = [
        { metadata: { "personal-assistants.bot-id": "primary" } },
        { labels: { "paseo.schedule-id": "nightly" } },
        { labels: { "workflow.role": "verifier", "workflow.access": "ro" } },
        { metadata: { "workflow.role": "verifier" } },
        { parentAgentId: "owner-top" },
        {
          config: {
            ...DEFAULT_SMART_ROUTER_CONFIG,
            policy: { ...DEFAULT_SMART_ROUTER_CONFIG.policy, freshContextAdvisory: false },
          },
        },
        {
          provider: "antigravity",
          persistence: { sessionId: "agy-corrupt" },
          transcriptPath: corruptTranscript,
        },
      ];

      for (let i = 0; i < cases.length; i += 1) {
        const h = makeHarness({
          id: `agent-fp-${i}`,
          dataDir: dir,
          homeDir: dir,
          ...cases[i],
        });
        if (i < cases.length - 1) {
          h.pushRow("turn-1", { type: "compaction", status: "completed", trigger: "auto" });
          await h.finishTurn("turn-1");
        }
        h.pushRow("turn-2", {
          type: "tool_call",
          callId: "e1",
          name: "edit_file",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/workspace/demo/src/x.ts" },
        });
        await h.finishTurn("turn-2");
        expect(h.appended).toHaveLength(0);
      }

      expect(await readAuditRows(dir)).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("handles mid-turn compaction ordering, validated idle-compact turns, and combined single-banner emission", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "fresh-ctx-edge-"));
    try {
      const h = makeHarness({ dataDir: dir, homeDir: dir });

      h.pushRow("turn-1", {
        type: "tool_call",
        callId: "e-pre",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/pre.ts" },
      });
      h.pushRow("turn-1", {
        type: "tool_call",
        callId: "pr-1",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "PR 1" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/301\n",
        },
      });
      h.pushRow("turn-1", { type: "compaction", status: "completed", trigger: "auto" });
      await h.finishTurn("turn-1");
      expect(h.appended).toHaveLength(0);

      const reloaded = h.createCoordinator();
      h.pushRow("turn-2", {
        type: "tool_call",
        callId: "e-post",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/post.ts" },
      });
      h.pushRow("turn-2", {
        type: "tool_call",
        callId: "pr-2",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "PR 2" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/302\n",
        },
      });
      h.pushRow("turn-2", { type: "compaction", status: "completed", trigger: "auto" });
      await Promise.all([
        reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-2"),
        reloaded.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-2"),
      ]);
      expect(h.appended).toHaveLength(1);
      expect(h.appended[0]!.id).toMatch(/^fresh-ctx:both:p\d+:a-1$/);

      const reloaded2 = h.createCoordinator();
      h.pushRow("turn-3", {
        type: "tool_call",
        callId: "e-epoch-2",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/post2.ts" },
      });
      h.pushRow("turn-3", {
        type: "tool_call",
        callId: "pr-3",
        name: "run_command",
        status: "completed",
        error: null,
        detail: {
          type: "shell",
          command: 'gh pr create --title "PR 3" --fill',
          exitCode: 0,
          output: "https://github.com/acme/demo-repo/pull/303\n",
        },
      });
      await reloaded2.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-3");
      expect(h.appended).toHaveLength(2);
      expect(h.appended[1]!.id).toMatch(/^fresh-ctx:post-compaction:p\d+:a-1$/);

      // Validated idle-compact user message turn (with assistant summary) followed by edit.
      h.pushRow("turn-4", {
        type: "user_message",
        text: "/compact",
        clientMessageId: "paseo-idle-compact:1",
      });
      h.pushRow("turn-4", {
        type: "assistant_message",
        text: "Context compacted.",
      });
      await reloaded2.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-4");
      expect(h.appended).toHaveLength(2);

      h.pushRow("turn-5", {
        type: "tool_call",
        callId: "e-epoch-3",
        name: "edit_file",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: "/workspace/demo/src/post3.ts" },
      });
      await reloaded2.onTurnAfter(h.paseo as never, h.hookAgent, { kind: "completed" }, "turn-5");
      expect(h.appended).toHaveLength(3);

      const audit = await readAuditRows(dir);
      expect(audit.map((r) => r.kind)).toEqual([
        "post_compaction_edit",
        "multi_pr_hot_session",
        "post_compaction_edit",
        "post_compaction_edit",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
