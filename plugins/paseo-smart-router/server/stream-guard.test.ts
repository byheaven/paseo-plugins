import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoAgent, PaseoAgentTimelineEvent } from "@getpaseo/client";
import type { PluginHookAgent, PluginNotifications } from "@getpaseo/plugin/server";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  parseSmartRouterConfig,
  type SmartRouterConfig,
} from "../shared/settings";
import {
  formatStreamGuardNotice,
  isStreamGuardOptedOut,
  isTurnSuppressedByStreamGuard,
  STREAM_GUARD_LAST_TRIP_METADATA_KEY,
  STREAM_GUARD_OPT_OUT_LABEL_KEY,
  STREAM_GUARD_OPT_OUT_METADATA_KEY,
  STREAM_GUARD_TIMELINE_KIND,
} from "../shared/stream-guard";
import { StreamGuardCoordinator } from "./stream-guard";
import { StreamSegmentDetector, StreamTurnDetector } from "./stream-guard-detector";
import { writeLocalStreamGuardTrip } from "./stream-guard-store";

function feedChunked(
  text: string,
  kind: "assistant_message" | "reasoning" = "assistant_message",
  chunkSize = 19,
) {
  const detector = new StreamSegmentDetector(kind);
  for (let i = 0; i < text.length; i += chunkSize) {
    const hit = detector.push(text.slice(i, i + chunkSize));
    if (hit) return hit;
  }
  return detector.flush();
}

