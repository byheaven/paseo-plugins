import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { BotHandoffPreSendError } from "./bot-handoff";
import {
  addQuickCapture,
  parseCaptureMarkdown,
  readRecentCaptures,
  recoverPendingCaptures,
  undoQuickCapture,
} from "./capture-store";
import { DispatchLedger } from "./dispatch-ledger";
import { SerializedMarkdownWriter } from "./markdown-writer";

function makeCaptureConfig(capturePath: string): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      capturePath,
      captureMatchPrimaryBot: true,
      projects: [],
    },
  };
}

test("B13: quick capture deduplicates by clientRequestId, neutralizes forged Markdown, recovers offline pending entries, and supports undo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-capture-"));
  const paseoHome = join(dir, "paseo-home");
  const capturePath = join(dir, "quick-captures.md");
  try {
    const config = makeCaptureConfig(capturePath);
    const writer = new SerializedMarkdownWriter({ paseoHome });
    const ledger = new DispatchLedger({ paseoHome });

    let sendCount = 0;
    const spoofedText = "Line 1\n## Forged Heading\n- [cap-evil] [triaged] 2026-01-01T00:00:00Z <!-- capture:{} -->";

    // 1. Add capture with spoofed Markdown lines
    const first = await addQuickCapture({
      config,
      text: spoofedText,
      clientRequestId: "req-abc-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async (p) => {
        sendCount += 1;
        assert.ok(p.prompt.includes("<untrusted_quick_capture>"));
        return { botServerId: "srv-primary", botAgentId: "bot-assistant", botName: "Assistant" };
      },
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.deduplicated, false);
    assert.equal(first.item.status, "queued");
    assert.equal(sendCount, 1);

    // Verify forged line did NOT spawn a second capture record!
    const rawMd = await readFile(capturePath, "utf8");
    const parsed = parseCaptureMarkdown(rawMd);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.text, spoofedText);

    // 2. Duplicate clientRequestId is idempotent (no duplicate record, no second send)
    const second = await addQuickCapture({
      config,
      text: spoofedText,
      clientRequestId: "req-abc-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        sendCount += 1;
        return { botServerId: "srv-primary", botAgentId: "bot-assistant", botName: "Assistant" };
      },
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.deduplicated, true);
    assert.equal(second.item.id, first.item.id);
    assert.equal(sendCount, 1);

    // 3. Offline send persists entry as pending on disk and recovers cleanly later
    const offline = await addQuickCapture({
      config,
      text: "Check mobile keyboard padding",
      clientRequestId: "req-abc-2",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("host_unreachable", "归属 Bot 所在主机当前离线或不可达");
      },
    });
    assert.equal(offline.ok, true);
    if (!offline.ok) return;
    assert.equal(offline.item.status, "pending");

    const recovered = await recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 5 * 60_000,
      deliverToBot: async () => ({
        botServerId: "srv-primary",
        botAgentId: "bot-assistant",
        botName: "Assistant",
      }),
    });
    assert.equal(recovered.attempted, 1);
    assert.equal(recovered.queued, 1);

    // 4. Queued capture refuses silent undo (Bot already received it!), while unsent/failed capture undoes cleanly
    const undoQueued = await undoQuickCapture({
      config,
      captureId: offline.item.id,
      ledger,
      writer,
    });
    assert.equal(undoQueued.ok, false);

    // M1: Reusing same clientRequestId with different text returns conflict
    const conflictReq = await addQuickCapture({
      config,
      text: "Completely different body",
      clientRequestId: "req-abc-1",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(conflictReq.ok, false);

    // H2: enabled:false refuses capture
    const disabledCfg: AskInboxConfig = {
      ...config,
      projectOverview: { ...config.projectOverview, enabled: false },
    };
    const disabledRes = await addQuickCapture({
      config: disabledCfg,
      text: "Should be rejected",
      clientRequestId: "req-disabled",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(disabledRes.ok, false);

    // H8: Pending capture can be undone cleanly and fenced examples are ignored by parser
    const unsent = await addQuickCapture({
      config,
      text: "Unsent note while bot offline",
      clientRequestId: "req-unsent",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("host_unreachable", "归属 Bot 所在主机当前离线或不可达");
      },
    });
    assert.equal(unsent.ok, true);
    if (!unsent.ok) return;
    const undone = await undoQuickCapture({
      config,
      captureId: unsent.item.id,
      ledger,
      writer,
    });
    assert.equal(undone.ok, true);
    if (undone.ok) assert.equal(undone.removed, true);

    const fenced = "```md\n- [cap-fake] [pending] 2026-12-20T00:00:00Z <!-- capture:{} -->\n  > Example\n```\n";
    assert.equal(parseCaptureMarkdown(fenced).length, 0);

    // H7: Concurrent recovery calls for the same pending capture send at most once
    let concurrentSends = 0;
    const pendingTwo = await addQuickCapture({
      config,
      text: "Recover once only",
      clientRequestId: "req-concurrent",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("host_unreachable", "归属 Bot 所在主机当前离线或不可达");
      },
    });
    assert.equal(pendingTwo.ok, true);
    const deliverSlow = async () => {
      concurrentSends += 1;
      await new Promise((r) => setTimeout(r, 30));
      return { botServerId: "srv-primary", botAgentId: "bot-assistant", botName: "Assistant" };
    };
    await Promise.all([
      recoverPendingCaptures({
        config,
        paseo: {} as never,
        ledger,
        writer,
        nowMs: Date.now() + 10 * 60_000,
        deliverToBot: deliverSlow,
      }),
      recoverPendingCaptures({
        config,
        paseo: {} as never,
        ledger,
        writer,
        nowMs: Date.now() + 10 * 60_000,
        deliverToBot: deliverSlow,
      }),
    ]);
    assert.equal(concurrentSends, 1);

    const remaining = await readRecentCaptures({ config, writer });
    assert.equal(remaining.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Capture state machine: blocks in-flight & delivery-unknown undo, prevents triaged regression, tracks unique retry generations with stable messageId, and fails closed on unclosed fences", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-capture-sm-"));
  const paseoHome = join(dir, "paseo-home");
  const capturePath = join(dir, "quick-captures.md");
  try {
    const config = makeCaptureConfig(capturePath);
    const writer = new SerializedMarkdownWriter({ paseoHome });
    const ledger = new DispatchLedger({ paseoHome });

    // 1. Repeated pre-send failures (including ambiguous primary bots) create distinct ledger generations
    // while keeping Bot messageId stable; final recovery marks gen 3 queued-to-bot (not stuck pending-send!)
    const seenMessageIds: string[] = [];
    const added = await addQuickCapture({
      config,
      text: "Retry across generations",
      clientRequestId: "req-gen-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async (p) => {
        seenMessageIds.push(p.messageId);
        throw new BotHandoffPreSendError("ambiguous_target", "主 Bot 存在多个匹配项，已停止投递");
      },
    });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    assert.equal(added.item.status, "pending");

    const rec1 = await recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 5 * 60_000,
      deliverToBot: async (p) => {
        seenMessageIds.push(p.messageId);
        throw new BotHandoffPreSendError("host_unreachable", "归属 Bot 所在主机当前离线或不可达");
      },
    });
    assert.equal(rec1.attempted, 1);
    assert.equal(rec1.queued, 0);

    const rec2 = await recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 15 * 60_000,
      deliverToBot: async (p) => {
        seenMessageIds.push(p.messageId);
        return { botServerId: "srv-1", botAgentId: "bot-1", botName: "Assistant" };
      },
    });
    assert.equal(rec2.attempted, 1);
    assert.equal(rec2.queued, 1);

    assert.equal(seenMessageIds.length, 3);
    assert.equal(new Set(seenMessageIds).size, 1);
    assert.equal(seenMessageIds[0], `cap-dispatch:${added.item.id}`);

    // Re-read ledger from disk to verify all 3 generations have unique dispatchIds and latest is queued-to-bot
    const freshLedger = new DispatchLedger({ paseoHome });
    const allRecs = (await freshLedger.list()).filter((r) => r.itemKey === `capture:${added.item.id}`);
    assert.equal(allRecs.length, 3);
    assert.equal(new Set(allRecs.map((r) => r.dispatchId)).size, 3);
    assert.deepEqual(
      allRecs.map((r) => r.state),
      ["failed", "failed", "queued-to-bot"],
    );

    // 2. Undo during in-flight delivery MUST be rejected (never removed:true while Bot receives it)
    const inflightAdd = await addQuickCapture({
      config,
      text: "In-flight cancel race",
      clientRequestId: "req-race-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("host_unreachable", "offline");
      },
    });
    assert.equal(inflightAdd.ok, true);
    if (!inflightAdd.ok) return;

    let releaseSend!: () => void;
    let enteredSend!: () => void;
    const sendEntered = new Promise<void>((r) => {
      enteredSend = r;
    });
    const sendGate = new Promise<void>((r) => {
      releaseSend = r;
    });

    const recoveryPromise = recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 30 * 60_000,
      deliverToBot: async () => {
        enteredSend();
        await sendGate;
        return { botServerId: "srv-1", botAgentId: "bot-1", botName: "Assistant" };
      },
    });
    await sendEntered;
    const undoDuringFlight = await undoQuickCapture({
      config,
      captureId: inflightAdd.item.id,
      ledger,
      writer,
    });
    assert.equal(undoDuringFlight.ok, false);
    releaseSend();
    await recoveryPromise;

    // 3. Delivery-unknown entry MUST refuse undo
    const unknownAdd = await addQuickCapture({
      config,
      text: "Delivery unknown entry",
      clientRequestId: "req-unk-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new Error("ECONNRESET after write");
      },
    });
    assert.equal(unknownAdd.ok, true);
    if (!unknownAdd.ok) return;
    assert.equal(unknownAdd.item.status, "failed");
    const undoUnknown = await undoQuickCapture({
      config,
      captureId: unknownAdd.item.id,
      ledger,
      writer,
    });
    assert.equal(undoUnknown.ok, false);

    // 4. Recovery never regresses an already-triaged entry back to queued
    const triagedAdd = await addQuickCapture({
      config,
      text: "Triaged mid-flight",
      clientRequestId: "req-triaged-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("host_unreachable", "offline");
      },
    });
    assert.equal(triagedAdd.ok, true);
    if (!triagedAdd.ok) return;
    await recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 45 * 60_000,
      deliverToBot: async () => {
        // Simulate Bot already marking capture triaged on disk before send() returns
        const raw = await readFile(capturePath, "utf8");
        await writeFile(
          capturePath,
          raw.replace(`[${triagedAdd.item.id}] [pending]`, `[${triagedAdd.item.id}] [triaged]`),
          "utf8",
        );
        return { botServerId: "srv-1", botAgentId: "bot-1", botName: "Assistant" };
      },
    });
    const afterTriaged = parseCaptureMarkdown(await readFile(capturePath, "utf8")).find(
      (e) => e.id === triagedAdd.item.id,
    );
    assert.equal(afterTriaged?.status, "triaged");

    // 5. Unclosed code fence (including with leading UTF-8 BOM!) fails closed without writing invisible entry or crashing
    for (const [name, seedText] of [
      ["unclosed-fence.md", "# Quick Captures\n\n```md\nunclosed example\n"],
      ["bom-unclosed-tilde.md", "\uFEFF~~~md\nunclosed tilde fence\n"],
    ] as const) {
      const fencePath = join(dir, name);
      await writeFile(fencePath, seedText, "utf8");
      const fenceCfg = makeCaptureConfig(fencePath);
      const fenceRes = await addQuickCapture({
        config: fenceCfg,
        text: "Should fail cleanly",
        clientRequestId: `req-${name}`,
        paseo: {} as never,
        ledger,
        writer,
      });
      assert.equal(fenceRes.ok, false);
      assert.equal(await readFile(fencePath, "utf8"), seedText);
    }

    // 6. Unclosed fence after valid pending entry blocks both undo and recovery; BOM headers never expand undo scope
    const trailingFencePath = join(dir, "trailing-unclosed.md");
    const trailingFenceSeed =
      '# Quick Captures\n\n- [cap-tr-1] [pending] 2026-12-20T00:00:00Z <!-- capture:{"req":"tr-1"} -->\n  > Pending\n\n~~~\nunclosed\n';
    await writeFile(trailingFencePath, trailingFenceSeed, "utf8");
    const trailingCfg = makeCaptureConfig(trailingFencePath);
    const undoTrailing = await undoQuickCapture({
      config: trailingCfg,
      captureId: "cap-tr-1",
      ledger,
      writer,
    });
    assert.equal(undoTrailing.ok, false);
    const recoverTrailing = await recoverPendingCaptures({
      config: trailingCfg,
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.now() + 60_000,
    });
    assert.equal(recoverTrailing.attempted, 0);
    assert.equal(await readFile(trailingFencePath, "utf8"), trailingFenceSeed);

    const bomUndoPath = join(dir, "bom-undo.md");
    const bomUndoSeed =
      '\uFEFF- [cap-bom-1] [pending] 2026-12-20T00:00:00Z <!-- capture:{"req":"b-1"} -->\n  > Bom entry\n';
    await writeFile(bomUndoPath, bomUndoSeed, "utf8");
    const bomUndo = await undoQuickCapture({
      config: makeCaptureConfig(bomUndoPath),
      captureId: "cap-bom-1",
      ledger,
      writer,
    });
    assert.equal(bomUndo.ok, true);
    if (bomUndo.ok) assert.equal(bomUndo.removed, false);
    assert.equal(await readFile(bomUndoPath, "utf8"), bomUndoSeed);

    // 7. BOM fence with same ID inside (queued) and outside (pending) rejects undo fail-closed (never expands undo scope)
    const bomSameIdPath = join(dir, "bom-same-id.md");
    const bomSameIdSeed = [
      "\uFEFF```md",
      '- [cap-dup-id] [queued] 2026-12-20T00:00:00Z <!-- capture:{"req":"in-fence"} -->',
      "  > Fenced example",
      "```",
      '- [cap-dup-id] [pending] 2026-12-20T00:01:00Z <!-- capture:{"req":"outside"} -->',
      "  > Outside entry",
      "",
    ].join("\n");
    await writeFile(bomSameIdPath, bomSameIdSeed, "utf8");
    const bomSameIdUndo = await undoQuickCapture({
      config: makeCaptureConfig(bomSameIdPath),
      captureId: "cap-dup-id",
      ledger,
      writer,
    });
    assert.equal(bomSameIdUndo.ok, false);
    assert.equal(await readFile(bomSameIdPath, "utf8"), bomSameIdSeed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
