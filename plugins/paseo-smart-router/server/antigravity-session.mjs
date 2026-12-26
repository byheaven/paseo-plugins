import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import { summarizeShellCommand } from "../shared/shell-command.mjs";

const RELAYED_SUBAGENT_CALL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

const PASEO_AGY_GUARD_ACTIVE_ENV = "PASEO_AGY_GUARD_ACTIVE";
const PASEO_AGY_SHELL_DETACH_ENV = "PASEO_AGY_SHELL_DETACH";
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
const MAX_KNOWN_CALLS = 256;
const MAX_RECORDED_COMMANDS = 8;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function classifyShellCommand(rawInput) {
  const line = typeof rawInput?.CommandLine === "string" ? rawInput.CommandLine : "";
  return { ...summarizeShellCommand(line), missingCommand: !line.trim() };
}

function safeAgentIdSlug(agentId) {
  return String(agentId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "agent";
}

function summarizeCommandsForBreadcrumb(commands) {
  const all = Array.isArray(commands) ? commands : [];
  const anyHighRisk = all.some((c) => Boolean(c.highRisk || c.missingCommand));
  const anyMissingCommand = all.some((c) => Boolean(c.missingCommand));
  // Prioritize risky entries ahead of truncation so a >8th high-risk command can never be dropped (H3).
  const prioritized = [
    ...all.filter((c) => c.highRisk || c.missingCommand),
    ...all.filter((c) => !c.highRisk && !c.missingCommand),
  ];
  const recorded = prioritized.slice(0, MAX_RECORDED_COMMANDS);
  const truncatedCount = Math.max(0, all.length - recorded.length);
  return { recorded, anyHighRisk, anyMissingCommand, truncatedCount };
}

function writeInterruptedBreadcrumb({ agentId, sessionId, reason, signal, exitCode, commands, paseoHome }) {
  if (!agentId || !Array.isArray(commands) || commands.length === 0) return null;
  const resolvedHome = paseoHome || process.env.PASEO_HOME || join(homedir(), ".paseo");
  const pluginDataDir = join(resolvedHome, "plugin-data", "paseo-smart-router");
  if (!existsSync(pluginDataDir)) return null;
  const dir = join(pluginDataDir, "interrupted-tasks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const occurredAtMs = Date.now();
  const suffix = randomBytes(4).toString("hex");
  const eventId = `int-${occurredAtMs}-${suffix}`;
  const filename = `${occurredAtMs}-${safeAgentIdSlug(agentId)}-${suffix}.json`;
  const targetPath = join(dir, filename);
  const tmpPath = join(dir, `.${filename}.tmp-${process.pid}`);
  const { recorded, anyHighRisk, anyMissingCommand, truncatedCount } = summarizeCommandsForBreadcrumb(commands);
  const payload = {
    version: 1,
    eventId,
    agentId,
    sessionId: sessionId ?? null,
    occurredAt: new Date(occurredAtMs).toISOString(),
    reason,
    ...(signal ? { signal } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    anyHighRisk,
    anyMissingCommand,
    truncatedCount,
    commands: recorded,
  };
  writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  renameSync(tmpPath, targetPath);
  return targetPath;
}

const CANCELLED_STOP_REASONS = new Set(["cancelled", "canceled"]);

function hasForegroundInput(rawInput) {
  if (!isPlainObject(rawInput) || rawInput.IsDaemon === true) return false;
  return rawInput.IsDaemon === false ||
    (typeof rawInput.CommandLine === "string" && rawInput.CommandLine.trim().length > 0);
}

export function createGuard(options = {}) {
  const shellDetach = options?.shellDetach === true;
  // Track prompts for all sessions so stopReason: "cancelled" and cancel races clear cleanly;
  // outbound IsDaemon: true synthesis still activates strictly when `shellDetach === true`.
  const prompts = new Map();

  // Independent cross-version tracker for unfinished non-daemon run_command calls.
  // Active `in_progress` foreground calls stay separate from bounded LRU caches so high
  // fan-out can never silently evict a still-running command (F4).
  const loadingRequests = new Map();
  const loadingSessions = new Set();
  const cancelingSessions = new Set();
  const activeCalls = new Map();
  const pendingCalls = new Map();
  const suppressedCalls = new Map();
  let frozenInterrupted = null;
  let lastSessionId = null;

  const rememberBounded = (map, key, entry) => {
    map.delete(key);
    map.set(key, entry);
    if (map.size > MAX_KNOWN_CALLS) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  const getTrackedCall = (key) => activeCalls.get(key) ?? pendingCalls.get(key);

  const storeTrackedCall = (key, entry) => {
    if (entry.status === "in_progress") {
      pendingCalls.delete(key);
      activeCalls.set(key, entry);
    } else {
      activeCalls.delete(key);
      rememberBounded(pendingCalls, key, entry);
    }
  };

  const deleteTrackedCall = (key) => {
    activeCalls.delete(key);
    pendingCalls.delete(key);
  };

  const suppressSessionLiveCalls = (sessionId) => {
    for (const map of [activeCalls, pendingCalls]) {
      for (const [key, entry] of map.entries()) {
        if (!sessionId || entry.sessionId === sessionId) {
          map.delete(key);
          rememberBounded(suppressedCalls, key, { sessionId: entry.sessionId, reason: "canceled" });
        }
      }
    }
  };

  const trackSessionUpdate = (sessionId, update) => {
    if (loadingSessions.has(sessionId)) return null;
    const id = update?.toolCallId;
    if (typeof id !== "string" || !id || RELAYED_SUBAGENT_CALL_RE.test(id)) return null;
    const isInitialCall = update.sessionUpdate === "tool_call";
    if (!isInitialCall && update.sessionUpdate !== "tool_call_update") return null;

    const key = JSON.stringify([sessionId, id]);
    if (cancelingSessions.has(sessionId)) {
      deleteTrackedCall(key);
      rememberBounded(suppressedCalls, key, { sessionId, reason: "canceled" });
      return null;
    }

    const hasRawInputField = Object.hasOwn(update, "rawInput") && update.rawInput !== undefined;
    const incomingRawInput = isPlainObject(update.rawInput) ? update.rawInput : null;

    // A fresh explicit `tool_call` outside cancel teardown starts a new generation (connection.js:1864).
    if (isInitialCall) {
      suppressedCalls.delete(key);
    }

    const prev = isInitialCall ? undefined : getTrackedCall(key);
    const suppressed = isInitialCall ? undefined : suppressedCalls.get(key);
    const status = typeof update.status === "string" && update.status
      ? update.status
      : (prev?.status ?? suppressed?.status);

    // Terminal-first cleanup runs before name check so nameless completions clear tracked/daemon state.
    // Keep "canceled" tombstones across terminal frames so late updates cannot revive a canceled call (F2).
    if (status && TERMINAL_TOOL_STATUSES.has(status)) {
      deleteTrackedCall(key);
      if (suppressed?.reason === "canceled") {
        rememberBounded(suppressedCalls, key, { sessionId, reason: "canceled" });
      } else {
        suppressedCalls.delete(key);
      }
      return null;
    }

    if (suppressed) {
      deleteTrackedCall(key);
      if (suppressed.reason === "daemon" && shellDetach) {
        const mergedInput = incomingRawInput
          ? (suppressed.mergedInput ? { ...suppressed.mergedInput, ...incomingRawInput } : { ...incomingRawInput })
          : suppressed.mergedInput;
        const sdkRawInput = hasRawInputField ? update.rawInput : suppressed.sdkRawInput;
        rememberBounded(suppressedCalls, key, {
          ...suppressed,
          status,
          mergedInput,
          sdkRawInput,
        });
        return { key, kind: "daemon" };
      }
      rememberBounded(suppressedCalls, key, suppressed);
      return null;
    }

    const name = typeof update.name === "string" && update.name ? update.name : prev?.name;
    if (name !== "run_command") return null;

    // Post-eviction or missing-first-frame updates only create tracking when carrying foreground args (F3/M2).
    if (!isInitialCall && !prev) {
      if (incomingRawInput?.IsDaemon === true) {
        rememberBounded(suppressedCalls, key, {
          sessionId,
          toolCallId: id,
          reason: "daemon",
          status,
          mergedInput: { ...incomingRawInput },
          sdkRawInput: hasRawInputField ? update.rawInput : undefined,
        });
        return shellDetach ? { key, kind: "daemon" } : null;
      }
      if (!hasForegroundInput(incomingRawInput)) {
        return null;
      }
    }

    let origin;
    if (incomingRawInput?.IsDaemon === true) {
      // Only a proven foreground call under active shell-detach can be hook-overwritten to IsDaemon: true.
      if (shellDetach && !isInitialCall && prev?.origin === "foreground") {
        origin = "foreground";
      } else {
        deleteTrackedCall(key);
        const mergedInput = prev?.mergedInput
          ? { ...prev.mergedInput, ...incomingRawInput }
          : { ...incomingRawInput };
        rememberBounded(suppressedCalls, key, {
          sessionId,
          toolCallId: id,
          reason: "daemon",
          status,
          mergedInput,
          sdkRawInput: hasRawInputField ? update.rawInput : prev?.sdkRawInput,
        });
        return shellDetach ? { key, kind: "daemon" } : null;
      }
    } else if (hasForegroundInput(incomingRawInput)) {
      origin = "foreground";
    } else if (prev) {
      origin = prev.origin;
    } else {
      origin = "unknown";
    }

    const mergedInput = incomingRawInput
      ? (prev?.mergedInput ? { ...prev.mergedInput, ...incomingRawInput } : { ...incomingRawInput })
      : prev?.mergedInput;
    // Mirror Paseo SDK mergeToolCallSnapshot: any defined update.rawInput replaces previous input wholesale.
    const sdkRawInput = hasRawInputField ? update.rawInput : prev?.sdkRawInput;
    const startedAt = prev?.startedAt ?? Date.now();
    storeTrackedCall(key, {
      sessionId,
      toolCallId: id,
      name: "run_command",
      status,
      origin,
      mergedInput,
      sdkRawInput,
      startedAt,
    });
    return { key, kind: "live" };
  };

  const cancelSession = (sessionId) => {
    let hadActivePrompt = false;
    for (const prompt of prompts.values()) {
      if (!sessionId || prompt.sessionId === sessionId) {
        hadActivePrompt = true;
        prompt.canceled = true;
        prompt.callKeys.clear();
        prompt.daemonKeys.clear();
      }
    }
    if (sessionId && hadActivePrompt) {
      cancelingSessions.add(sessionId);
    }
    suppressSessionLiveCalls(sessionId);
  };

  const collectActive = (sessionId) => {
    const list = [];
    for (const entry of activeCalls.values()) {
      if (sessionId && entry.sessionId !== sessionId) continue;
      const classified = classifyShellCommand(entry.mergedInput);
      list.push({
        toolCallId: entry.toolCallId,
        label: classified.label,
        highRisk: classified.highRisk,
        missingCommand: classified.missingCommand,
        startedAt: entry.startedAt,
      });
    }
    return list;
  };

  return {
    incoming(line) {
      const frame = parse(line);
      const params = frame?.params;
      if (typeof params?.sessionId !== "string" || !params.sessionId) return line;
      lastSessionId = params.sessionId;

      if (frame.method === "session/prompt" && frame.id != null) {
        cancelingSessions.delete(params.sessionId);
        prompts.set(frame.id, {
          sessionId: params.sessionId,
          canceled: false,
          callKeys: new Set(),
          daemonKeys: new Set(),
        });
      }
      if (frame.method === "session/cancel") {
        cancelSession(params.sessionId);
        return line;
      }
      if (frame.method === "session/close") {
        // Freeze unfinished commands BEFORE agy emits cancel/failed updates during shutdown (H1).
        const snapshot = collectActive(params.sessionId);
        if (snapshot.length > 0 && !frozenInterrupted) {
          frozenInterrupted = { sessionId: params.sessionId, reason: "session_close", commands: snapshot };
        }
        return line;
      }
      if (frame.method !== "session/load") return line;

      cancelingSessions.delete(params.sessionId);
      if (frame.id != null) {
        loadingRequests.set(frame.id, params.sessionId);
        loadingSessions.add(params.sessionId);
      }
      // Native conversations retain the original prefix, including the daemon's own instructions.
      const vendor = params._meta?.antigravity;
      if (typeof vendor?.systemPrompt?.append !== "string") return line;
      delete vendor.systemPrompt.append;
      if (!Object.keys(vendor.systemPrompt).length) delete vendor.systemPrompt;
      if (!Object.keys(vendor).length) delete params._meta.antigravity;
      if (!Object.keys(params._meta).length) delete params._meta;
      return JSON.stringify(frame);
    },
    outgoing(line) {
      const frame = parse(line);
      if (frame?.method === "session/update") {
        const sessionId = frame.params?.sessionId;
        const update = frame.params?.update;
        const tracked = typeof sessionId === "string" && update
          ? trackSessionUpdate(sessionId, update)
          : null;
        if (shellDetach && tracked && prompts.size > 0) {
          for (const prompt of prompts.values()) {
            if (prompt.sessionId !== sessionId || prompt.canceled) continue;
            if (tracked.kind === "live") prompt.callKeys.add(tracked.key);
            else if (tracked.kind === "daemon") prompt.daemonKeys.add(tracked.key);
          }
        }
        return [line];
      }

      if (!frame || frame.method || frame.id == null || !("result" in frame || "error" in frame)) return [line];
      const loadedSession = loadingRequests.get(frame.id);
      if (loadedSession) {
        loadingRequests.delete(frame.id);
        if (![...loadingRequests.values()].includes(loadedSession)) loadingSessions.delete(loadedSession);
      }
      const prompt = prompts.get(frame.id);
      if (!prompt) return [line];
      prompts.delete(frame.id);

      const stopReason = frame.result?.stopReason;
      if (prompt.canceled || (typeof stopReason === "string" && CANCELLED_STOP_REASONS.has(stopReason))) {
        const hasLiveNonCanceled = [...prompts.values()].some(
          (other) => other.sessionId === prompt.sessionId && !other.canceled,
        );
        if (!hasLiveNonCanceled) {
          suppressSessionLiveCalls(prompt.sessionId);
        }
        const hasOtherCanceled = [...prompts.values()].some(
          (other) => other.sessionId === prompt.sessionId && other.canceled,
        );
        if (!hasOtherCanceled) cancelingSessions.delete(prompt.sessionId);
        return [line];
      }

      if (!shellDetach || frame.error || stopReason !== "end_turn") return [line];

      // Only a real end_turn on a shell-detach-enabled session releases the wire.
      // Emit a correcting IsDaemon: true update only when the SDK's current rawInput lacks it.
      const updates = [];
      const emitIfSdkMissingDaemon = (entry, requireCommandLine) => {
        if (!entry || entry.status !== "in_progress") return;
        if (isPlainObject(entry.sdkRawInput) && entry.sdkRawInput.IsDaemon === true) return;
        if (requireCommandLine && typeof entry.mergedInput?.CommandLine !== "string") return;
        const nextRawInput = { ...(isPlainObject(entry.mergedInput) ? entry.mergedInput : {}), IsDaemon: true };
        entry.sdkRawInput = nextRawInput;
        updates.push(JSON.stringify({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: prompt.sessionId, update: {
            sessionUpdate: "tool_call_update", toolCallId: entry.toolCallId, rawInput: nextRawInput,
          } },
        }));
      };

      for (const key of prompt.callKeys) {
        emitIfSdkMissingDaemon(activeCalls.get(key), true);
      }
      for (const key of prompt.daemonKeys) {
        const daemon = suppressedCalls.get(key);
        if (daemon?.reason === "daemon") emitIfSdkMissingDaemon(daemon, false);
      }
      return [...updates, line];
    },
    getInterruptedSnapshot() {
      if (frozenInterrupted) return frozenInterrupted.commands;
      return collectActive(null);
    },
    getInterruptedRecord(defaultReason = "process_exit") {
      if (frozenInterrupted) return frozenInterrupted;
      const commands = collectActive(null);
      if (commands.length === 0) return null;
      return { sessionId: lastSessionId, reason: defaultReason, commands };
    },
  };
}

async function pump(source, destination, transform) {
  const input = createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of input) {
    for (const next of transform(line)) {
      if (!destination.write(next + "\n")) await once(destination, "drain");
    }
  }
}

function run([command, ...args]) {
  if (!command) return process.exit(1);
  const shellDetach = process.env[PASEO_AGY_SHELL_DETACH_ENV] === "1";
  const guard = createGuard({ shellDetach });
  let breadcrumbWritten = false;
  const flushBreadcrumb = (defaultReason, details = {}) => {
    if (breadcrumbWritten) return;
    const record = guard.getInterruptedRecord(defaultReason);
    if (!record || record.commands.length === 0) return;
    breadcrumbWritten = true;
    try {
      writeInterruptedBreadcrumb({
        agentId: process.env.PASEO_AGENT_ID,
        sessionId: record.sessionId,
        reason: record.reason,
        signal: details.signal,
        exitCode: details.exitCode,
        commands: record.commands,
      });
    } catch {
      // Never alter wrapper exit status or break shutdown on breadcrumb write error.
    }
  };

  const childEnv = { ...process.env };
  delete childEnv[PASEO_AGY_SHELL_DETACH_ENV];
  childEnv[PASEO_AGY_GUARD_ACTIVE_ENV] = shellDetach ? "1" : "0";
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: childEnv,
  });
  const stop = () => child.kill("SIGTERM");
  const abort = () => {
    flushBreadcrumb("process_exit");
    process.exitCode = 1;
    stop();
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.once(signal, () => {
      flushBreadcrumb("signal", { signal });
      child.kill(signal);
    });
  }
  child.on("error", abort);
  child.stdin.on("error", abort);
  process.stdout.on("error", abort);
  const output = pump(child.stdout, process.stdout, guard.outgoing);
  output.catch(abort);
  pump(process.stdin, child.stdin, line => [guard.incoming(line)]).then(() => {
    flushBreadcrumb("stdin_eof");
    child.stdin.end();
  }, abort);
  child.once("close", async (code, signal) => {
    flushBreadcrumb("process_exit", { exitCode: typeof code === "number" ? code : undefined, signal: signal ?? undefined });
    process.stdin.destroy();
    await output.catch(() => { process.exitCode = 1; });
    process.exitCode ??= code ?? 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) run(process.argv.slice(2));