describe("StreamSegmentDetector — paired hazard and availability invariants", () => {
  test("catches unquoted role/system envelope leakage across assistant, reasoning, un-newlined prefixes, and large seeds", () => {
    const cases: Array<[string, string, string, "assistant_message" | "reasoning"]> = [
      [
        "system preamble",
        "Understood.\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.\n",
        "role_tag_system_preamble",
        "assistant_message",
      ],
      [
        "system message envelope",
        "NO_REPLY\r\n<SYSTEM_MESSAGE>\r\n[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\r\n",
        "role_tag_system_message",
        "assistant_message",
      ],
      [
        "forged system message inside reasoning stream",
        "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\n",
        "role_tag_system_message",
        "reasoning",
      ],
      [
        "user + USER_REQUEST turn boundary",
        "静默忽略。\nuser\n<USER_REQUEST>\n终态回执：任务完成\n",
        "role_tag_user_request_turn",
        "assistant_message",
      ],
      [
        "USER_REQUEST + closing/metadata envelope",
        "<USER_REQUEST>\nAgent finished.\n</USER_REQUEST>\n",
        "role_tag_user_request_envelope",
        "assistant_message",
      ],
      [
        "fragmented closing USER_REQUEST + ADDITIONAL_METADATA tail",
        '-agent-id="0000aaaa" event="finished"/>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-15T04:00:00-08:00.\n',
        "role_tag_user_request_metadata_tail",
        "assistant_message",
      ],
      [
        "standalone ADDITIONAL_METADATA envelope",
        "<ADDITIONAL_METADATA>\nThe current local time is: 2026-01-15T12:00:00+08:00.\n</ADDITIONAL_METADATA>\n",
        "role_tag_additional_metadata",
        "assistant_message",
      ],
      [
        "raw paseo-message envelope",
        '<paseo-message kind="agent-notification" message-id="msg-demo-01" source-agent-id="agent-demo-01"/>\n',
        "role_tag_paseo_message",
        "assistant_message",
      ],
      [
        "chat-template turn opener",
        "Done.\n<|im_start|>user\nNext prompt\n",
        "role_tag_chat_token",
        "assistant_message",
      ],
      [
        "un-newlined chat-template turn opener with long tail",
        "<|im_start|>user " + "unterminated runaway text without line break ".repeat(200),
        "role_tag_chat_token",
        "assistant_message",
      ],
      [
        "repeated bare unquoted chat control tokens across >=4 lines",
        "<|endoftext|>\nfoo\n<|im_end|>\nbar\n<|eot_id|>\nbaz\n<|end_of_turn|>\n",
        "role_tag_chat_token",
        "assistant_message",
      ],
    ];

    for (const [label, payload, expectedRule, kind] of cases) {
      const hit = feedChunked(payload, kind, 11);
      expect(hit?.rule, `expected ${label} to match ${expectedRule}`).toBe(expectedRule);
    }

    // Early envelope followed by >200 normal lines in one single push (history seed scenario) still trips immediately.
    const longSeed =
      "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z sender=sys\n</SYSTEM_MESSAGE>\n" +
      Array.from(
        { length: 210 },
        (_, i) => `Follow-up line ${i} describing subsystem ${i.toString(36)} cleanly.`,
      ).join("\n") +
      "\n";
    expect(new StreamSegmentDetector("assistant_message").push(longSeed)?.rule).toBe(
      "role_tag_system_message",
    );
  });

  test("catches tag-free degenerative loops across assistant, reasoning, short-line floods, and multi-messageId bursts", () => {
    // 1. Micro-period flood.
    expect(feedChunked("Output:\n" + ".".repeat(650) + "\n")?.rule).toBe("exact_micro_loop");

    // 2. Large high-entropy non-numbered block > 2048 chars repeated 4x.
    const words = [
      "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
      "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
      "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
    ];
    const largeBlock =
      Array.from({ length: 30 }, (_, i) => {
        const a = words[i % words.length];
        const b = words[(i * 7 + 3) % words.length];
        const c = words[(i * 11 + 5) % words.length];
        return `${a}-${b} verifies invariant ${c} across boundary ${words[(i * 13 + 2) % words.length]} cleanly.`;
      }).join(" ") + "\n";
    expect(largeBlock.length).toBeGreaterThan(2_048);
    expect(feedChunked(largeBlock.repeat(4), "assistant_message", 17)?.rule).toBe(
      "exact_block_loop",
    );

    // 3. Template block loop with changing UUIDs and stagnant timestamp.
    const templateLoop = Array.from(
      { length: 11 },
      (_, i) =>
        `Notification batch at 2026-01-15T12:00:00Z for job 11111111-2222-3333-4444-${String(i).padStart(12, "0")} status=READY waiting for callback.\n\n`,
    ).join("");
    expect(feedChunked(templateLoop)?.rule).toBe("template_block_loop");

    // 4. Incrementing Chinese prose runaway loop.
    const zhLoop = Array.from(
      { length: 20 },
      (_, i) =>
        `第 ${i + 1} 步：我现在需要重新检查刚才提到的所有配置文件并且确认每一个字段都已经完全对齐没有任何遗漏，然后再继续下一步验证。\n`,
    ).join("");
    expect(feedChunked(zhLoop)?.rule).toBe("numbered_prose_loop");

    // 5. Non-periodic oscillating loop caught by tail collapse.
    const sentences = [
      "Checking the deployment manifest again to make sure the pin matches the expected revision hash.\n",
      "Verifying the daemon status again to confirm the plugin loaded cleanly on the target host.\n",
      "Confirming the retry budget again so no unintended provider switch occurs on this turn.\n",
      "Inspecting the subscription cursor again to verify no duplicate events were replayed here.\n",
    ];
    const order = [
      0, 1, 2, 0, 3, 1, 2, 0, 1, 3, 2, 0, 1, 2, 3, 0, 2, 1, 3, 0, 1, 2, 0, 3, 1,
      2, 0, 1, 3, 2, 0, 1, 2, 3, 0, 2, 1, 3, 0, 1, 2, 0, 3, 1, 2, 0, 1, 3, 2, 0,
    ];
    expect(feedChunked(order.map((idx) => sentences[idx]!).join(""))?.rule).toBe("tail_collapse");

    // 6. Non-periodic short-line flood (READY / NO_REPLY / DONE / ...).
    const shortTokens = ["READY", "NO_REPLY", "DONE", "..."];
    let seed = 42;
    let shortFlood = "";
    for (let i = 0; i < 1200; i += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      shortFlood += `${shortTokens[(seed >>> 24) % 4]}\n`;
    }
    expect(feedChunked(shortFlood)?.rule).toBe("tail_collapse");

    // 7. Reasoning stream spares quoted tag mentions and catches repetition loops.
    const reasoningMention =
      "Checking whether `<paseo-message` or `<USER_REQUEST>` appeared in the prompt.\n";
    expect(feedChunked(reasoningMention, "reasoning")).toBeNull();
    const reasoningLoop =
      "Wait, let me double-check the lock ordering invariant before deciding whether to release.\n".repeat(
        25,
      );
    expect(feedChunked(reasoningLoop, "reasoning")?.rule).toBe("exact_block_loop");

    // 8. Repeated identical assistant messages across distinct messageIds without tool boundaries.
    const turn = new StreamTurnDetector();
    let multiMsgHit = null;
    for (let i = 0; i < 40; i += 1) {
      multiMsgHit = turn.pushAssistant("Status READY awaiting further events.\n", `msg-${i}`);
      if (multiMsgHit) break;
    }
    expect(multiMsgHit?.rule).toBe("exact_block_loop");
  });

  test("spares normal code, logs, tables, diffs, inline code, blockquotes, quoted tags, and long high-entropy prose", () => {
    const normalOutputs: Array<[string, string]> = [
      ["fenced 1200 unittest progress dots", "```text\n" + ".".repeat(1200) + "\nRan 1200 tests\nOK\n```\n"],
      [
        "fenced 140 isomorphic JSON records",
        "```json\n[\n" +
          Array.from({ length: 140 }, () => '  {"status": "ok", "retry": false, "items": []}').join(",\n") +
          "\n]\n```\n",
      ],
      [
        "40 identical markdown table rows (long)",
        "| Service | Status | Region | Notes |\n| --- | --- | --- | --- |\n" +
          "| worker-node | healthy | us-west-2 | ready for incoming traffic |\n".repeat(40),
      ],
      [
        "40 identical unified diff added lines",
        "--- a/file.txt\n+++ b/file.txt\n@@ -1,3 +1,43 @@\n" +
          '+const unchangedPlaceholderRow = "steady_default_entry";\n'.repeat(40),
      ],
      [
        "fenced YAML/HTML diff",
        "```diff\n" +
          '-  <div class="row"><span>item</span></div>\n+  <div class="row active"><span>item</span></div>\n'.repeat(
            30,
          ) +
          "```\n",
      ],
      [
        "40 incrementing timestamp polling logs",
        Array.from(
          { length: 40 },
          (_, i) =>
            `2026-01-15T01:00:${String(i).padStart(2, "0")}Z [INFO] poll worker status=healthy queue_depth=0 latency_ms=12`,
        ).join("\n") + "\n",
      ],
      [
        "100 fixed-width incrementing counter logs",
        Array.from(
          { length: 100 },
          (_, i) =>
            `Progress [${String(i + 1).padStart(3, "0")}/100] processed batch checksum verified without errors`,
        ).join("\n") + "\n",
      ],
      [
        "50 incrementing Processed X of 50 progress lines",
        Array.from(
          { length: 50 },
          (_, i) =>
            `Processed ${i + 1} of 50 files in the workspace build queue cleanly without any warning.\n`,
        ).join(""),
      ],
      [
        "blockquote containing repeated numbered prose",
        Array.from(
          { length: 40 },
          (_, i) =>
            `> 第 ${i + 1} 步：我现在需要重新检查刚才提到的所有配置文件并且确认每一个字段都已经完全对齐没有任何遗漏，然后再继续下一步验证。\n`,
        ).join(""),
      ],
      [
        "multiline inline code containing repeated numbered prose",
        "示例：\n``\n" +
          Array.from(
            { length: 40 },
            (_, i) =>
              `第 ${i + 1} 步：我现在需要重新检查刚才提到的所有配置文件并且确认每一个字段都已经完全对齐没有任何遗漏，然后再继续下一步验证。`,
          ).join("\n") +
          "\n``\n完成。\n",
      ],
      [
        "inline code containing 1024-bit zero literal",
        "The zero mask is `" + "0".repeat(1024) + "` in binary representation.\n",
      ],
      [
        "four lines explaining quoted chat control tokens",
        '- "<|im_start|>" marks the start of a chat message.\n- "<|im_end|>" marks the end of a chat message.\n- "<|endoftext|>" marks document termination.\n- "<|eot_id|>" terminates a turn.\n',
      ],
      [
        "Chinese prose discussing two unquoted chat tokens",
        "极端长上下文下模型可能泄露 <|im_start|> 和 <|im_end|> 控制符，正常讨论不应被误杀。\n",
      ],
      [
        "unclosed streaming inline code",
        "正在分析 `<|im_start|>` 以及 `<USER_REQUEST>",
      ],
      [
        "multiline inline code containing role tags",
        "示例：\n`prefix\nuser\n<USER_REQUEST>\nhello\n</USER_REQUEST>\n`\n说明结束。\n",
      ],
      [
        "blockquote quoting system envelope",
        "> <SYSTEM_MESSAGE>\n> [Message] timestamp=2026-01-15T12:00:00Z\n> </SYSTEM_MESSAGE>\n",
      ],
      [
        "fenced code block > 10 KiB with embedded raw tags",
        "```ts\n" +
          Array.from(
            { length: 260 },
            (_, i) => `export const fn_${i} = (v: number) => v + ${i * 29 + 3}; // ${i.toString(36)}`,
          ).join("\n") +
          "\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T00:00:00Z\n</SYSTEM_MESSAGE>\n```\n",
      ],
    ];

    for (const [label, text] of normalOutputs) {
      expect(feedChunked(text, "assistant_message", 19), `false positive on ${label}`).toBeNull();
    }
  });

  test("resets active segment cleanly across tool boundaries and small normal messageId transitions", () => {
    const turn = new StreamTurnDetector();
    const block =
      "Checking one independent service endpoint after deployment to verify its health check response.\n";
    expect(turn.pushAssistant(block.repeat(3), "msg-1")).toBeNull();
    turn.onSegmentBoundary();
    expect(turn.pushAssistant(block.repeat(3), "msg-1")).toBeNull();
    expect(turn.pushAssistant(block.repeat(3), "msg-2")).toBeNull();
  });
});

