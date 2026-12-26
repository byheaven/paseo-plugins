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

export function createGuard(options = {}) {
  const shellDetach = options?.shellDetach === true;
  // Temporary shell-detach map (retired independently once Paseo v0.22.5 ships #14432).
  // Holds only references (`callKeys`) into canonical `liveCalls` so prompt state never diverges.
  const prompts = new Map();

  // Independent cross-version tracker for unfinished non-daemon run_command calls.
  const loadingRequests = new Map();
  const loadingSessions = new Set();
  const liveCalls = new Map();
  const suppressedCalls = new Map();
  let frozenInterrupted = null;
  let lastSessionId = null;

  const rememberSuppressed = (key, entry) => {
    suppressedCalls.delete(key);
    suppressedCalls.set(key, entry);
    if (suppressedCalls.size > MAX_KNOWN_CALLS) {
      const oldest = suppressedCalls.keys().next().value;
      if (oldest !== undefined) suppressedCalls.delete(oldest);
    }
  };

  const rememberLiveCall = (key, entry) => {
    liveCalls.delete(key);
    liveCalls.set(key, entry);
    if (liveCalls.size > MAX_KNOWN_CALLS) {
      let victim;
      for (const [candidateKey, candidate] of liveCalls.entries()) {
        if (candidate.status !== "in_progress") {
          victim = candidateKey;
          break;
        }
      }
      if (victim === undefined) victim = liveCalls.keys().next().value;
      if (victim !== undefined) liveCalls.delete(victim);
    }
  };

  const trackSessionUpdate = (sessionId, update) => {
    if (loadingSessions.has(sessionId)) return null;
    const id = update?.toolCallId;
    if (typeof id !== "string" || !id || RELAYED_SUBAGENT_CALL_RE.test(id)) return null;
    const isInitialCall = update.sessionUpdate === "tool_call";
    if (!isInitialCall && update.sessionUpdate !== "tool_call_update") return null;

    const key = JSON.stringify([sessionId, id]);
    const hasRawInputField = Object.hasOwn(update, "rawInput") && update.rawInput !== undefined;
    const incomingRawInput = isPlainObject(update.rawInput) ? update.rawInput : null;

    // A fresh explicit `tool_call` starts a new generation, matching Paseo SDK connection.js:1864.
    if (isInitialCall) {
      suppressedCalls.delete(key);
    }

    const prev = isInitialCall ? undefined : liveCalls.get(key);
    const suppressed = isInitialCall ? undefined : suppressedCalls.get(key);
    const status = typeof update.status === "string" && update.status ? update.status : prev?.status;

    // Terminal-first cleanup runs before name check so nameless completions clear active/suppressed entries.
    if (status && TERMINAL_TOOL_STATUSES.has(status)) {
      liveCalls.delete(key);
      suppressedCalls.delete(key);
      return null;
    }

    if (suppressed) {
      rememberSuppressed(key, suppressed);
      liveCalls.delete(key);
      return null;
    }

    const name = typeof update.name === "string" && update.name ? update.name : prev?.name;
    if (name !== "run_command") return null;

    // Post-eviction or missing-first-frame partial updates cannot revive/create unless explicitly non-daemon.
    if (!isInitialCall && !prev) {
      if (incomingRawInput?.IsDaemon === true) {
        rememberSuppressed(key, { sessionId, reason: "daemon" });
        return null;
      }
      if (incomingRawInput?.IsDaemon !== false) {
        return null;
      }
    }

    let origin;
    if (incomingRawInput?.IsDaemon === true) {
      // Only a proven foreground call under active shell-detach can be hook-overwritten to IsDaemon: true.
      if (shellDetach && !isInitialCall && prev?.origin === "foreground") {
        origin = "foreground";
      } else {
        liveCalls.delete(key);
        rememberSuppressed(key, { sessionId, reason: "daemon" });
        return null;
      }
    } else if (incomingRawInput?.IsDaemon === false) {
      origin = "foreground";
    } else if (prev) {
      origin = prev.origin;
    } else if (
      isInitialCall &&
      incomingRawInput &&
      typeof incomingRawInput.CommandLine === "string" &&
      incomingRawInput.CommandLine.trim().length > 0
    ) {
      // agy 1.6.4 sends full pre-hook arguments in `tool_call` and omits `IsDaemon` when false.
      origin = "foreground";
    } else {
      origin = "unknown";
    }

    const mergedInput = incomingRawInput
      ? (prev?.mergedInput ? { ...prev.mergedInput, ...incomingRawInput } : { ...incomingRawInput })
      : prev?.mergedInput;
    // Mirror Paseo SDK mergeToolCallSnapshot: any defined update.rawInput replaces previous input wholesale.
    const sdkRawInput = hasRawInputField ? update.rawInput : prev?.sdkRawInput;
    const startedAt = prev?.startedAt ?? Date.now();
    rememberLiveCall(key, {
      sessionId,
      toolCallId: id,
      name: "run_command",
      status,
      origin,
      mergedInput,
      sdkRawInput,
      startedAt,
    });
    return key;
  };

  const cancelSession = (sessionId) => {
    for (const [promptId, prompt] of prompts.entries()) {
      if (!sessionId || prompt.sessionId === sessionId) prompts.delete(promptId);
    }
    for (const [key, entry] of liveCalls.entries()) {
      if (!sessionId || entry.sessionId === sessionId) {
        liveCalls.delete(key);
        rememberSuppressed(key, { sessionId: entry.sessionId, reason: "canceled" });
      }
    }
  };

  const collectActive = (sessionId) => {
    const list = [];
    for (const entry of liveCalls.values()) {
      if (entry.status !== "in_progress") continue;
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

      if (shellDetach && frame.method === "session/prompt" && frame.id != null) {
        prompts.set(frame.id, { sessionId: params.sessionId, callKeys: new Set() });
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
        const trackedKey = typeof sessionId === "string" && update
          ? trackSessionUpdate(sessionId, update)
          : null;
        if (shellDetach && trackedKey && prompts.size > 0) {
          for (const prompt of prompts.values()) {
            if (prompt.sessionId === sessionId) prompt.callKeys.add(trackedKey);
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
      if (!shellDetach) return [line];
      const prompt = prompts.get(frame.id);
      if (!prompt) return [line];
      prompts.delete(frame.id);
      if (frame.error || frame.result?.stopReason !== "end_turn") return [line];

      // Only a real end_turn on a shell-detach-enabled session releases the wire.
      // Emit a correcting IsDaemon: true update only when the SDK's current rawInput lacks it.
      const updates = [];
      for (const key of prompt.callKeys) {
        const entry = liveCalls.get(key);
        if (!entry || entry.status !== "in_progress") continue;
        if (isPlainObject(entry.sdkRawInput) && entry.sdkRawInput.IsDaemon === true) continue;
        if (typeof entry.mergedInput?.CommandLine !== "string") continue;
        const nextRawInput = { ...entry.mergedInput, IsDaemon: true };
        entry.sdkRawInput = nextRawInput;
        updates.push(JSON.stringify({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: prompt.sessionId, update: {
            sessionUpdate: "tool_call_update", toolCallId: entry.toolCallId, rawInput: nextRawInput,
          } },
        }));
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
