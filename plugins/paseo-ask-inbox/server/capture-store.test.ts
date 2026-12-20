import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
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
        throw new Error("归属 Bot 所在主机当前离线或不可达");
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
        throw new Error("归属 Bot 所在主机当前离线或不可达");
      },
    });
    assert.equal(unsent.ok, true);
    if (!unsent.ok) return;
    const undone = await undoQuickCapture({
      config,
      captureId: unsent.item.id,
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
        throw new Error("归属 Bot 所在主机当前离线或不可达");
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