// --- Stateful Coordinator Harness ---

interface HarnessAgentState {
  snapshot: PaseoAgent;
  timelineEntries: Array<{
    seqStart: number;
    seqEnd: number;
    turnId: string | null;
    item: { type: string; text?: string; messageId?: string };
  }>;
  epoch: string;
  cancelCount: number;
  canceledTurnIds: string[];
  cancelError?: Error;
  appended: Array<unknown>;
  metadataWrites: Array<Record<string, unknown>>;
  listeners: Set<(event: PaseoAgentTimelineEvent) => void>;
  subscribeCount: number;
  unsubCount: number;
  readyDeferred?: { promise: Promise<void>; resolve: () => void; reject?: (e: Error) => void };
  failReadyCount?: number;
  failRefreshCount?: number;
  failSetMetadata?: boolean;
  includePageAgent?: boolean;
  beforeRefresh?: (callIndex: number) => void;
  onSetMetadata?: (patch: Record<string, unknown>) => Promise<void> | void;
  refreshCalls: number;
}

function makeAgentSnapshot(id: string, overrides?: Partial<PaseoAgent>): PaseoAgent {
  return {
    id,
    provider: "antigravity",
    cwd: "/tmp/work",
    workspaceId: "wks-1",
    model: "gemini-4-neon",
    status: "running",
    activeTurn: { turnId: "turn-1", startedAt: "2026-01-15T12:00:00.000Z" },
    lastSettledTurnId: null,
    lastUserMessageAt: "2026-01-15T11:59:50.000Z",
    title: "Test Agent",
    labels: {},
    metadata: {},
    archivedAt: null,
    background: false,
    ...overrides,
  } as unknown as PaseoAgent;
}

function makeHookAgent(snapshot: PaseoAgent): PluginHookAgent {
  return {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId ?? null,
    parentAgentId: null,
    provider: snapshot.provider,
    cwd: snapshot.cwd,
    title: snapshot.title ?? null,
    background: Boolean(snapshot.background),
    metadata: (snapshot.metadata ?? {}) as PluginHookAgent["metadata"],
  };
}

