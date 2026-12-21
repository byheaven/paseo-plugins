import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { formatQuickCaptureReceipt } from "../shared/project-overview";
import {
  addQuickCapture,
  readCaptureSummary,
  recoverPendingCaptures,
  undoQuickCapture,
} from "./capture-store";
import { DispatchLedger } from "./dispatch-ledger";
import { SerializedMarkdownWriter } from "./markdown-writer";
import { ProjectOverviewService } from "./project-overview-service";

function makeAdapterConfig(
  command: string,
  writeMode: "primary" | "replica" | "readonly",
  dispatchMode: "scheduled" | "immediate" = "scheduled",
): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode,
      captureAdapterCommand: command,
      captureDispatchMode: dispatchMode,
      projects: [],
    },
  };
}

test("adapter mode delegates add/list/undo on primary, blocks replica execution, and reports unavailable status on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-adapter-"));
  try {
    const ledger = new DispatchLedger({ paseoHome: dir });
    const writer = new SerializedMarkdownWriter({ paseoHome: dir });

    // Real executable adapter script using Node to prove subprocess stdin/stdout JSON contract end to end.
    const scriptPath = join(dir, "mock-adapter.mjs");
    const storePath = join(dir, "adapter-state.json");
    await writeFile(
      scriptPath,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const stateFile = ${JSON.stringify(storePath)};
const mode = process.argv[2];
const input = JSON.parse(readFileSync(0, "utf8") || "{}");
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { items: [] };

if (mode === "--adapter-add") {
  const dup = state.items.find((i) => i.clientRequestId === input.clientRequestId);
  if (dup) {
    if (dup.text !== input.text) {
      process.stdout.write(JSON.stringify({ ok: false, error: "幂等请求 ID 与不同正文冲突" }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ ok: true, deduplicated: true, item: dup }));
    process.exit(0);
  }
  const item = {
    id: "cap-" + (state.items.length + 1),
    clientRequestId: input.clientRequestId,
    text: input.text,
    status: "pending",
    createdAt: new Date(input.nowMs || Date.now()).toISOString(),
  };
  state.items.unshift(item);
  writeFileSync(stateFile, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ ok: true, deduplicated: false, item }));
} else if (mode === "--adapter-list") {
  process.stdout.write(JSON.stringify({ ok: true, recentCaptures: state.items.slice(0, input.limit || 20) }));
} else if (mode === "--adapter-undo") {
  const idx = state.items.findIndex((i) => i.id === input.captureId);
  if (idx < 0) {
    process.stdout.write(JSON.stringify({ ok: true, removed: false }));
  } else if (state.items[idx].status !== "pending") {
    process.stdout.write(JSON.stringify({ ok: false, error: "该条速记已被认领，无法直接撤销" }));
  } else {
    state.items.splice(idx, 1);
    writeFileSync(stateFile, JSON.stringify(state));
    process.stdout.write(JSON.stringify({ ok: true, removed: true }));
  }
} else {
  process.exit(2);
}
`,
      "utf8",
    );
    await chmod(scriptPath, 0o755);

    const primaryCfg = makeAdapterConfig(scriptPath, "primary", "scheduled");
    const replicaCfg = makeAdapterConfig(scriptPath, "replica", "scheduled");

    // 1. Replica MUST never execute the adapter and MUST flag captureStatusUnavailable=true.
    let replicaInvoked = false;
    const replicaSummary = await readCaptureSummary({
      config: replicaCfg,
      writer,
      ledger,
      captureAdapterRunner: async () => {
        replicaInvoked = true;
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(replicaInvoked, false);
    assert.deepEqual(replicaSummary.recentCaptures, []);
    assert.equal(replicaSummary.captureStatusUnavailable, true);

    const replicaAdd = await addQuickCapture({
      config: replicaCfg,
      text: "Blocked on replica",
      clientRequestId: "req-rep-1",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(replicaAdd.ok, false);

    // 2. Primary add -> dedup -> conflict -> list -> undo via real subprocess.
    const added = await addQuickCapture({
      config: primaryCfg,
      text: "First adapter note",
      clientRequestId: "req-1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: Date.parse("2026-12-21T10:00:00Z"),
    });
    assert.equal(added.ok, true);
    if (!added.ok) return;
    assert.equal(added.deduplicated, false);
    assert.equal(added.item.status, "pending");

    const dup = await addQuickCapture({
      config: primaryCfg,
      text: "First adapter note",
      clientRequestId: "req-1",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(dup.ok, true);
    if (dup.ok) assert.equal(dup.deduplicated, true);

    const conflict = await addQuickCapture({
      config: primaryCfg,
      text: "Different text",
      clientRequestId: "req-1",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(conflict.ok, false);

    const listed = await readCaptureSummary({ config: primaryCfg, writer, ledger });
    assert.equal(listed.captureStatusUnavailable, undefined);
    assert.equal(listed.recentCaptures.length, 1);
    assert.equal(listed.recentCaptures[0]?.id, added.item.id);

    // Recovery must be a strict no-op in adapter mode (zero bot wakeups).
    const recovered = await recoverPendingCaptures({
      config: primaryCfg,
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.deepEqual(recovered, { attempted: 0, queued: 0, failed: 0 });

    // Undo succeeds on untouched pending capture, then idempotent false on repeat.
    const undone = await undoQuickCapture({
      config: primaryCfg,
      captureId: added.item.id,
      ledger,
      writer,
    });
    assert.deepEqual(undone, { ok: true, removed: true });
    const undoneAgain = await undoQuickCapture({
      config: primaryCfg,
      captureId: added.item.id,
      ledger,
      writer,
    });
    assert.deepEqual(undoneAgain, { ok: true, removed: false });

    // 3. Adapter failure on primary surfaces captureStatusUnavailable=true instead of fake empty queue.
    const failedSummary = await readCaptureSummary({
      config: primaryCfg,
      writer,
      ledger,
      captureAdapterRunner: async () => {
        throw new Error("adapter crashed");
      },
    });
    assert.deepEqual(failedSummary.recentCaptures, []);
    assert.equal(failedSummary.captureStatusUnavailable, true);

    // 4. Mid-flight widen to immediate mode fails closed in adapter mode.
    const widened = await addQuickCapture({
      config: primaryCfg,
      getLatestConfig: () => makeAdapterConfig(scriptPath, "primary", "immediate"),
      text: "Should block on immediate",
      clientRequestId: "req-imm-1",
      paseo: {} as never,
      ledger,
      writer,
    });
    assert.equal(widened.ok, false);

    // 5. ProjectOverviewService propagates captureStatusUnavailable on replica snapshot.
    const svc = new ProjectOverviewService({
      getConfig: () => replicaCfg,
      paseoHome: dir,
    });
    const fakePaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv-replica", label: "Replica" } }) },
      agents: { list: async () => ({ agents: [] }) },
    } as never;
    const snap = await svc.getSnapshot(fakePaseo);
    assert.equal(snap.captureStatusUnavailable, true);
    assert.deepEqual(snap.recentCaptures, []);
    svc.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("daily-journal comment-free receipts distinguish waiting prefixes from finished receipts accurately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-clean-receipt-"));
  try {
    const dailyDir = join(dir, "daily");
    await mkdir(dailyDir, { recursive: true });
    const template = join(dailyDir, "{YYYY-MM-DD}.md");
    const cfg: AskInboxConfig = {
      ...DEFAULT_ASK_INBOX_CONFIG,
      projectOverview: {
        ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
        enabled: true,
        writeMode: "primary",
        captureDailyTemplate: template,
        captureTimeZone: "UTC",
        captureSectionHeading: "## Quick Capture",
        captureDispatchMode: "scheduled",
        projects: [],
      },
    };
    const ledger = new DispatchLedger({ paseoHome: dir });
    const writer = new SerializedMarkdownWriter({ paseoHome: dir });
    const nowMs = Date.parse("2026-12-21T08:00:00Z");
    const dayPath = join(dailyDir, "2026-12-21.md");

    const add1 = await addQuickCapture({
      config: cfg,
      text: "Waiting item",
      clientRequestId: "req-w1",
      paseo: {} as never,
      ledger,
      writer,
      nowMs,
    });
    const add2 = await addQuickCapture({
      config: cfg,
      text: "Finished item mentioning wait",
      clientRequestId: "req-w2",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: nowMs + 1000,
    });
    assert.equal(add1.ok && add2.ok, true);
    if (!add1.ok || !add2.ok) return;

    const raw = await readFile(dayPath, "utf8");
    const updated = raw
      .replace(
        /- Waiting item([^\n]*)\n/,
        "- Waiting item$1\n\t- → 处理中：已派发工作区\n",
      )
      .replace(
        /- Finished item mentioning wait([^\n]*)\n/,
        "- Finished item mentioning wait$1\n\t- → 已归档，无需等待\n",
      );
    await writeFile(dayPath, updated, "utf8");

    const summary = await readCaptureSummary({ config: cfg, writer, ledger, nowMs });
    const byId = new Map(summary.recentCaptures.map((c) => [c.id, c]));
    assert.equal(byId.get(add1.item.id)?.status, "queued");
    assert.equal(byId.get(add1.item.id)?.receiptSummary, "处理中：已派发工作区");
    assert.equal(byId.get(add2.item.id)?.status, "triaged");
    assert.equal(byId.get(add2.item.id)?.receiptSummary, "已归档，无需等待");

    // Undo must be blocked on comment-free waiting receipt too.
    const undoWait = await undoQuickCapture({
      config: cfg,
      captureId: add1.item.id,
      ledger,
      writer,
      nowMs,
    });
    assert.equal(undoWait.ok, false);

    // F13: preserve baseline Chinese in-progress phrases and avoid doubled `处理中 · 处理中：` formatting.
    const add3 = await addQuickCapture({
      config: cfg,
      text: "Baseline phrase item",
      clientRequestId: "req-w3",
      paseo: {} as never,
      ledger,
      writer,
      nowMs: nowMs + 2000,
    });
    assert.equal(add3.ok, true);
    if (add3.ok) {
      const raw2 = await readFile(dayPath, "utf8");
      await writeFile(
        dayPath,
        raw2.replace(
          /- Baseline phrase item([^\n]*)\n/,
          "- Baseline phrase item$1\n\t- → 还在处理中\n",
        ),
        "utf8",
      );
      const summary2 = await readCaptureSummary({ config: cfg, writer, ledger, nowMs });
      const item3 = summary2.recentCaptures.find((c) => c.id === add3.item.id);
      assert.equal(item3?.status, "queued");
    }

    assert.equal(
      formatQuickCaptureReceipt(
        { id: "c1", text: "跟进项", status: "queued", createdAt: "2026-12-21T00:00:00Z", receiptSummary: "处理中：跟进" },
        "scheduled",
      ),
      "处理中 · 跟进：「跟进项」",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("F10: hot config changes before adapter spawn cancel execution across snapshot and undo", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-f10-"));
  try {
    const cmd = "/usr/local/bin/mock-adapter";
    let currentCfg = makeAdapterConfig(cmd, "primary", "scheduled");
    let adapterCalls = 0;

    // 1. Primary -> replica while getSnapshot awaits hosts.list(): adapter MUST NOT run!
    let resolveHosts!: (val: unknown) => void;
    let hostCalls = 0;
    const svc = new ProjectOverviewService({
      getConfig: () => currentCfg,
      paseoHome: dir,
      captureAdapterRunner: async () => {
        adapterCalls += 1;
        return { stdout: JSON.stringify({ ok: true, recentCaptures: [] }), stderr: "" };
      },
    });
    const fakePaseo = {
      hosts: {
        list: () => {
          hostCalls += 1;
          if (hostCalls === 1) {
            return new Promise((r) => { resolveHosts = r; });
          }
          return Promise.resolve({ self: { serverId: "srv-a", label: "Host A" }, hosts: [] });
        },
      },
      agents: { list: async () => ({ agents: [] }) },
    } as never;
    const snapPromise = svc.getSnapshot(fakePaseo);
    currentCfg = makeAdapterConfig(cmd, "replica", "scheduled");
    resolveHosts({ self: { serverId: "srv-a", label: "Host A" } });
    const snap = await snapPromise;
    assert.equal(adapterCalls, 0);
    assert.equal(snap.captureStatusUnavailable, true);
    svc.dispose();

    // 2. Adapter removed / switched to immediate while undoQuickCapture awaits ledger lookup: adapter MUST NOT run!
    const ledger = new DispatchLedger({ paseoHome: dir });
    const writer = new SerializedMarkdownWriter({ paseoHome: dir });
    let undoCfg = makeAdapterConfig(cmd, "primary", "scheduled");
    const slowLedger = {
      ...ledger,
      latestForItem: async () => {
        undoCfg = makeAdapterConfig("", "primary", "immediate");
        return undefined;
      },
    } as unknown as DispatchLedger;
    const undoRes = await undoQuickCapture({
      config: makeAdapterConfig(cmd, "primary", "scheduled"),
      getLatestConfig: () => undoCfg,
      captureId: "cap-1",
      ledger: slowLedger,
      writer,
      captureAdapterRunner: async () => {
        adapterCalls += 1;
        return { stdout: JSON.stringify({ ok: true, removed: true }), stderr: "" };
      },
    });
    assert.equal(undoRes.ok, false);
    assert.equal(adapterCalls, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
