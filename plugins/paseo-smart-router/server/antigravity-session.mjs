import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const RELAYED_SUBAGENT_CALL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

// Keep in sync with HIGH_RISK_SHELL_COMMAND_PATTERN in shared/error-retry.ts.
const HIGH_RISK_SHELL_RE =
  /(?:\bgit\s+push\b|\bgh\s+pr\s+(?:merge|create|close)\b|\bgh\s+release\s+create\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bwrangler\s+deploy\b|\bvercel\s+(?:--prod|deploy)\b|\bfly(?:ctl)?\s+deploy\b|\bkubectl\s+(?:apply|delete)\b|\bterraform\s+(?:apply|destroy)\b|\bcurl\b[^\n]*(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b|\bcurl\b[^\n]*(?:-d|--data|--data-raw|--data-binary|--form|-F)\b|\b(?:ssh|scp|rsync)\s+|\bsendmail\b|\brm\s+-[^\s]*r[^\s]*f|\border\b[^\n]*(?:submit|place|cancel|execute))/i;

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
const MAX_KNOWN_CALLS = 256;
const MAX_RECORDED_COMMANDS = 8;

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function sanitizeCommandLabel(commandLine) {
  if (typeof commandLine !== "string" || !commandLine.trim()) return "run_command";
  const firstLine = commandLine.split(/\r?\n/)[0]?.trim() ?? "";
  const tokens = firstLine.match(/"[^"]*"|'[^']*'|[^\s;&|()]+/g) ?? [];
  let idx = 0;
  while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]) || tokens[idx] === "env" || tokens[idx] === "command")) {
    idx += 1;
  }
  const rawExe = (tokens[idx] ?? "").replace(/^['"]|['"]$/g, "");
  const exe = rawExe ? basename(rawExe).slice(0, 32) : "";
  if (!exe) return "run_command";

  const nextRaw = (tokens[idx + 1] ?? "").replace(/^['"]|['"]$/g, "");
  let arg = "";
  if (
    nextRaw &&
    !nextRaw.startsWith("-") &&
    !nextRaw.includes("=") &&
    !nextRaw.includes("://") &&
    !nextRaw.includes("@") &&
    !/^[${`~]/.test(nextRaw)
  ) {
    arg = basename(nextRaw).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 36);
  }
  return (arg ? `${exe} ${arg}` : exe).slice(0, 72);
}

function classifyShellCommand(rawInput) {
  const commandLine = typeof rawInput?.CommandLine === "string" ? rawInput.CommandLine : "";
  const missingCommand = commandLine.trim().length === 0;
  return {
    label: sanitizeCommandLabel(commandLine),
    highRisk: missingCommand || HIGH_RISK_SHELL_RE.test(commandLine),
    missingCommand,
  };
}

function safeAgentIdSlug(agentId) {
  return String(agentId).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "agent";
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
  const payload = {
    version: 1,
    eventId,
    agentId,
    sessionId: sessionId ?? null,
    occurredAt: new Date(occurredAtMs).toISOString(),
    reason,
    ...(signal ? { signal } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    commands: commands.slice(0, MAX_RECORDED_COMMANDS),
  };
  writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  renameSync(tmpPath, targetPath);
  return targetPath;
}

export function createGuard() {
  // Temporary shell-detach map (retired independently once Paseo v0.22.5 ships #14432).
  const prompts = new Map();

  // Independent cross-version tracker for unfinished non-daemon run_command calls.
  const loadingRequests = new Map();
  const loadingSessions = new Set();
  const knownCalls = new Map();
  const activeCommands = new Map();
  let frozenInterrupted = null;
  let lastSessionId = null;

  const rememberCall = (id, entry) => {
    knownCalls.delete(id);
    knownCalls.set(id, entry);
    if (knownCalls.size > MAX_KNOWN_CALLS) {
      const oldest = knownCalls.keys().next().value;
      if (oldest !== undefined) knownCalls.delete(oldest);
    }
  };

  const trackSessionUpdate = (sessionId, update) => {
    if (loadingSessions.has(sessionId)) return;
    const id = update?.toolCallId;
    if (typeof id !== "string" || !id || RELAYED_SUBAGENT_CALL_RE.test(id)) return;
    if (!["tool_call", "tool_call_update"].includes(update.sessionUpdate)) return;

    const prev = knownCalls.get(id);
    const name = typeof update.name === "string" && update.name ? update.name : prev?.name;
    if (name !== "run_command") return;

    const status = typeof update.status === "string" && update.status ? update.status : prev?.status;
    const rawInput = update.rawInput && typeof update.rawInput === "object" ? update.rawInput : prev?.rawInput;
    const originalIsDaemon = rawInput?.IsDaemon === true || prev?.originalIsDaemon === true;
    const startedAt = prev?.startedAt ?? Date.now();
    const nextEntry = { sessionId, name, status, rawInput, originalIsDaemon, startedAt };

    if (originalIsDaemon || (status && TERMINAL_TOOL_STATUSES.has(status))) {
      activeCommands.delete(id);
      knownCalls.delete(id);
      return;
    }

    rememberCall(id, nextEntry);
    if (status === "in_progress") {
      const classified = classifyShellCommand(rawInput);
      activeCommands.set(id, {
        toolCallId: id,
        sessionId,
        label: classified.label,
        highRisk: classified.highRisk,
        missingCommand: classified.missingCommand,
        startedAt,
      });
    }
  };

  const clearSessionCommands = (sessionId) => {
    for (const [id, entry] of activeCommands.entries()) {
      if (!sessionId || entry.sessionId === sessionId) activeCommands.delete(id);
    }
    for (const [id, entry] of knownCalls.entries()) {
      if (!sessionId || entry.sessionId === sessionId) knownCalls.delete(id);
    }
  };

  const collectActive = (sessionId) => {
    const list = [];
    for (const entry of activeCommands.values()) {
      if (!sessionId || entry.sessionId === sessionId) {
        list.push({
          toolCallId: entry.toolCallId,
          label: entry.label,
          highRisk: entry.highRisk,
          missingCommand: entry.missingCommand,
          startedAt: entry.startedAt,
        });
      }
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
        prompts.set(frame.id, { sessionId: params.sessionId, commands: new Map() });
      }
      if (frame.method === "session/cancel") {
        clearSessionCommands(params.sessionId);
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
        if (typeof sessionId === "string" && update) {
          trackSessionUpdate(sessionId, update);
        }
        if (!prompts.size) return [line];
        const id = update?.toolCallId;
        if (typeof id !== "string" || !["tool_call", "tool_call_update"].includes(update.sessionUpdate)) return [line];
        for (const { sessionId: promptSessionId, commands } of prompts.values()) {
          if (promptSessionId !== sessionId) continue;
          const previous = commands.get(id);
          if (update.name !== "run_command" && (update.name || !previous)) continue;
          const status = update.status ?? previous?.status;
          const input = update.rawInput ?? previous?.input;
          if (status === "completed" || status === "failed" || input?.IsDaemon === true) commands.delete(id);
          else if (typeof input?.CommandLine === "string") commands.set(id, { status, input });
        }
        return [line];
      }

      if (frame && !frame.method && frame.id != null && (frame.result || frame.error)) {
        const loadedSession = loadingRequests.get(frame.id);
        if (loadedSession) {
          loadingRequests.delete(frame.id);
          let stillLoading = false;
          for (const sid of loadingRequests.values()) {
            if (sid === loadedSession) {
              stillLoading = true;
              break;
            }
          }
          if (!stillLoading) loadingSessions.delete(loadedSession);
        }
      }

      if (!prompts.size) return [line];
      if (frame?.method || frame?.id == null || (!frame.result && !frame.error)) return [line];
      const prompt = prompts.get(frame.id);
      if (!prompt) return [line];
      prompts.delete(frame.id);
      if (frame.error || frame.result?.stopReason !== "end_turn") return [line];

      // agy reports the pre-hook arguments. Only a real end_turn proves it released the wire.
      // Correct the input before the SDK evaluates deferred tools. Never synthesize completion.
      const updates = [];
      for (const [toolCallId, { status, input }] of prompt.commands) {
        if (status !== "in_progress") continue;
        updates.push(JSON.stringify({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: prompt.sessionId, update: {
            sessionUpdate: "tool_call_update", toolCallId, rawInput: { ...input, IsDaemon: true },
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
  const guard = createGuard();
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

  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, PASEO_AGY_GUARD_ACTIVE: "1" },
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