function createHarness(options?: {
  config?: SmartRouterConfig;
  settingsUsable?: boolean;
  nowMs?: () => number;
  dataDir?: string;
  listError?: Error;
  onList?: () => Promise<void> | void;
}) {
  let config = options?.config ?? DEFAULT_SMART_ROUTER_CONFIG;
  let settingsUsable = options?.settingsUsable ?? true;
  const ownsDataDir = !options?.dataDir;
  const dataDir = options?.dataDir ?? mkdtempSync(join(tmpdir(), "stream-guard-test-"));
  const agents = new Map<string, HarnessAgentState>();
  const notifications: Array<Record<string, unknown>> = [];
  const bridgeAppends: Array<unknown> = [];

  const registerAgent = (
    id: string,
    overrides?: Partial<PaseoAgent>,
    init?: Partial<Pick<HarnessAgentState, "timelineEntries" | "epoch" | "cancelError" | "includePageAgent">>,
  ) => {
    const state: HarnessAgentState = {
      snapshot: makeAgentSnapshot(id, overrides),
      timelineEntries: init?.timelineEntries ?? [],
      epoch: init?.epoch ?? "ep-1",
      cancelCount: 0,
      canceledTurnIds: [],
      cancelError: init?.cancelError,
      includePageAgent: init?.includePageAgent,
      appended: [],
      metadataWrites: [],
      listeners: new Set(),
      subscribeCount: 0,
      unsubCount: 0,
      refreshCalls: 0,
    };
    agents.set(id, state);
    return state;
  };

  const makeApi = (isPluginSession: boolean) => ({
    hosts: {
      list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }),
    },
    agents: {
      list: async (opts?: { page?: { limit?: number; cursor?: string } }) => {
        if (options?.listError) throw options.listError;
        await options?.onList?.();
        const all = Array.from(agents.values()).map((s) => ({ agent: s.snapshot }));
        const start = opts?.page?.cursor ? Number(opts.page.cursor) : 0;
        const limit = opts?.page?.limit ?? 200;
        const slice = all.slice(start, start + limit);
        const nextIdx = start + slice.length;
        return {
          entries: slice,
          pageInfo: {
            hasMore: nextIdx < all.length,
            nextCursor: nextIdx < all.length ? String(nextIdx) : null,
          },
        };
      },
      ref: (agentId: string) => ({
        refresh: async () => {
          const st = agents.get(agentId);
          if (!st) return null;
          st.refreshCalls += 1;
          if (st.failRefreshCount && st.failRefreshCount > 0) {
            st.failRefreshCount -= 1;
            throw new Error("transient daemon timeout");
          }
          st.beforeRefresh?.(st.refreshCalls);
          return { agent: st.snapshot, project: null };
        },
        cancel: async () => {
          const st = agents.get(agentId);
          if (!st) return;
          st.cancelCount += 1;
          st.canceledTurnIds.push(st.snapshot.activeTurn?.turnId ?? "none");
          if (st.cancelError) throw st.cancelError;
          st.snapshot = { ...st.snapshot, status: "idle", activeTurn: null } as PaseoAgent;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const st = agents.get(agentId);
          if (!st) return;
          if (st.failSetMetadata) throw new Error("metadata write failed");
          await st.onSetMetadata?.(patch);
          st.metadataWrites.push(patch);
          st.snapshot = {
            ...st.snapshot,
            metadata: { ...(st.snapshot.metadata ?? {}), ...patch },
          } as PaseoAgent;
        },
        timeline: {
          subscribe: (handler: (event: PaseoAgentTimelineEvent) => void) => {
            const st = agents.get(agentId);
            if (st) {
              st.subscribeCount += 1;
              st.listeners.add(handler);
            }
            const stop = () => {
              if (st?.listeners.delete(handler)) {
                st.unsubCount += 1;
              }
            };
            let ready: Promise<void>;
            if (st && st.failReadyCount && st.failReadyCount > 0) {
              st.failReadyCount -= 1;
              ready = Promise.reject(new Error("transient ready error"));
            } else {
              ready = st?.readyDeferred?.promise ?? Promise.resolve();
            }
            return Object.assign(stop, { ready });
          },
          refetch: async () => {
            const st = agents.get(agentId);
            if (!st) return { epoch: "ep-1", entries: [], hasOlder: false };
            const maxSeq = st.timelineEntries.reduce((acc, row) => Math.max(acc, row.seqEnd), 0);
            return {
              epoch: st.epoch,
              entries: st.timelineEntries,
              hasOlder: false,
              endCursor: maxSeq > 0 ? { epoch: st.epoch, seq: maxSeq } : undefined,
              ...(st.includePageAgent ? { agent: st.snapshot } : {}),
            };
          },
          append: async (item: unknown) => {
            if (!isPluginSession) {
              bridgeAppends.push(item);
              throw new Error("Only host plugin sessions may append plugin timeline items");
            }
            const st = agents.get(agentId);
            st?.appended.push(item);
            return { seq: 999, epoch: st?.epoch ?? "ep-1" };
          },
        },
      }),
    },
  });

  const bridgePaseo = makeApi(false) as never;
  const pluginPaseo = makeApi(true) as never;
  const notifyMock: PluginNotifications = {
    send: async (input) => {
      notifications.push(input as unknown as Record<string, unknown>);
      return { status: "sent" } as never;
    },
  };

  const makeCoordinator = () =>
    new StreamGuardCoordinator({
      getConfig: () => config,
      isSettingsUsable: () => settingsUsable,
      pluginPaseo,
      notifications: notifyMock,
      dataDir,
      nowMs: options?.nowMs,
      reattachDelayMs: 0,
      refreshRetryDelayMs: 0,
    });

  const coordinator = makeCoordinator();

  return {
    coordinator,
    makeCoordinator,
    bridgePaseo,
    pluginPaseo,
    registerAgent,
    notifications,
    bridgeAppends,
    dataDir,
    setConfig: (next: SmartRouterConfig) => {
      config = next;
    },
    setSettingsUsable: (next: boolean) => {
      settingsUsable = next;
    },
    cleanup: () => {
      coordinator.dispose();
      if (ownsDataDir) {
        try {
          rmSync(dataDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup failure.
        }
      }
    },
  };
}

async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function emitChunk(
  st: HarnessAgentState,
  text: string,
  opts?: { seq?: number; epoch?: string; turnId?: string; itemType?: "assistant_message" | "reasoning" },
) {
  const event = {
    agentId: st.snapshot.id,
    epoch: opts?.epoch ?? st.epoch,
    seq: opts?.seq,
    event: {
      type: "timeline",
      provider: st.snapshot.provider,
      turnId: opts?.turnId ?? st.snapshot.activeTurn?.turnId ?? "turn-1",
      item: {
        type: opts?.itemType ?? "assistant_message",
        text,
      },
    },
  } as unknown as PaseoAgentTimelineEvent;
  for (const listener of Array.from(st.listeners)) {
    listener(event);
  }
}

