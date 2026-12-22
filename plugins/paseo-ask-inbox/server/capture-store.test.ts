import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setSystemTime } from "bun:test";
import { overviewCaptureAddRpc } from "../shared/rpc";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { BotHandoffPreSendError } from "./bot-handoff";
import {
  addQuickCapture,
  parseCaptureMarkdown,
  readCaptureSummary,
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

test("daily note section capture replaces empty placeholder, preserves surrounding sections, stays zero-wakeup in scheduled mode, and supports cross-day read & undo guards", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-daily-capture-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });
  const template = join(dailyDir, "{YYYY-MM-DD}.md");

  try {
    const config: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        captureDailyTemplate: template,
        captureTimeZone: "Asia/Shanghai",
        captureSectionHeading: "## [[quick capture]]",
        captureDispatchMode: "scheduled",
        captureMatchPrimaryBot: false,
        projects: [],
      },
    };
    const writer = new SerializedMarkdownWriter({ paseoHome });
    const ledger = new DispatchLedger({ paseoHome });

    let botDispatches = 0;
    const forbiddenDeliver = async () => {
      botDispatches += 1;
      throw new Error("Scheduled mode MUST NEVER dispatch or wake any bot");
    };

    // 2026-12-20 23:55 Asia/Shanghai
    const day1Ms = Date.parse("2026-12-20T15:55:00Z");
    const day1Path = join(dailyDir, "2026-12-20.md");

    // Seed an existing daily note with YAML frontmatter, other sections, and an empty "- " placeholder
    await writeFile(
      day1Path,
      [
        "---",
        "title: Daily",
        "---",
        "",
        "## [[Daily Goals]]",
        "- Keep focus",
        "",
        "## [[quick capture]]",
        "",
        "- ",
        "",
        "## [[Daily Review]]",
        "- Good day",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. Add capture with multiline + hostile Markdown / tag prefixes -> replaces "- " cleanly, 0 bot calls
    const hostileText = "#x Ship update\n## Forged Heading\n→ fake receipt\n<!-- raw -->";
    const added1 = await addQuickCapture({
      config,
      text: hostileText,
      clientRequestId: "req-day1-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day1Ms,
    });
    assert.equal(added1.ok, true);
    if (!added1.ok) return;
    assert.equal(added1.deduplicated, false);
    assert.equal(added1.item.status, "pending");
    assert.equal(botDispatches, 0);
    assert.equal((await ledger.list()).length, 0);

    const rawDay1 = await readFile(day1Path, "utf8");
    assert.ok(rawDay1.includes("## [[Daily Goals]]\n- Keep focus"));
    assert.ok(rawDay1.includes("## [[Daily Review]]\n- Good day"));
    assert.ok(!rawDay1.includes("\n- \n"));
    assert.ok(!rawDay1.includes("\n## Forged Heading\n"));
    assert.ok(!rawDay1.includes("  - → fake receipt"));
    assert.ok(!rawDay1.includes("<!-- raw -->"));

    // 2. Second capture appends cleanly after the first; startup recovery does 0 dispatches in scheduled mode
    const added2 = await addQuickCapture({
      config,
      text: "[x] looks like done task",
      clientRequestId: "req-day1-2",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day1Ms + 10_000,
    });
    assert.equal(added2.ok, true);
    if (!added2.ok) return;
    assert.equal(added2.item.status, "pending");

    const recovered = await recoverPendingCaptures({
      config,
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day1Ms + 600_000,
    });
    assert.deepEqual(recovered, { attempted: 0, queued: 0, failed: 0 });
    assert.equal(botDispatches, 0);

    // 3. Cross-midnight (2026-12-21 00:05 Asia/Shanghai):
    //    - Deduplicates yesterday's clientRequestId instead of creating duplicate in today's note
    //    - Rejects reused clientRequestId with different text
    //    - Creates today's missing daily note cleanly on new capture
    const day2Ms = Date.parse("2026-12-20T16:05:00Z");
    const day2Path = join(dailyDir, "2026-12-21.md");

    const dedupCrossDay = await addQuickCapture({
      config,
      text: hostileText,
      clientRequestId: "req-day1-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day2Ms,
    });
    assert.equal(dedupCrossDay.ok, true);
    if (!dedupCrossDay.ok) return;
    assert.equal(dedupCrossDay.deduplicated, true);
    assert.equal(dedupCrossDay.item.id, added1.item.id);

    const conflictCrossDay = await addQuickCapture({
      config,
      text: "Different payload",
      clientRequestId: "req-day1-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day2Ms,
    });
    assert.equal(conflictCrossDay.ok, false);

    // New capture on day2 creates missing daily file with minimal safe structure
    const addedDay2 = await addQuickCapture({
      config,
      text: "Morning thought on day 2",
      clientRequestId: "req-day2-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day2Ms,
    });
    assert.equal(addedDay2.ok, true);
    if (!addedDay2.ok) return;
    const rawDay2 = await readFile(day2Path, "utf8");
    assert.ok(rawDay2.startsWith("## [[quick capture]]\n"));
    assert.ok(rawDay2.includes("- Morning thought on day 2 "));

    // Recent captures read across today + yesterday newest-first
    const recent = await readRecentCaptures({ config, writer, nowMs: day2Ms });
    assert.equal(recent.length, 3);
    assert.equal(recent[0]?.id, addedDay2.item.id);

    // 4. Undo yesterday's pending capture across midnight succeeds without disturbing sibling bullets or sections
    const undoDay1 = await undoQuickCapture({
      config,
      captureId: added2.item.id,
      ledger,
      writer,
      nowMs: day2Ms,
    });
    assert.equal(undoDay1.ok, true);
    if (undoDay1.ok) assert.equal(undoDay1.removed, true);
    const afterUndoDay1 = await readFile(day1Path, "utf8");
    assert.ok(!afterUndoDay1.includes(added2.item.id));
    assert.ok(afterUndoDay1.includes(added1.item.id));
    assert.ok(afterUndoDay1.includes("## [[Daily Review]]\n- Good day"));

    // 5. Once morning intake writes a "- → ..." receipt under an item, it surfaces as triaged and REFUSES undo
    const withReceipt = rawDay2.replace(
      /\n$/,
      "\n\t- → 已归入目标 <!-- intake-receipt -->\n",
    );
    await writeFile(day2Path, withReceipt, "utf8");
    const afterReceiptList = await readRecentCaptures({ config, writer, nowMs: day2Ms });
    const processed = afterReceiptList.find((c) => c.id === addedDay2.item.id);
    assert.equal(processed?.status, "triaged");
    assert.equal(processed?.receiptSummary, "已归入目标");

    const undoProcessed = await undoQuickCapture({
      config,
      captureId: addedDay2.item.id,
      ledger,
      writer,
      nowMs: day2Ms,
    });
    assert.equal(undoProcessed.ok, false);

    // 6. Fail-closed on unclosed code fence, duplicate target heading, and symlinked daily note
    const day3Ms = Date.parse("2026-12-22T02:00:00Z");
    const day3Path = join(dailyDir, "2026-12-22.md");
    await writeFile(day3Path, "```md\nunclosed\n## [[quick capture]]\n", "utf8");
    const unclosedRes = await addQuickCapture({
      config,
      text: "Blocked by fence",
      clientRequestId: "req-day3-fence",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day3Ms,
    });
    assert.equal(unclosedRes.ok, false);

    await writeFile(
      day3Path,
      "## [[quick capture]]\n- one\n\n## [[quick capture]]\n- two\n",
      "utf8",
    );
    const dupHeadingRes = await addQuickCapture({
      config,
      text: "Blocked by duplicate heading",
      clientRequestId: "req-day3-dup",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day3Ms,
    });
    assert.equal(dupHeadingRes.ok, false);

    const symlinkTarget = join(dir, "outside.md");
    await writeFile(symlinkTarget, "## [[quick capture]]\n", "utf8");
    const day4Ms = Date.parse("2026-12-23T02:00:00Z");
    await symlink(symlinkTarget, join(dailyDir, "2026-12-23.md"));
    const symlinkRes = await addQuickCapture({
      config,
      text: "Blocked by symlink",
      clientRequestId: "req-day4-sym",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day4Ms,
    });
    assert.equal(symlinkRes.ok, false);
    await rm(join(dailyDir, "2026-12-23.md"), { force: true });

    // 7. Existing note missing the capture section appends the section cleanly while preserving CRLF;
    //    manual external edit or [x] completion blocks undo so user edits are never lost.
    const day5Ms = Date.parse("2026-12-24T02:00:00Z");
    const day5Path = join(dailyDir, "2026-12-24.md");
    await writeFile(day5Path, "## [[Daily Goals]]\r\n- Keep CRLF\r\n", "utf8");
    const appendedSection = await addQuickCapture({
      config,
      text: "Appended into new section",
      clientRequestId: "req-day5-1",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: forbiddenDeliver,
      nowMs: day5Ms,
    });
    assert.equal(appendedSection.ok, true);
    if (!appendedSection.ok) return;
    const rawDay5 = await readFile(day5Path, "utf8");
    assert.ok(rawDay5.includes("## [[Daily Goals]]\r\n- Keep CRLF\r\n\r\n## [[quick capture]]\r\n\r\n- Appended into new section "));

    // External manual edit blocks undo
    await writeFile(day5Path, rawDay5.replace("Appended into new section", "Edited manually in Obsidian"), "utf8");
    const undoEdited = await undoQuickCapture({
      config,
      captureId: appendedSection.item.id,
      ledger,
      writer,
      nowMs: day5Ms,
    });
    assert.equal(undoEdited.ok, false);

    // Checked [x] task shows as triaged and blocks undo
    await writeFile(day5Path, rawDay5.replace("- Appended into new section", "- [x] Appended into new section"), "utf8");
    const checkedList = await readRecentCaptures({ config, writer, nowMs: day5Ms });
    assert.equal(checkedList[0]?.status, "triaged");
    const undoChecked = await undoQuickCapture({
      config,
      captureId: appendedSection.item.id,
      ledger,
      writer,
      nowMs: day5Ms,
    });
    assert.equal(undoChecked.ok, false);

    assert.equal(botDispatches, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F2: hot-reloading captureDispatchMode mid-request can only tighten to scheduled, never widen to immediate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f2-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });

  const makeCfg = (mode: "scheduled" | "immediate"): AskInboxConfig => ({
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: mode,
      captureMatchPrimaryBot: true,
      projects: [],
    },
  });

  try {
    const ledger = new DispatchLedger({ paseoHome });
    const baseWriter = new SerializedMarkdownWriter({ paseoHome });

    // Case A: Starts in scheduled, flips to immediate DURING disk write -> still 0 Bot calls & 0 ledger entries
    let liveCfg = makeCfg("scheduled");
    let deliverCalls = 0;
    const flippingWriter = new Proxy(baseWriter, {
      get(target, prop, receiver) {
        if (prop === "updateWithTransform") {
          return async (...args: Parameters<SerializedMarkdownWriter["updateWithTransform"]>) => {
            const res = await target.updateWithTransform(...args);
            liveCfg = makeCfg("immediate");
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const resA = await addQuickCapture({
      config: liveCfg,
      getLatestConfig: () => liveCfg,
      text: "Started scheduled",
      clientRequestId: "req-f2-a",
      paseo: {} as never,
      ledger,
      writer: flippingWriter,
      deliverToBot: async () => {
        deliverCalls += 1;
        return { botServerId: "srv", botAgentId: "bot", botName: "Main" };
      },
      nowMs: Date.parse("2026-12-20T04:00:00Z"),
    });
    assert.equal(resA.ok, true);
    if (resA.ok) assert.equal(resA.item.status, "pending");
    assert.equal(deliverCalls, 0);
    assert.equal((await ledger.list()).length, 0);

    // Case B1: Starts in immediate, flips to scheduled DURING pre-ledger read -> aborts BEFORE creating ledger entry
    liveCfg = makeCfg("immediate");
    let readHitsB1 = 0;
    const resB1 = await addQuickCapture({
      config: liveCfg,
      getLatestConfig: () => liveCfg,
      text: "Tightened before ledger",
      clientRequestId: "req-f2-b1",
      paseo: {} as never,
      ledger,
      writer: new Proxy(baseWriter, {
        get(target, prop, receiver) {
          if (prop === "readFileChecked") {
            return async (...args: Parameters<SerializedMarkdownWriter["readFileChecked"]>) => {
              const res = await target.readFileChecked(...args);
              if (res.ok && res.exists && res.content.includes("Tightened before ledger")) {
                readHitsB1 += 1;
                if (readHitsB1 === 1) liveCfg = makeCfg("scheduled");
              }
              return res;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
      deliverToBot: async () => {
        deliverCalls += 1;
        return { botServerId: "srv", botAgentId: "bot", botName: "Main" };
      },
      nowMs: Date.parse("2026-12-20T04:01:00Z"),
    });
    assert.equal(deliverCalls, 0);
    assert.equal((await ledger.list()).length, 0);
    assert.equal(resB1.ok, true);
    if (resB1.ok) assert.equal(resB1.item.status, "pending");

    // Case B2: Starts in immediate, flips to scheduled DURING canSend()'s async read -> canSend returns false & 0 sends
    liveCfg = makeCfg("immediate");
    let canSendResult: boolean | null = null;
    let readHitsB2 = 0;
    const resB2 = await addQuickCapture({
      config: liveCfg,
      getLatestConfig: () => liveCfg,
      text: "Tightened during canSend",
      clientRequestId: "req-f2-b2",
      paseo: {} as never,
      ledger,
      writer: new Proxy(baseWriter, {
        get(target, prop, receiver) {
          if (prop === "readFileChecked") {
            return async (...args: Parameters<SerializedMarkdownWriter["readFileChecked"]>) => {
              const res = await target.readFileChecked(...args);
              if (res.ok && res.exists && res.content.includes("Tightened during canSend")) {
                readHitsB2 += 1;
                // 1st read is liveState before ledger; 2nd read is inside canSend()!
                if (readHitsB2 === 2) liveCfg = makeCfg("scheduled");
              }
              return res;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }),
      deliverToBot: async (opts) => {
        canSendResult = (await opts.canSend?.()) ?? true;
        if (!canSendResult) {
          throw new BotHandoffPreSendError(opts.abortedMessage ?? "aborted");
        }
        deliverCalls += 1;
        return { botServerId: "srv", botAgentId: "bot", botName: "Main" };
      },
      nowMs: Date.parse("2026-12-20T04:02:00Z"),
    });
    assert.equal(canSendResult, false);
    assert.equal(deliverCalls, 0);
    assert.equal(resB2.ok, true);
    if (resB2.ok) assert.equal(resB2.item.status, "pending");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F3: independent writers preserve all 12 concurrent daily captures and atomicReplaceChecked detects external edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f3-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });

  const config: AskInboxConfig = {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: "scheduled",
      projects: [],
    },
  };

  try {
    const ledger = new DispatchLedger({ paseoHome });

    // 1. 12 concurrent captures via 2 independent writers onto a BRAND-NEW daily note
    const dayNewMs = Date.parse("2026-12-20T05:00:00Z");
    const writerA = new SerializedMarkdownWriter({ paseoHome });
    const writerB = new SerializedMarkdownWriter({ paseoHome });
    const resultsNew = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        addQuickCapture({
          config,
          text: `New note item ${idx}`,
          clientRequestId: `req-new-${idx}`,
          paseo: {} as never,
          ledger,
          writer: idx % 2 === 0 ? writerA : writerB,
          nowMs: dayNewMs,
        }),
      ),
    );
    assert.ok(resultsNew.every((r) => r.ok));
    const rawNew = await readFile(join(dailyDir, "2026-12-20.md"), "utf8");
    for (let idx = 0; idx < 12; idx += 1) {
      assert.ok(rawNew.includes(`New note item ${idx}`), `missing New note item ${idx}`);
    }

    // 2. 12 concurrent captures via 2 independent writers onto an EXISTING daily note
    const dayExistMs = Date.parse("2026-12-21T05:00:00Z");
    const existPath = join(dailyDir, "2026-12-21.md");
    await writeFile(existPath, "## [[quick capture]]\n\n- Preexisting manual note\n", "utf8");
    const resultsExist = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        addQuickCapture({
          config,
          text: `Existing note item ${idx}`,
          clientRequestId: `req-exist-${idx}`,
          paseo: {} as never,
          ledger,
          writer: idx % 2 === 0 ? writerA : writerB,
          nowMs: dayExistMs,
        }),
      ),
    );
    assert.ok(resultsExist.every((r) => r.ok));
    const rawExist = await readFile(existPath, "utf8");
    assert.ok(rawExist.includes("- Preexisting manual note"));
    for (let idx = 0; idx < 12; idx += 1) {
      assert.ok(rawExist.includes(`Existing note item ${idx}`), `missing Existing note item ${idx}`);
    }

    // 3. External concurrent edit (e.g. morning receipt) during commit window triggers conflict instead of clobbering
    const racePath = join(dailyDir, "2026-12-22.md");
    await writeFile(racePath, "## [[quick capture]]\n\n- Target capture\n", "utf8");
    let injectedExternalWrite = false;
    const conflictRes = await writerA.updateWithTransform({
      rawPath: racePath,
      allowCreate: false,
      transform: (current) => {
        if (!injectedExternalWrite) {
          injectedExternalWrite = true;
          // Simulate an external process rewriting the file atomically between read/transform and rename
          require("node:fs").writeFileSync(
            racePath,
            `${current}\t- → Assistant 待处理 <!-- receipt:queued -->\n`,
            "utf8",
          );
        }
        return { ok: true, nextContent: "## [[quick capture]]\n\n" };
      },
    });
    assert.equal(conflictRes.status, "conflict");
    const preserved = await readFile(racePath, "utf8");
    assert.ok(preserved.includes("Assistant 待处理"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F4: cross-midnight idempotency serializes races and fails closed on corrupted yesterday note", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f4-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });

  const config: AskInboxConfig = {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: "scheduled",
      projects: [],
    },
  };

  try {
    const ledger = new DispatchLedger({ paseoHome });
    const writer = new SerializedMarkdownWriter({ paseoHome });

    // 23:59:59.900 SGT on 2026-12-20 vs 00:00:00.100 SGT on 2026-12-21
    const beforeMidnight = Date.parse("2026-12-20T15:59:59.900Z");
    const afterMidnight = Date.parse("2026-12-20T16:00:00.100Z");

    // 5 iterations: same clientRequestId + same body across midnight -> strictly 1 created + 1 deduplicated
    for (let i = 0; i < 5; i += 1) {
      const reqId = `req-midnight-same-${i}`;
      const [r1, r2] = await Promise.all([
        addQuickCapture({
          config,
          text: `Midnight thought ${i}`,
          clientRequestId: reqId,
          paseo: {} as never,
          ledger,
          writer,
          nowMs: beforeMidnight,
        }),
        addQuickCapture({
          config,
          text: `Midnight thought ${i}`,
          clientRequestId: reqId,
          paseo: {} as never,
          ledger,
          writer,
          nowMs: afterMidnight,
        }),
      ]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      if (r1.ok && r2.ok) {
        assert.equal(r1.item.id, r2.item.id);
        assert.notEqual(r1.deduplicated, r2.deduplicated);
      }
    }

    // 5 iterations: same clientRequestId + DIFFERENT body across midnight -> strictly 1 succeeds, 1 rejected
    for (let i = 0; i < 5; i += 1) {
      const reqId = `req-midnight-diff-${i}`;
      const [r1, r2] = await Promise.all([
        addQuickCapture({
          config,
          text: `Midnight body A ${i}`,
          clientRequestId: reqId,
          paseo: {} as never,
          ledger,
          writer,
          nowMs: beforeMidnight,
        }),
        addQuickCapture({
          config,
          text: `Midnight body B ${i}`,
          clientRequestId: reqId,
          paseo: {} as never,
          ledger,
          writer,
          nowMs: afterMidnight,
        }),
      ]);
      assert.notEqual(r1.ok, r2.ok);
    }

    // Corrupted yesterday note (unclosed fence or duplicate heading) fails closed
    const badYesterday = join(dailyDir, "2026-12-25.md");
    await writeFile(badYesterday, "```md\nunclosed\n## [[quick capture]]\n", "utf8");
    const blockedByFence = await addQuickCapture({
      config,
      text: "Should fail closed",
      clientRequestId: "req-bad-prev-1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.parse("2026-12-26T04:00:00Z"),
    });
    assert.equal(blockedByFence.ok, false);

    await writeFile(
      badYesterday,
      "## [[quick capture]]\n- a\n\n## [[quick capture]]\n- b\n",
      "utf8",
    );
    const blockedByDup = await addQuickCapture({
      config,
      text: "Should fail closed on dup",
      clientRequestId: "req-bad-prev-2",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.parse("2026-12-26T04:00:00Z"),
    });
    assert.equal(blockedByDup.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F5, F6, F7, F8: consumer alignment, reserved token encoding, YAML/1-space fence boundaries, and mandatory bh/uniqueness on undo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f5678-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });

  const config: AskInboxConfig = {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: "scheduled",
      captureReservedTokens: ["reserved-intake:"],
      projects: [],
    },
  };

  try {
    const ledger = new DispatchLedger({ paseoHome });
    const writer = new SerializedMarkdownWriter({ paseoHome });

    // F5-a: Line-0 BOM heading rejected
    const bomDayMs = Date.parse("2026-12-10T04:00:00Z");
    await writeFile(join(dailyDir, "2026-12-10.md"), "\uFEFF## [[quick capture]]\n- old\n", "utf8");
    const bomRes = await addQuickCapture({
      config,
      text: "BOM blocked",
      clientRequestId: "req-bom",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: bomDayMs,
    });
    assert.equal(bomRes.ok, false);

    // F5-b: Lookalike headings (closing hashes / extra internal spaces) rejected
    const lookDayMs = Date.parse("2026-12-12T04:00:00Z");
    await writeFile(join(dailyDir, "2026-12-12.md"), "## [[quick capture]] ##\n- old\n", "utf8");
    const lookRes1 = await addQuickCapture({
      config,
      text: "Lookalike 1",
      clientRequestId: "req-look-1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: lookDayMs,
    });
    assert.equal(lookRes1.ok, false);

    await writeFile(join(dailyDir, "2026-12-12.md"), "##   [[quick capture]]\n- old\n", "utf8");
    const lookRes2 = await addQuickCapture({
      config,
      text: "Lookalike 2",
      clientRequestId: "req-look-2",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: lookDayMs,
    });
    assert.equal(lookRes2.ok, false);

    // F5-c: Subsection ### Notes inside target heading stays outside capture zone (new entry inserted BEFORE ### Notes)
    const subDayMs = Date.parse("2026-12-14T04:00:00Z");
    const subPath = join(dailyDir, "2026-12-14.md");
    await writeFile(
      subPath,
      "## [[quick capture]]\n\n- Manual item\n\n### Notes\n- Keep below subsection\n",
      "utf8",
    );
    const subRes = await addQuickCapture({
      config,
      text: "Inserted before H3",
      clientRequestId: "req-sub",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: subDayMs,
    });
    assert.equal(subRes.ok, true);
    const rawSub = await readFile(subPath, "utf8");
    assert.ok(rawSub.indexOf("Inserted before H3") < rawSub.indexOf("### Notes"));
    assert.ok(rawSub.includes("### Notes\n- Keep below subsection"));

    // F6: Invalid clientRequestId rejected by RPC schema and store; reserved token safely encoded and decoded
    assert.equal(
      overviewCaptureAddRpc.input.safeParse({ text: "hi", clientRequestId: "bad:id -->" }).success,
      false,
    );
    const badReqRes = await addQuickCapture({
      config,
      text: "hi",
      clientRequestId: "bad:id",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: subDayMs,
    });
    assert.equal(badReqRes.ok, false);

    const tokenRes = await addQuickCapture({
      config,
      text: "Inspect <!-- reserved-intake:abc123 --> carefully",
      clientRequestId: "req-reserved-token",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: subDayMs,
    });
    assert.equal(tokenRes.ok, true);
    const rawToken = await readFile(subPath, "utf8");
    assert.ok(!rawToken.includes("reserved-intake:"));
    const decodedList = await readRecentCaptures({ config, writer, nowMs: subDayMs });
    assert.equal(
      decodedList.find((c) => c.clientRequestId === "req-reserved-token")?.text,
      "Inspect <!-- reserved-intake:abc123 --> carefully",
    );

    // F7-a: YAML multiline scalar with indented --- and ## [[quick capture]] is NOT broken
    const yamlDayMs = Date.parse("2026-12-16T04:00:00Z");
    const yamlPath = join(dailyDir, "2026-12-16.md");
    const yamlFrontmatter = [
      "---",
      "note: |",
      "  ---",
      "  ## [[quick capture]]",
      "  inside yaml",
      "---",
      "",
      "## Journal",
      "- Today",
      "",
    ].join("\n");
    await writeFile(yamlPath, yamlFrontmatter, "utf8");
    const yamlRes = await addQuickCapture({
      config,
      text: "Safe outside YAML",
      clientRequestId: "req-yaml",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: yamlDayMs,
    });
    assert.equal(yamlRes.ok, true);
    const rawYaml = await readFile(yamlPath, "utf8");
    assert.ok(rawYaml.startsWith(yamlFrontmatter.trimEnd()));
    assert.ok(rawYaml.lastIndexOf("## [[quick capture]]") > rawYaml.indexOf("## Journal"));

    // F7-b: 1-space indented fenced code block after a normal bullet is excluded from reads and undo
    const fenceDayMs = Date.parse("2026-12-18T04:00:00Z");
    const fencePath = join(dailyDir, "2026-12-18.md");
    const exampleDoc = [
      "## [[quick capture]]",
      "",
      "- Documentation bullet",
      " ```md",
      ' - Example capture <!-- ask-inbox-capture:{"id":"cap-example","req":"req-ex","at":"2026-12-18T00:00:00Z","h":"aaaa","bh":"0123456789ab"} -->',
      " ```",
      "",
    ].join("\n");
    await writeFile(fencePath, exampleDoc, "utf8");
    const fenceItems = await readRecentCaptures({ config, writer, nowMs: fenceDayMs });
    assert.equal(fenceItems.length, 0);
    const undoExample = await undoQuickCapture({
      config,
      captureId: "cap-example",
      ledger,
      writer,
      nowMs: fenceDayMs,
    });
    assert.equal(undoExample.ok, true);
    if (undoExample.ok) assert.equal(undoExample.removed, false);
    assert.equal(await readFile(fencePath, "utf8"), exampleDoc);

    // F8: Missing bh integrity hash OR duplicate captureId (same file or cross-day) blocks undo
    const f8Day1Ms = Date.parse("2026-12-28T04:00:00Z");
    const f8Day2Ms = Date.parse("2026-12-29T04:00:00Z");
    const f8Day1Path = join(dailyDir, "2026-12-28.md");
    const f8Day2Path = join(dailyDir, "2026-12-29.md");
    const addedF8 = await addQuickCapture({
      config,
      text: "Original capture",
      clientRequestId: "req-f8-1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: f8Day1Ms,
    });
    assert.equal(addedF8.ok, true);
    if (!addedF8.ok) return;

    // Strip bh and add manual edits -> undo MUST refuse
    const rawF8 = await readFile(f8Day1Path, "utf8");
    const strippedBh = rawF8
      .replace(/,"bh":"[0-9a-f]{12}"/, "")
      .replace("Original capture", "Manually rewritten by user")
      .concat("  - user child note\n");
    await writeFile(f8Day1Path, strippedBh, "utf8");
    const undoNoBh = await undoQuickCapture({
      config,
      captureId: addedF8.item.id,
      ledger,
      writer,
      nowMs: f8Day1Ms,
    });
    assert.equal(undoNoBh.ok, false);
    assert.ok((await readFile(f8Day1Path, "utf8")).includes("Manually rewritten by user"));

    // Restore valid entry on day1 AND duplicate same captureId on day2 -> cross-day duplicate blocks undo
    await writeFile(f8Day1Path, rawF8, "utf8");
    await writeFile(f8Day2Path, rawF8, "utf8");
    const undoCrossDup = await undoQuickCapture({
      config,
      captureId: addedF8.item.id,
      ledger,
      writer,
      nowMs: f8Day2Ms,
    });
    assert.equal(undoCrossDup.ok, false);
    assert.ok((await readFile(f8Day1Path, "utf8")).includes(addedF8.item.id));
    assert.ok((await readFile(f8Day2Path, "utf8")).includes(addedF8.item.id));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F10 & F11: daily-journal immediate mode preserves ledger state & recovery, and morning claims render queued until closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f1011-"));
  const paseoHome = join(dir, "paseo-home");
  const dailyDir = join(dir, "daily");
  await mkdir(dailyDir, { recursive: true });

  const makeCfg = (mode: "immediate" | "scheduled"): AskInboxConfig => ({
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: join(dailyDir, "{YYYY-MM-DD}.md"),
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: mode,
      captureMatchPrimaryBot: true,
      projects: [],
    },
  });

  try {
    const ledger = new DispatchLedger({ paseoHome });
    const writer = new SerializedMarkdownWriter({ paseoHome });
    const dayMs = Date.parse("2026-12-20T08:00:00Z");
    // The ledger stamps retries from the system clock, and recovery only scans recent notes.
    setSystemTime(dayMs);
    const immediateCfg = makeCfg("immediate");

    // F10-a: Immediate delivery succeeds -> readCaptureSummary overlays ledger as queued & blocks undo
    const sentRes = await addQuickCapture({
      config: immediateCfg,
      text: "Immediate daily thought",
      clientRequestId: "req-f10-ok",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => ({ botServerId: "srv", botAgentId: "bot-1", botName: "Main" }),
      nowMs: dayMs,
    });
    assert.equal(sentRes.ok, true);
    if (!sentRes.ok) return;
    assert.equal(sentRes.item.status, "queued");

    const summaryAfterSend = await readCaptureSummary({
      config: immediateCfg,
      writer,
      ledger,
      nowMs: dayMs,
    });
    assert.equal(summaryAfterSend.recentCaptures.find((c) => c.id === sentRes.item.id)?.status, "queued");
    assert.equal(summaryAfterSend.pendingCaptureCount, 0);
    const undoQueued = await undoQuickCapture({
      config: immediateCfg,
      captureId: sentRes.item.id,
      ledger,
      writer,
      nowMs: dayMs,
    });
    assert.equal(undoQueued.ok, false);

    // F10-b: Pre-send failure (Bot offline) stays recoverable pending and recovers after cooldown
    const offlineRes = await addQuickCapture({
      config: immediateCfg,
      text: "Offline daily thought",
      clientRequestId: "req-f10-offline",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new BotHandoffPreSendError("未找到主 Bot");
      },
      nowMs: dayMs,
    });
    assert.equal(offlineRes.ok, true);
    if (!offlineRes.ok) return;
    assert.equal(offlineRes.item.status, "pending");

    const summaryOffline = await readCaptureSummary({
      config: immediateCfg,
      writer,
      ledger,
      nowMs: dayMs,
    });
    assert.equal(summaryOffline.pendingCaptureCount, 1);
    assert.ok(typeof summaryOffline.nextPendingCaptureRetryAtMs === "number");

    let recoveredCalls = 0;
    const recovered = await recoverPendingCaptures({
      config: immediateCfg,
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        recoveredCalls += 1;
        return { botServerId: "srv", botAgentId: "bot-1", botName: "Main" };
      },
      nowMs: Date.now() + 180_000,
    });
    assert.equal(recovered.attempted, 1);
    assert.equal(recovered.queued, 1);
    assert.equal(recoveredCalls, 1);

    // F10-c: Ambiguous transport error -> delivery-unknown -> NEVER auto-retried
    const ambigRes = await addQuickCapture({
      config: immediateCfg,
      text: "Ambiguous daily thought",
      clientRequestId: "req-f10-ambig",
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        throw new Error("socket reset mid-send");
      },
      nowMs: dayMs,
    });
    assert.equal(ambigRes.ok, true);
    if (!ambigRes.ok) return;
    assert.equal(ambigRes.item.status, "failed");

    let ambigRetries = 0;
    const noResend = await recoverPendingCaptures({
      config: immediateCfg,
      paseo: {} as never,
      ledger,
      writer,
      deliverToBot: async () => {
        ambigRetries += 1;
        return { botServerId: "srv", botAgentId: "bot-1", botName: "Main" };
      },
      nowMs: Date.now() + 360_000,
    });
    assert.equal(noResend.attempted, 0);
    assert.equal(ambigRetries, 0);

    // F11: In-progress morning claim receipts (:queued / :running) report status="queued" (blocking undo),
    // while :closed receipt reports status="triaged"
    const scheduledCfg = makeCfg("scheduled");
    const dayF11Ms = Date.parse("2026-12-22T08:00:00Z");
    const dayF11Path = join(dailyDir, "2026-12-22.md");
    const addedF11 = await addQuickCapture({
      config: scheduledCfg,
      text: "Claim lifecycle item",
      clientRequestId: "req-f11-1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: dayF11Ms,
    });
    assert.equal(addedF11.ok, true);
    if (!addedF11.ok) return;

    const baseF11 = await readFile(dayF11Path, "utf8");
    await writeFile(
      dayF11Path,
      `${baseF11}\t- → Assistant 待处理 <!-- intake:0123456789abcdef0123456789abcdef:queued:manual -->\n`,
      "utf8",
    );
    const claimedList = await readRecentCaptures({ config: scheduledCfg, writer, nowMs: dayF11Ms });
    assert.equal(claimedList[0]?.status, "queued");
    assert.equal(claimedList[0]?.receiptSummary, "Assistant 待处理");
    const undoClaimed = await undoQuickCapture({
      config: scheduledCfg,
      captureId: addedF11.item.id,
      ledger,
      writer,
      nowMs: dayF11Ms,
    });
    assert.equal(undoClaimed.ok, false);

    await writeFile(
      dayF11Path,
      `${baseF11}\t- → Assistant 处理中 <!-- intake:0123456789abcdef0123456789abcdef:running:manual -->\n`,
      "utf8",
    );
    const runningList = await readRecentCaptures({ config: scheduledCfg, writer, nowMs: dayF11Ms });
    assert.equal(runningList[0]?.status, "queued");
    assert.equal(runningList[0]?.receiptSummary, "Assistant 处理中");

    await writeFile(
      dayF11Path,
      `${baseF11}\t- → 已归入目标 <!-- intake:0123456789abcdef0123456789abcdef:closed:manual -->\n`,
      "utf8",
    );
    const closedList = await readRecentCaptures({ config: scheduledCfg, writer, nowMs: dayF11Ms });
    assert.equal(closedList[0]?.status, "triaged");
    assert.equal(closedList[0]?.receiptSummary, "已归入目标");
  } finally {
    setSystemTime();
    await rm(dir, { recursive: true, force: true });
  }
});
