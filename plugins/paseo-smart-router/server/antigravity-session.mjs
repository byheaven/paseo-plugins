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

// Keep aligned with HIGH_RISK_SHELL_COMMAND_PATTERN in shared/error-retry.ts, plus flag-aware parsing below.
const HIGH_RISK_SHELL_RE =
  /(?:\bgit\s+push\b|\bgh\s+pr\s+(?:merge|create|close)\b|\bgh\s+release\s+create\b|\b(?:npm|pnpm|yarn|bun)\s+publish\b|\bwrangler\s+deploy\b|\bvercel\s+(?:--prod|deploy)\b|\bfly(?:ctl)?\s+deploy\b|\bkubectl\s+(?:apply|delete)\b|\bterraform\s+(?:apply|destroy)\b|\bcurl\b[^\n]*(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b|\bcurl\b[^\n]*(?:-d|--data|--data-raw|--data-binary|--form|-F)\b|\b(?:ssh|scp|rsync)\s+|\bsendmail\b|\brm\s+-[^\s]*r[^\s]*f|\border\b[^\n]*(?:submit|place|cancel|execute))/i;

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled"]);
const MAX_KNOWN_CALLS = 256;
const MAX_RECORDED_COMMANDS = 8;

const SAFE_CLI_VERBS = new Map([
  ["git", new Set(["status", "diff", "log", "fetch", "pull", "push", "commit", "checkout", "switch", "merge", "rebase", "worktree", "branch", "tag", "reset", "clean"])],
  ["gh", new Set(["pr", "run", "issue", "release", "repo", "api"])],
  ["npm", new Set(["test", "run", "ci", "install", "build", "pack", "publish", "exec"])],
  ["pnpm", new Set(["test", "run", "install", "build", "publish", "exec"])],
  ["yarn", new Set(["test", "run", "install", "build", "publish"])],
  ["bun", new Set(["test", "run", "install", "build", "publish", "x"])],
  ["paseo", new Set(["plugin", "schedule", "ls", "provider", "daemon", "usage", "project"])],
  ["agy", new Set(["acp", "plugin", "usage", "conversations", "models"])],
  ["kubectl", new Set(["get", "describe", "logs", "apply", "delete", "rollout"])],
  ["terraform", new Set(["plan", "apply", "destroy", "init", "validate"])],
  ["docker", new Set(["build", "run", "ps", "logs", "compose", "push"])],
  ["xcodebuild", new Set(["test", "build", "archive", "clean"])],
  ["cargo", new Set(["test", "build", "check", "clippy", "run", "publish"])],
]);

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const PKG_VALUE_FLAGS = new Set(["-C", "--cwd", "--prefix", "--dir"]);
const WRAPPER_EXES = new Set(["env", "command", "nohup", "time", "nice", "timeout"]);

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function unquote(token) {
  if (!token) return "";
  if ((token.startsWith("\"") && token.endsWith("\"")) || (token.startsWith("'") && token.endsWith("'"))) {
    return token.slice(1, -1);
  }
  return token;
}

function stripHeredocBodies(commandLine) {
  const lines = commandLine.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/(?:^|[ \t])<<(-?)[ \t]*(['"]?)([A-Za-z0-9_]+)\2(?=[ \t]|$)/);
    if (!m) continue;
    let end = i + 1;
    while (end < lines.length && (m[1] ? lines[end].replace(/^\t+/, "") : lines[end]) !== m[3]) end += 1;
    if (end < lines.length) {
      lines.fill("", i + 1, end + 1);
      i = end;
    }
  }
  return lines.join("\n");
}

function splitCommandSegments(commandLine) {
  const cleaned = stripHeredocBodies(commandLine).replace(/\\\r?\n/g, " ");
  const tokens = cleaned.match(/"[^"]*"|'[^']*'|&&|\|\||[;&|\n()]|[^\s;&|()]+/g) ?? [];
  const segments = [];
  let cur = [];
  for (const tok of tokens) {
    if (tok === "&&" || tok === "||" || tok === ";" || tok === "|" || tok === "\n" || tok === "(" || tok === ")") {
      if (cur.length > 0) {
        segments.push(cur);
        cur = [];
      }
    } else {
      cur.push(tok);
    }
  }
  if (cur.length > 0) segments.push(cur);
  return segments;
}

function extractLeadingCommand(segment) {
  let i = 0;
  let sawSudo = false;
  while (i < segment.length) {
    const raw = unquote(segment[i]);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      i += 1;
      continue;
    }
    const exe = basename(raw).toLowerCase();
    if (exe === "sudo") {
      sawSudo = true;
      i += 1;
      while (i < segment.length && segment[i].startsWith("-")) {
        const flag = segment[i];
        i += (flag === "-u" || flag === "-g" || flag === "-C" || flag === "-p") ? 2 : 1;
      }
      continue;
    }
    if (WRAPPER_EXES.has(exe)) {
      i += 1;
      if (exe === "timeout" && i < segment.length && !segment[i].startsWith("-")) i += 1;
      while (i < segment.length && segment[i].startsWith("-")) {
        const flag = segment[i];
        i += (flag === "-u" || flag === "-C" || flag === "-s" || flag === "-k" || flag === "-n") ? 2 : 1;
      }
      continue;
    }
    return { exe, args: segment.slice(i + 1).map(unquote), sawSudo };
  }
  return { exe: "", args: [], sawSudo };
}

function positionalArgs(args, valueFlags) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (valueFlags.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

function isSegmentHighRisk(segment) {
  const { exe, args, sawSudo } = extractLeadingCommand(segment);
  if (sawSudo) return true;
  if (!exe) return false;
  if (exe === "ssh" || exe === "scp" || exe === "rsync" || exe === "sendmail") return true;

  if (exe === "git") {
    const pos = positionalArgs(args, GIT_VALUE_FLAGS);
    return pos[0] === "push";
  }
  if (exe === "gh") {
    const pos = positionalArgs(args, GH_VALUE_FLAGS);
    if (pos[0] === "pr" && (pos[1] === "merge" || pos[1] === "create" || pos[1] === "close")) return true;
    if (pos[0] === "release" && pos[1] === "create") return true;
    return false;
  }
  if (exe === "npm" || exe === "pnpm" || exe === "yarn" || exe === "bun") {
    const pos = positionalArgs(args, PKG_VALUE_FLAGS);
    return pos[0] === "publish";
  }
  if (exe === "wrangler" || exe === "fly" || exe === "flyctl") {
    const pos = positionalArgs(args, new Set(["-c", "--config", "-e", "--env", "-a", "--app"]));
    return pos[0] === "deploy";
  }
  if (exe === "vercel") {
    return args.includes("--prod") || positionalArgs(args, new Set(["--scope", "--cwd"]))[0] === "deploy";
  }
  if (exe === "kubectl") {
    const pos = positionalArgs(args, new Set(["-n", "--namespace", "--context", "-f", "--filename"]));
    return pos[0] === "apply" || pos[0] === "delete";
  }
  if (exe === "terraform") {
    const pos = positionalArgs(args, new Set(["-chdir"]));
    return pos[0] === "apply" || pos[0] === "destroy";
  }
  if (exe === "rm") {
    let recursive = false;
    let force = false;
    for (const a of args) {
      if (a === "--") break;
      if (a === "--recursive") recursive = true;
      else if (a === "--force") force = true;
      else if (a.startsWith("-") && !a.startsWith("--")) {
        if (a.includes("r") || a.includes("R")) recursive = true;
        if (a.includes("f")) force = true;
      }
    }
    return recursive && force;
  }
  if (exe === "curl") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i];
      if (a === "-d" || a === "--data" || a === "--data-raw" || a === "--data-binary" || a === "--form" || a === "-F") return true;
      if (a === "-X" || a === "--request") {
        const method = (args[i + 1] ?? "").toUpperCase();
        if (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE") return true;
      }
      if (/^-(?:X|request)(?:POST|PUT|PATCH|DELETE)$/i.test(a)) return true;
    }
    return false;
  }
  if (exe === "paseo") {
    const pos = positionalArgs(args, new Set(["--host", "-H"]));
    return pos[0] === "plugin" && (pos[1] === "update" || pos[1] === "remove" || pos[1] === "install");
  }
  return false;
}