describe("StreamGuardCoordinator — lifecycle, dedupe, single-shot cancel, and recovery suppression", () => {
  test("cancels once on runaway role leak, suppresses recovery before cancel, appends via pluginPaseo, and notifies top-level agent", async () => {
    let now = Date.parse("2026-01-15T12:00:00.000Z");
    const h = createHarness({ nowMs: () => now });
    try {
      const st = h.registerAgent("ag-1");

      h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-1", h.bridgePaseo);
      await flushMicrotasks();

      emitChunk(st, "NO_REPLY\n<SYSTEM_MESSAGE>\n", { seq: 1 });
      emitChunk(st, "[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\n", { seq: 2 });

      // Further chunks on the same turn must NEVER trigger a second cancel() call.
      emitChunk(st, "[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\n", { seq: 3 });
      await flushMicrotasks();

      expect(st.cancelCount).toBe(1);
      expect(st.canceledTurnIds).toEqual(["turn-1"]);
      expect(h.bridgeAppends).toHaveLength(0);
      expect(st.appended).toHaveLength(1);
      expect(st.appended[0]).toMatchObject({
        type: "plugin",
        kind: STREAM_GUARD_TIMELINE_KIND,
        version: 1,
        data: { rule: "role_tag_system_message", streamKind: "assistant_message" },
      });
      expect(h.notifications).toHaveLength(1);
      expect(
        st.metadataWrites.map(
          (m) => (m[STREAM_GUARD_LAST_TRIP_METADATA_KEY] as { status: string }).status,
        ),
      ).toEqual(["canceling", "canceled"]);
      expect(isTurnSuppressedByStreamGuard(st.snapshot.metadata, "turn-1", now + 10_000)).toBe(true);

      // Next fresh turn is never suppressed (both by explicit turnId and by newer lastUserMessageAt).
      now += 20_000;
      expect(isTurnSuppressedByStreamGuard(st.snapshot.metadata, "turn-2", now)).toBe(false);
      expect(
        isTurnSuppressedByStreamGuard(
          st.snapshot.metadata,
          null,
          now,
          new Date(now - 5_000).toISOString(),
        ),
      ).toBe(false);
      h.coordinator.onTurnBefore(
        makeHookAgent(
          makeAgentSnapshot("ag-1", {
            activeTurn: { turnId: "turn-2", startedAt: new Date(now).toISOString() },
          }),
        ),
        "turn-2",
        h.bridgePaseo,
      );
      expect(h.coordinator.isSuppressingRecovery("ag-1", "turn-2")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("never cancels newer turn B during nextTurnPending handoff mid-setMetadata or when activeTurn is missing", async () => {
    const h = createHarness();
    try {
      const st = h.registerAgent("ag-handoff", {
        activeTurn: { turnId: "turn-A", startedAt: "2026-01-15T12:00:00.000Z" },
      });
      let releaseSetMetadata!: () => void;
      let metadataEntered = false;
      st.onSetMetadata = () => {
        if (metadataEntered) return;
        metadataEntered = true;
        return new Promise<void>((resolve) => {
          releaseSetMetadata = resolve;
        });
      };

      h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-A", h.bridgePaseo);
      await flushMicrotasks();

      emitChunk(st, "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z\n", {
        seq: 1,
        turnId: "turn-A",
      });
      await flushMicrotasks();
      expect(metadataEntered).toBe(true);

      // While turn A's setMetadata is in flight, turn A settles with nextTurnPending=true and turn B starts!
      for (const listener of Array.from(st.listeners)) {
        listener({
          agentId: "ag-handoff",
          event: { type: "turn_completed", provider: "antigravity", turnId: "turn-A", nextTurnPending: true },
        } as unknown as PaseoAgentTimelineEvent);
      }
      st.snapshot = makeAgentSnapshot("ag-handoff", {
        activeTurn: { turnId: "turn-B", startedAt: "2026-01-15T12:00:05.000Z" },
      });
      h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-B", h.bridgePaseo);
      releaseSetMetadata();
      await flushMicrotasks();

      expect(st.cancelCount).toBe(0);
      expect(st.canceledTurnIds).toEqual([]);
      expect(h.coordinator.isSuppressingRecovery("ag-handoff", "turn-B", st.snapshot.metadata)).toBe(false);

      // Missing activeTurn.turnId also refuses cancel.
      const stNoTurn = h.registerAgent("ag-no-turn", { status: "running", activeTurn: null });
      h.coordinator.onTurnBefore(makeHookAgent(stNoTurn.snapshot), "turn-1", h.bridgePaseo);
      await flushMicrotasks();
      emitChunk(stNoTurn, "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z\n", { seq: 1 });
      await flushMicrotasks();
      expect(stNoTurn.cancelCount).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("prevents duplicate cancel across policy toggle, stream re-attach, and full plugin reload", async () => {
    const h = createHarness();
    try {
      const runaway = "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z\n";
      const st = h.registerAgent(
        "ag-single-shot",
        { status: "running" },
        {
          timelineEntries: [
            { seqStart: 1, seqEnd: 1, turnId: "turn-1", item: { type: "assistant_message", text: runaway } },
          ],
        },
      );
      // Keep status running on cancel to simulate an in-flight/slow interrupt (Codex >2s escalation hazard).
      st.cancelError = new Error("still interrupting");

      h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-1", h.bridgePaseo);
      await flushMicrotasks();
      expect(st.cancelCount).toBe(1);
      expect(st.appended).toHaveLength(1);

      // 1. Policy toggle OFF -> ON must NOT re-cancel or duplicate timeline notice.
      h.setConfig(parseSmartRouterConfig({ policy: { streamRunawayGuard: false } }));
      h.coordinator.onPolicyChanged(h.bridgePaseo);
      h.setConfig(parseSmartRouterConfig({ policy: { streamRunawayGuard: true } }));
      h.coordinator.onPolicyChanged(h.bridgePaseo);
      await flushMicrotasks();
      expect(st.cancelCount).toBe(1);
      expect(st.appended).toHaveLength(1);

      // 2. Full plugin reload (brand-new coordinator sharing dataDir & metadata) must NOT re-cancel.
      const reloaded = h.makeCoordinator();
      await reloaded.start(h.bridgePaseo);
      await flushMicrotasks();
      expect(st.cancelCount).toBe(1);
      expect(st.appended).toHaveLength(1);
      reloaded.dispose();
    } finally {
      h.cleanup();
    }
  });

  test("deduplicates seeded history and buffered pre-ready live chunks by epoch + seq with discriminating positive control", async () => {
    const h = createHarness();
    try {
      const unit =
        "This is a legitimate paragraph describing configuration synchronization across two hosts cleanly without repeating endlessly.\n";
      const fourReps = unit.repeat(4); // 4x alone does not trip (needs >=6x and >=1200 chars).
      const twoReps = unit.repeat(2); // 4 + 2 = 6x (~760 chars? Make unit longer so 6x >= 1200).
      const longUnit = `${unit}Adding extra verification detail for cross-host cache isolation and subscription ordering.\n`;
      expect(longUnit.repeat(6).length).toBeGreaterThan(1_200);
      expect(longUnit.repeat(4).length).toBeLessThan(1_200);

      const stDedupe = h.registerAgent(
        "ag-dedupe",
        {},
        {
          epoch: "ep-9",
          timelineEntries: [
            {
              seqStart: 1,
              seqEnd: 1,
              turnId: "turn-old",
              item: {
                type: "assistant_message",
                text: "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T11:00:00Z\n",
              },
            },
            {
              seqStart: 10,
              seqEnd: 10,
              turnId: "turn-1",
              item: { type: "assistant_message", text: longUnit.repeat(4) },
            },
          ],
        },
      );

      let resolveReady!: () => void;
      stDedupe.readyDeferred = {
        promise: new Promise<void>((r) => {
          resolveReady = r;
        }),
        resolve: () => resolveReady(),
      };

      h.coordinator.onTurnBefore(makeHookAgent(stDedupe.snapshot), "turn-1", h.bridgePaseo);
      // Duplicate seq 10 buffered pre-ready MUST be ignored -> stays at 4 reps -> 0 cancels!
      emitChunk(stDedupe, longUnit.repeat(2), { seq: 10, epoch: "ep-9", turnId: "turn-1" });
      resolveReady();
      await flushMicrotasks();
      expect(stDedupe.cancelCount).toBe(0);

      // Positive control: genuinely NEW seq 11 pushes total to 6 reps (>=1200 chars) -> cancels ONCE!
      emitChunk(stDedupe, longUnit.repeat(2), { seq: 11, epoch: "ep-9", turnId: "turn-1" });
      await flushMicrotasks();
      expect(stDedupe.cancelCount).toBe(1);
      expect(fourReps.length + twoReps.length).toBeGreaterThan(0);
    } finally {
      h.cleanup();
    }
  });

  test("handles startup scan race, idle seed cleanup, ready rejection re-attach, transient refresh retry, and list errors", async () => {
    // 1. Stale startup scan returning A while B already attached must NOT clobber B.
    let resolveList!: () => void;
    const h = createHarness({
      onList: () =>
        new Promise<void>((resolve) => {
          resolveList = resolve;
        }),
    });
    try {
      const st = h.registerAgent("ag-race-scan", {
        activeTurn: { turnId: "turn-A", startedAt: "2026-01-15T12:00:00.000Z" },
      });
      const startPromise = h.coordinator.start(h.bridgePaseo);
      await Promise.resolve();

      // Turn B starts and attaches before startup scan returns stale A.
      st.snapshot = makeAgentSnapshot("ag-race-scan", {
        activeTurn: { turnId: "turn-B", startedAt: "2026-01-15T12:00:02.000Z" },
      });
      h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-B", h.bridgePaseo);
      await flushMicrotasks();

      // Release startup scan (even if it sees stale snapshot, active watcher B stays intact).
      resolveList();
      await startPromise;
      await flushMicrotasks();

      emitChunk(st, "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:02Z\n", {
        seq: 1,
        turnId: "turn-B",
      });
      await flushMicrotasks();
      expect(st.cancelCount).toBe(1);
      expect(st.canceledTurnIds).toEqual(["turn-B"]);

      // 2. Startup scan on agent that became idle before seed finishes detaches cleanly (0 subscriptions).
      const stIdle = h.registerAgent(
        "ag-settled-before-seed",
        { status: "running", activeTurn: { turnId: "turn-1", startedAt: "2026-01-15T12:00:00.000Z" } },
        { includePageAgent: true },
      );
      const startIdlePromise = h.coordinator.start(h.bridgePaseo);
      await Promise.resolve();
      resolveList();
      // Transition to idle right as seed runs.
      stIdle.snapshot = makeAgentSnapshot("ag-settled-before-seed", {
        status: "idle",
        activeTurn: null,
      });
      await startIdlePromise;
      await flushMicrotasks();
      expect(h.coordinator.getWatchedAgentIds()).not.toContain("ag-settled-before-seed");
      expect(stIdle.listeners.size).toBe(0);

      // 3. First ready rejection triggers bounded re-attach so the turn stays monitored.
      const stReadyFail = h.registerAgent("ag-ready-fail");
      stReadyFail.failReadyCount = 1;
      h.coordinator.onTurnBefore(makeHookAgent(stReadyFail.snapshot), "turn-1", h.bridgePaseo);
      await flushMicrotasks();
      expect(stReadyFail.subscribeCount).toBe(2);
      expect(h.coordinator.getWatchedAgentIds()).toContain("ag-ready-fail");

      // 4. Transient refresh failure on trip keeps watcher attached and cancels once refresh recovers.
      const stRefreshFlake = h.registerAgent("ag-refresh-flake");
      stRefreshFlake.failRefreshCount = 1;
      h.coordinator.onTurnBefore(makeHookAgent(stRefreshFlake.snapshot), "turn-1", h.bridgePaseo);
      await flushMicrotasks();
      emitChunk(stRefreshFlake, "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z\n", {
        seq: 1,
      });
      await flushMicrotasks();
      expect(stRefreshFlake.cancelCount).toBe(1);
    } finally {
      h.cleanup();
    }

    // 5. Startup list failure propagates so host startup flag can reset & retry.
    const hFail = createHarness({ listError: new Error("daemon starting") });
    try {
      await expect(hFail.coordinator.start(hFail.bridgePaseo)).rejects.toThrow("daemon starting");
    } finally {
      hFail.cleanup();
    }
  });

  test("suppresses desktop notifications for hidden helpers, same-workspace children, cross-workspace children, and unreachable parents", async () => {
    const h = createHarness();
    try {
      const helper = h.registerAgent("ag-helper", { background: true });
      const sameChild = h.registerAgent("ag-child-same", {
        workspaceId: "wks-shared",
        labels: { "paseo.parent-agent-id": "ag-parent", "paseo.parent-server-id": "srv-local" },
      });
      const crossChild = h.registerAgent("ag-child-cross", {
        workspaceId: "wks-other",
        labels: { "paseo.parent-agent-id": "ag-parent", "paseo.parent-server-id": "srv-local" },
      });
      const orphanChild = h.registerAgent("ag-child-missing-parent", {
        workspaceId: "wks-orphan",
        labels: { "paseo.parent-agent-id": "ag-does-not-exist" },
      });

      for (const st of [helper, sameChild, crossChild, orphanChild]) {
        h.coordinator.onTurnBefore(makeHookAgent(st.snapshot), "turn-1", h.bridgePaseo);
      }
      await flushMicrotasks();
      for (const st of [helper, sameChild, crossChild, orphanChild]) {
        emitChunk(st, "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z\n", { seq: 1 });
      }
      await flushMicrotasks();

      for (const st of [helper, sameChild, crossChild, orphanChild]) {
        expect(st.cancelCount).toBe(1);
        expect(st.appended).toHaveLength(1);
      }
      expect(h.notifications).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test("recovery sweeps honor lastSettledTurnId for turn B and local fallback store when setMetadata fails on turn A", async () => {
    const { ErrorRetryCoordinator } = await import("./error-retry");

    const nowMs = Date.parse("2026-01-15T12:05:00.000Z");
    const trippedAt = "2026-01-15T12:00:00.000Z";
    const tempDir = mkdtempSync(join(tmpdir(), "stream-guard-recovery-"));
    const prevPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempDir;

    try {
      // Agent 1: Turn A tripped with metadata persisted, then Turn B ran and hit native disconnect (error.turnId=null, lastSettledTurnId="turn-B").
      const agentB = makeAgentSnapshot("ag-turn-b", {
        status: "error",
        activeTurn: null,
        lastSettledTurnId: "turn-B",
        lastError: "Connection reset by peer",
        attentionReason: "error",
        attentionTimestamp: new Date(nowMs - 5_000).toISOString(),
        lastUserMessageAt: "2026-01-15T11:59:00.000Z",
        metadata: {
          [STREAM_GUARD_LAST_TRIP_METADATA_KEY]: {
            turnId: "turn-A",
            rule: "role_tag_system_message",
            streamKind: "assistant_message",
            status: "canceled",
            occurredAt: trippedAt,
            observedChars: 88,
          },
        },
      });

      // Agent 2: Turn A tripped, setMetadata failed twice (empty agent.metadata), but local fallback store persisted it.
      const agentAFallback = makeAgentSnapshot("ag-turn-a-fallback", {
        status: "error",
        activeTurn: null,
        lastSettledTurnId: "turn-A",
        lastError: "Connection reset by peer",
        attentionReason: "error",
        attentionTimestamp: new Date(nowMs - 5_000).toISOString(),
        lastUserMessageAt: "2026-01-15T11:59:00.000Z",
        metadata: {},
      });
      writeLocalStreamGuardTrip(
        "ag-turn-a-fallback",
        {
          turnId: "turn-A",
          rule: "role_tag_system_message",
          streamKind: "assistant_message",
          status: "canceled",
          occurredAt: trippedAt,
          observedChars: 88,
        },
        nowMs,
      );

      const agentsMap = new Map<string, PaseoAgent>([
        [agentB.id, agentB],
        [agentAFallback.id, agentAFallback],
      ]);
      const mockPaseo = {
        workspaces: {
          ref: () => ({ refresh: async () => ({ id: "wks-1", background: false }) }),
        },
        agents: {
          list: async () => ({
            entries: Array.from(agentsMap.values()).map((agent) => ({ agent })),
            pageInfo: { hasMore: false, nextCursor: null },
          }),
          subscribe: () => () => {},
          ref: (id: string) => ({
            refresh: async () => ({ agent: agentsMap.get(id) ?? null, project: null }),
            setMetadata: async (patch: Record<string, unknown>) => {
              const cur = agentsMap.get(id);
              if (cur) {
                agentsMap.set(id, { ...cur, metadata: { ...(cur.metadata ?? {}), ...patch } } as PaseoAgent);
              }
            },
            timeline: {
              refetch: async () => ({
                epoch: "ep-1",
                entries: [
                  {
                    seqStart: 1,
                    seqEnd: 1,
                    turnId: id === agentB.id ? "turn-B" : "turn-A",
                    item: { type: "user_message", text: "Continue task" },
                  },
                  {
                    seqStart: 2,
                    seqEnd: 2,
                    turnId: id === agentB.id ? "turn-B" : "turn-A",
                    item: { type: "error", message: "Connection reset by peer" },
                  },
                ],
                hasOlder: false,
              }),
            },
          }),
        },
      } as never;

      const reporter = {
        reportFailure: async () => {},
        clearFailure: async () => {},
      } as never;
      const retry = new ErrorRetryCoordinator(reporter, {
        indexPath: join(tempDir, "error-retry-index.json"),
        now: () => nowMs,
        isEnabled: () => true,
        isSettingsUsable: () => true,
        getConfig: () => DEFAULT_SMART_ROUTER_CONFIG,
      });

      await retry.recover(mockPaseo);
      const queuedIds = retry.snapshot().entries.map((e) => e.agentId);
      expect(queuedIds).toContain("ag-turn-b");
      expect(queuedIds).not.toContain("ag-turn-a-fallback");
      retry.dispose();

      // Notice accurately states when durable suppression failed to persist.
      const unpersistedNotice = formatStreamGuardNotice(
        { rule: "role_tag_system_message", streamKind: "assistant_message", observedChars: 88 },
        "canceled",
        { suppressionPersisted: false },
      );
      expect(unpersistedNotice.detail).toContain("未能持久化");
    } finally {
      if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevPaseoHome;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("server hook integration suppresses recovery on tripped turn while preserving recovery on label opt-out race", async () => {
    const { createSmartRouterServer } = await import("../index.server");
    const { RECOVERY_CLAIM_METADATA_KEY } = await import("../shared/route-metadata");
    const { ERROR_RETRY_METADATA_KEY } = await import("../shared/error-retry");
    const tempDir = mkdtempSync(join(tmpdir(), "stream-guard-e2e-"));

    try {
      const hooks = new Map<string, Array<(payload: any, ctx: any) => Promise<unknown>>>();
      const listeners = new Map<string, Set<(event: PaseoAgentTimelineEvent) => void>>();
      const metadataWrites = new Map<string, Array<Record<string, unknown>>>();
      const appended = new Map<string, Array<unknown>>();
      const cancelCounts = new Map<string, number>();
      const snapshots = new Map<string, PaseoAgent>([
        ["ag-e2e", makeAgentSnapshot("ag-e2e")],
        [
          "ag-label-race",
          makeAgentSnapshot("ag-label-race", {
            labels: { [STREAM_GUARD_OPT_OUT_LABEL_KEY]: "true" },
          }),
        ],
      ]);

      let turnAfterHook: ((payload: any, ctx: any) => Promise<unknown>) | undefined;
      let releaseLabelRaceRefresh: (() => void) | null = null;

      const mockPaseo = {
        hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }) },
        workspaces: { ref: () => ({ refresh: async () => ({ id: "wks-1", background: false }) }) },
        providers: {
          listAvailable: async () => ({ providers: [] }),
          snapshot: async () => ({ providers: [] }),
          refresh: async () => ({ providers: [] }),
        },
        usage: { list: async () => ({ reports: [] }) },
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
          subscribe: () => () => {},
          ref: (agentId: string) => ({
            refresh: async () => {
              if (agentId === "ag-label-race" && releaseLabelRaceRefresh === null) {
                await new Promise<void>((resolve) => {
                  releaseLabelRaceRefresh = resolve;
                });
              }
              return { agent: snapshots.get(agentId) ?? null, project: null };
            },
            cancel: async () => {
              cancelCounts.set(agentId, (cancelCounts.get(agentId) ?? 0) + 1);
              const cur = snapshots.get(agentId)!;
              snapshots.set(agentId, { ...cur, status: "error", activeTurn: null } as PaseoAgent);
              await turnAfterHook?.(
                {
                  agent: makeHookAgent(snapshots.get(agentId)!),
                  turnId: "turn-1",
                  outcome: { kind: "failed", error: { message: "Connection reset by peer" } },
                },
                { paseo: mockPaseo },
              );
            },
            setMetadata: async (patch: Record<string, unknown>) => {
              const list = metadataWrites.get(agentId) ?? [];
              list.push(patch);
              metadataWrites.set(agentId, list);
              const cur = snapshots.get(agentId)!;
              snapshots.set(agentId, {
                ...cur,
                metadata: { ...(cur.metadata ?? {}), ...patch },
              } as PaseoAgent);
            },
            timeline: {
              subscribe: (handler: (event: PaseoAgentTimelineEvent) => void) => {
                let set = listeners.get(agentId);
                if (!set) {
                  set = new Set();
                  listeners.set(agentId, set);
                }
                set.add(handler);
                return Object.assign(
                  () => {
                    set?.delete(handler);
                  },
                  { ready: Promise.resolve() },
                );
              },
              refetch: async () => ({ epoch: "ep-1", entries: [], hasOlder: false }),
              append: async (item: unknown) => {
                const list = appended.get(agentId) ?? [];
                list.push(item);
                appended.set(agentId, list);
                return { seq: 100, epoch: "ep-1" };
              },
            },
          }),
        },
      } as never;

      const fakeServer = {
        host: { id: "srv-local" },
        paseo: mockPaseo,
        dataDir: tempDir,
        notifications: { send: async () => ({ status: "sent" }) },
        registerSettings: () => ({
          read: async () => ({ status: "ready", values: DEFAULT_SMART_ROUTER_CONFIG }),
          subscribe: () => () => {},
        }),
        registerProvider: () => () => {},
        registerUsageSource: () => () => {},
        handle: () => () => {},
        addHook: (name: string, handler: (payload: any, ctx: any) => Promise<unknown>) => {
          const arr = hooks.get(name) ?? [];
          arr.push(handler);
          hooks.set(name, arr);
          return () => {};
        },
      } as never;

      const dispose = createSmartRouterServer(fakeServer, { pluginPaseo: mockPaseo });
      await flushMicrotasks();

      const turnBefore = hooks.get("agent.turn.before")?.[0]!;
      turnAfterHook = hooks.get("agent.turn.after")?.[0]!;

      // 1. Real tripped turn suppresses recovery claim and error-retry during ACP abort race.
      await turnBefore({ agent: makeHookAgent(snapshots.get("ag-e2e")!), turnId: "turn-1" }, { paseo: mockPaseo });
      await flushMicrotasks();
      for (const listener of Array.from(listeners.get("ag-e2e") ?? [])) {
        listener({
          agentId: "ag-e2e",
          epoch: "ep-1",
          seq: 1,
          event: {
            type: "timeline",
            provider: "antigravity",
            turnId: "turn-1",
            item: {
              type: "assistant_message",
              text: "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\n",
            },
          },
        } as unknown as PaseoAgentTimelineEvent);
      }
      await flushMicrotasks(40);
      expect(cancelCounts.get("ag-e2e")).toBe(1);
      expect(appended.get("ag-e2e")).toHaveLength(1);
      expect((metadataWrites.get("ag-e2e") ?? []).some((w) => RECOVERY_CLAIM_METADATA_KEY in w)).toBe(false);
      expect((metadataWrites.get("ag-e2e") ?? []).some((w) => ERROR_RETRY_METADATA_KEY in w)).toBe(false);
      expect(isTurnSuppressedByStreamGuard(snapshots.get("ag-e2e")!.metadata, "turn-1", Date.now())).toBe(true);
      expect(isTurnSuppressedByStreamGuard(snapshots.get("ag-e2e")!.metadata, "turn-2", Date.now())).toBe(false);

      // 2. Opt-out label race: agent.turn.after arrives while handle.refresh() is still in flight.
      // It waits for refresh decision, sees opt-out label, cancels 0 times, and preserves recovery claim.
      await turnBefore(
        { agent: makeHookAgent(snapshots.get("ag-label-race")!), turnId: "turn-1" },
        { paseo: mockPaseo },
      );
      await flushMicrotasks();
      for (const listener of Array.from(listeners.get("ag-label-race") ?? [])) {
        listener({
          agentId: "ag-label-race",
          epoch: "ep-1",
          seq: 1,
          event: {
            type: "timeline",
            provider: "antigravity",
            turnId: "turn-1",
            item: {
              type: "assistant_message",
              text: "NO_REPLY\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-01-15T12:00:00Z sender=paseo-agent\n",
            },
          },
        } as unknown as PaseoAgentTimelineEvent);
      }
      await flushMicrotasks(8);
      // Ordinary disconnect occurs while refresh is still pending.
      const turnAfterPromise = turnAfterHook(
        {
          agent: makeHookAgent(snapshots.get("ag-label-race")!),
          turnId: "turn-1",
          outcome: { kind: "failed", error: { message: "Connection reset by peer" } },
        },
        { paseo: mockPaseo },
      );
      await flushMicrotasks(4);
      releaseLabelRaceRefresh?.();
      await turnAfterPromise;
      await flushMicrotasks(20);

      expect(cancelCounts.get("ag-label-race") ?? 0).toBe(0);
      expect(
        (metadataWrites.get("ag-label-race") ?? []).some((w) => RECOVERY_CLAIM_METADATA_KEY in w),
      ).toBe(true);
      dispose();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