// Restrict labels strictly to executable basename (+ allowlisted subcommand verb) so raw arguments,
// paths, env vars, and inline secrets can never enter persistent breadcrumbs or notifications (H2).
function sanitizeCommandLabel(commandLine) {
  if (typeof commandLine !== "string" || !commandLine.trim()) return "shell";
  const segments = splitCommandSegments(commandLine);
  if (segments.length === 0) return "shell";
  const { exe, args, sawSudo } = extractLeadingCommand(segments[0]);
  const safeExe = exe.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  if (!safeExe) return sawSudo ? "sudo" : "shell";

  const allowedVerbs = SAFE_CLI_VERBS.get(safeExe);
  if (allowedVerbs) {
    const valueFlags =
      safeExe === "git" ? GIT_VALUE_FLAGS :
      safeExe === "gh" ? GH_VALUE_FLAGS :
      (safeExe === "npm" || safeExe === "pnpm" || safeExe === "yarn" || safeExe === "bun") ? PKG_VALUE_FLAGS :
      new Set();
    const pos = positionalArgs(args, valueFlags);
    const verb = (pos[0] ?? "").toLowerCase();
    if (allowedVerbs.has(verb)) {
      const second = (pos[1] ?? "").toLowerCase();
      if (safeExe === "gh" && verb === "pr" && ["merge", "create", "close", "view", "checks"].includes(second)) {
        return `${sawSudo ? "sudo " : ""}${safeExe} ${verb} ${second}`;
      }
      return `${sawSudo ? "sudo " : ""}${safeExe} ${verb}`;
    }
  }
  return `${sawSudo ? "sudo " : ""}${safeExe}`;
}

function classifyShellCommand(rawInput) {
  const commandLine = typeof rawInput?.CommandLine === "string" ? rawInput.CommandLine : "";
  const missingCommand = commandLine.trim().length === 0;
  let highRisk = missingCommand || HIGH_RISK_SHELL_RE.test(commandLine);
  if (!highRisk) {
    for (const segment of splitCommandSegments(commandLine)) {
      if (isSegmentHighRisk(segment)) {
        highRisk = true;
        break;
      }
    }
  }
  return {
    label: sanitizeCommandLabel(commandLine),
    highRisk,
    missingCommand,
  };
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
