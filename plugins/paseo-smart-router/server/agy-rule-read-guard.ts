import { randomBytes } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { mkdir, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { expandHomePath, writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";
import { extractExecutedShellCommands, isHelpOrVersionArgs } from "./shell-commands";

type Paseo = PluginHandlerContext["paseo"];

export const AGY_RULE_READ_GUARD_DIRNAME = "agy-rule-read-guard.d";
export const AGY_EXIT_GATES_DIRNAME = "agy-exit-gates.d";
export const RULE_READ_GUARD_OPT_OUT_METADATA_KEY = "smart-router.disableRuleReadGuard";
export const RULE_READ_GUARD_OPT_OUT_LABEL_KEY = "smart-router.disable-rule-read-guard";
export const WORKFLOW_CANARY_LABEL_KEY = "workflow.canary";

const INSTANCE_DIR_RE = /^inst-\d{15}-pid-(\d+)-[0-9a-f]+$/;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export const RULE_GUARD_TOOL_NAMES = [
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "run_command",
  "call_mcp_tool",
] as const;

const regexPatternSchema = z.string().min(1).max(256).refine(
  (pattern) => {
    try {
      new RegExp(pattern);
      return true;
    } catch {
      return false;
    }
  },
  { message: "invalid regex pattern" },
);

export const ruleReadGuardRuleSchema = z.object({
  id: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/i),
  description: z.string().trim().max(240).optional(),
  tools: z.array(z.enum(RULE_GUARD_TOOL_NAMES)).min(1).max(RULE_GUARD_TOOL_NAMES.length),
  pathPatterns: z.array(regexPatternSchema).max(16).optional(),
  excludePathPatterns: z.array(regexPatternSchema).max(16).optional(),
  commandExecutables: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  excludeCommandPatterns: z.array(regexPatternSchema).max(16).optional(),
  mcpServer: z.string().trim().min(1).max(64).optional(),
  mcpToolPatterns: z.array(regexPatternSchema).max(16).optional(),
  requiredAnyOf: z.array(z.string().trim().min(1).max(512)).min(1).max(12),
  satisfiedByCommandPatterns: z.array(regexPatternSchema).max(8).optional(),
  resetOnCompaction: z.boolean().default(true),
  guidancePath: z.string().trim().min(1).max(512),
  guidanceCommand: z.string().trim().min(1).max(200).optional(),
});

export type RuleReadGuardRule = z.output<typeof ruleReadGuardRuleSchema>;

export const ruleReadGuardFileSchema = z.object({
  version: z.literal(1).default(1),
  rules: z.array(ruleReadGuardRuleSchema).max(64),
});

export type RuleReadGuardFile = z.output<typeof ruleReadGuardFileSchema>;

export interface CompiledRuleReadEntry {
  readonly id: string;
  readonly tools: readonly string[];
  readonly pathPatterns: readonly string[];
  readonly excludePathPatterns: readonly string[];
  readonly commandExecutables: readonly string[];
  readonly excludeCommandPatterns: readonly string[];
  readonly mcpServer?: string;
  readonly mcpToolPatterns: readonly string[];
  /** Both expanded and symlink-resolved canonical paths so symlinks never cause false blocks. */
  readonly requiredPaths: readonly string[];
  readonly satisfiedByCommandPatterns: readonly string[];
  readonly resetOnCompaction: boolean;
  readonly guidancePath: string;
  readonly guidanceCommand?: string;
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    return norm === "true" || norm === "1" || norm === "yes" || norm === "on";
  }
  return false;
}

export function isRuleReadGuardOptedOut(session: {
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly background?: boolean;
  readonly internal?: boolean;
}): boolean {
  if (isHiddenHelperAgent(session)) return true;
  const meta = session.metadata;
  const labels = session.labels;
  if (
    meta &&
    (isTruthyFlag(meta[RULE_READ_GUARD_OPT_OUT_METADATA_KEY]) ||
      isTruthyFlag(meta[RULE_READ_GUARD_OPT_OUT_LABEL_KEY]))
  ) {
    return true;
  }
  if (
    labels &&
    (isTruthyFlag(labels[RULE_READ_GUARD_OPT_OUT_LABEL_KEY]) ||
      isTruthyFlag(labels[RULE_READ_GUARD_OPT_OUT_METADATA_KEY]) ||
      isTruthyFlag(labels[WORKFLOW_CANARY_LABEL_KEY]))
  ) {
    return true;
  }
  return false;
}

function isSafeAgentId(id: string): boolean {
  return SAFE_AGENT_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

export async function loadPrivateRuleReadGuardConfig(
  paseoHome: string,
  homeDir = homedir(),
): Promise<CompiledRuleReadEntry[] | null> {
  const filePath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fh.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!st.isFile() || (uid !== null && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      return null;
    }
    const raw = await fh.readFile("utf8");
    const parsed = ruleReadGuardFileSchema.parse(JSON.parse(raw));
    const compiled: CompiledRuleReadEntry[] = [];
    for (const rule of parsed.rules) {
      const reqSet = new Set<string>();
      for (const rawReq of rule.requiredAnyOf) {
        const expanded = resolve(expandHomePath(rawReq, homeDir));
        reqSet.add(expanded);
        const canon = await realpath(expanded).catch(() => null);
        if (canon) reqSet.add(canon);
      }
      compiled.push({
        id: rule.id,
        tools: [...rule.tools],
        pathPatterns: [...(rule.pathPatterns ?? [])],
        excludePathPatterns: [...(rule.excludePathPatterns ?? [])],
        commandExecutables: (rule.commandExecutables ?? []).map((e) => e.toLowerCase()),
        excludeCommandPatterns: [...(rule.excludeCommandPatterns ?? [])],
        ...(rule.mcpServer ? { mcpServer: rule.mcpServer } : {}),
        mcpToolPatterns: [...(rule.mcpToolPatterns ?? [])],
        requiredPaths: Array.from(reqSet),
        satisfiedByCommandPatterns: [...(rule.satisfiedByCommandPatterns ?? [])],
        resetOnCompaction: rule.resetOnCompaction !== false,
        guidancePath: rule.guidancePath,
        ...(rule.guidanceCommand ? { guidanceCommand: rule.guidanceCommand } : {}),
      });
    }
    return compiled;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// Executed outside the plugin process by Antigravity `PostToolUse`.
// Keeps 100% self-contained logic (no outer-scope captures) and fails open on any error.
function runExitGatesPostToolUseHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  crypto: typeof import("node:crypto"),
  extractCmds: typeof extractExecutedShellCommands,
): void {
  const agentId = process.env.PASEO_AGENT_ID;
  const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
  const home = process.env.HOME || "";
  if (!agentId || !paseoHome) return;

  let input: {
    conversationId?: string;
    cwd?: string;
    transcriptPath?: string;
    stepIdx?: number;
    error?: string;
    toolCall?: { id?: string; name?: string; args?: Record<string, unknown> | null };
  };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }
  const convId = typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : "";
  const toolName = typeof input.toolCall?.name === "string" ? input.toolCall.name : "";
  if (!convId || !toolName) return;

  const args =
    input.toolCall?.args && typeof input.toolCall.args === "object" && !Array.isArray(input.toolCall.args)
      ? input.toolCall.args
      : {};
  const baseCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();
  const hasError = typeof input.error === "string" && input.error.trim().length > 0;
  const convHash = crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24);

  const expandTilde = (p: string): string => {
    if (!home) return p;
    if (p === "~") return home;
    if (p.startsWith("~/")) return path.join(home, p.slice(2));
    return p;
  };
  const resolvePathPair = (rawPath: string): { resolved: string; canonical: string } | null => {
    try {
      const expanded = expandTilde(rawPath.trim());
      if (!expanded) return null;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
      let canonical = resolved;
      try {
        canonical = fs.realpathSync(resolved);
      } catch {
        try {
          canonical = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return { resolved, canonical };
    } catch {
      return null;
    }
  };

  const compactCmd = (raw: string): string => {
    const flat = raw.replace(/\s+/g, " ").trim();
    if (flat.length <= 260) return flat;
    const parts = raw
      .split(/(?:\s*&&\s*|\s*;\s*|\r?\n+)/)
      .map((p) => p.replace(/\s+/g, " ").trim())
      .filter((p) => p && !p.startsWith("#") && !p.startsWith("echo ") && !p.startsWith("set -"));
    const kept: string[] = [];
    for (const p of parts) {
      kept.push(p.slice(0, 90));
      if (kept.join(" ; ").length > 260) break;
    }
    return (kept.length > 0 ? kept.join(" ; ") : flat).slice(0, 280);
  };

  const ledgerDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d", "ledgers");
  const rawPaths: string[] = [];
  let pathStr: string | undefined;
  let realPathStr: string | undefined;
  let fullRead: boolean | undefined;
  let cmdSummary: string | undefined;
  let executedCmds: string[] | undefined;
  let mcpServer: string | undefined;
  let mcpTool: string | undefined;

  if (toolName === "read_file" || toolName === "view_file") {
    const rawTarget = args.Path ?? args.AbsolutePath ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget === "string" && rawTarget.trim()) {
      const pair = resolvePathPair(rawTarget);
      if (pair) {
        pathStr = pair.resolved;
        realPathStr = pair.canonical;
        rawPaths.push(pair.resolved);
        if (pair.canonical !== pair.resolved) rawPaths.push(pair.canonical);
      }
      const startLine = typeof args.StartLine === "number" ? args.StartLine : undefined;
      const endLine = typeof args.EndLine === "number" ? args.EndLine : undefined;
      // Treat reading from start (StartLine omitted or <= 5) with either omitted EndLine or >= 20 lines as substantive read.
      fullRead =
        (startLine === undefined || startLine <= 5) &&
        (endLine === undefined || endLine - (startLine ?? 1) + 1 >= 20);
    }
  } else if (
    toolName === "edit_file" ||
    toolName === "write_file" ||
    toolName === "replace_file_content" ||
    toolName === "multi_replace_file_content" ||
    toolName === "write_to_file"
  ) {
    const rawTarget = args.Path ?? args.TargetFile ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget === "string" && rawTarget.trim()) {
      const pair = resolvePathPair(rawTarget);
      if (pair) {
        pathStr = pair.resolved;
        realPathStr = pair.canonical;
        rawPaths.push(pair.resolved);
        if (pair.canonical !== pair.resolved) rawPaths.push(pair.canonical);
      }
    }
  } else if (toolName === "run_command") {
    const rawCmd = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (rawCmd.trim()) {
      cmdSummary = compactCmd(rawCmd);
      const parsed = extractCmds(rawCmd, baseCwd, home);
      if (parsed.ok) {
        executedCmds = parsed.commands.map((c) => c.commandLine).slice(0, 12);
      }
    }
  } else if (toolName === "call_mcp_tool") {
    if (typeof args.ServerName === "string") mcpServer = args.ServerName;
    if (typeof args.ToolName === "string") mcpTool = args.ToolName;
  }

  try {
    fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
    const entry = {
      at: new Date().toISOString(),
      id: typeof input.toolCall?.id === "string" ? input.toolCall.id : undefined,
      stepIdx: typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : null,
      name: toolName,
      ok: !hasError,
      ...(hasError ? { error: String(input.error).slice(0, 200) } : {}),
      ...(pathStr ? { path: pathStr } : {}),
      ...(realPathStr && realPathStr !== pathStr ? { realPath: realPathStr } : {}),
      ...(fullRead !== undefined ? { fullRead } : {}),
      ...(cmdSummary ? { cmdSummary } : {}),
      ...(executedCmds && executedCmds.length > 0 ? { executedCmds } : {}),
      ...(mcpServer ? { mcpServer } : {}),
      ...(mcpTool ? { mcpTool } : {}),
      ...(rawPaths.length > 0 ? { rawPaths } : {}),
    };
    fs.appendFileSync(path.join(ledgerDir, `${convHash}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Fail open on ledger write errors.
  }

  // Update Pillar 1 session read-set cache (step-indexed so CHECKPOINT compaction never wipes post-compaction reads).
  if (!hasError && (toolName === "read_file" || toolName === "view_file" || toolName === "run_command")) {
    const sessionsDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-rule-read-guard.d", "sessions");
    const sessionPath = path.join(sessionsDir, `${convHash}.json`);
    const curStep = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : 0;
    try {
      fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
      let state: {
        version: number;
        initializedFromTranscript?: boolean;
        transcriptOffset: number;
        transcriptIno?: number;
        lastCheckpointStep: number;
        readPaths: Record<string, number>;
        satisfiedCommands: Record<string, number>;
      } = {
        version: 2,
        transcriptOffset: 0,
        lastCheckpointStep: -1,
        readPaths: {},
        satisfiedCommands: {},
      };
      try {
        const prev = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
        if (prev && typeof prev === "object") {
          const toMap = (raw: unknown): Record<string, number> => {
            const out: Record<string, number> = {};
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
                if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
              }
            }
            return out;
          };
          state = {
            version: 2,
            initializedFromTranscript: prev.initializedFromTranscript === true,
            transcriptOffset: typeof prev.transcriptOffset === "number" ? prev.transcriptOffset : 0,
            transcriptIno: typeof prev.transcriptIno === "number" ? prev.transcriptIno : undefined,
            lastCheckpointStep: typeof prev.lastCheckpointStep === "number" ? prev.lastCheckpointStep : -1,
            readPaths: toMap(prev.readPaths),
            satisfiedCommands: toMap(prev.satisfiedCommands),
          };
        }
      } catch {
        // Fresh session state.
      }
      let dirty = false;
      if ((toolName === "read_file" || toolName === "view_file") && fullRead !== false) {
        for (const p of rawPaths) {
          if ((state.readPaths[p] ?? -2) < curStep) {
            state.readPaths[p] = curStep;
            dirty = true;
          }
        }
        const entries = Object.entries(state.readPaths);
        if (entries.length > 256) {
          entries.sort((a, b) => b[1] - a[1]);
          state.readPaths = Object.fromEntries(entries.slice(0, 256));
        }
      }
      if (toolName === "run_command" && executedCmds && executedCmds.length > 0) {
        for (const c of executedCmds) {
          const norm = c.slice(0, 200);
          if ((state.satisfiedCommands[norm] ?? -2) < curStep) {
            state.satisfiedCommands[norm] = curStep;
            dirty = true;
          }
        }
        const entries = Object.entries(state.satisfiedCommands);
        if (entries.length > 128) {
          entries.sort((a, b) => b[1] - a[1]);
          state.satisfiedCommands = Object.fromEntries(entries.slice(0, 128));
        }
      }
      if (dirty) {
        const tmp = `${sessionPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
        fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, sessionPath);
      }
    } catch {
      // Fail open on cache update errors.
    }
  }
}

// Executed outside the plugin process by Antigravity `PreToolUse`.
// 100% self-contained, zero outer-scope captures, fails open on unknown/error states.
function runRuleReadGuardPreToolUseHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  crypto: typeof import("node:crypto"),
  extractCmds: typeof extractExecutedShellCommands,
  isHelpOrVer: typeof isHelpOrVersionArgs,
): void {
  const instDir = process.env.SMART_ROUTER_RULE_GUARD_INST;
  const guardRoot = process.env.SMART_ROUTER_RULE_GUARD_ROOT;
  const agentId = process.env.PASEO_AGENT_ID;
  const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
  const home = process.env.HOME || "";
  if (!instDir || !guardRoot || !agentId || !paseoHome) return;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(agentId) || agentId === "." || agentId === ".." || agentId.includes("..")) {
    return;
  }

  let rules: CompiledRuleReadEntry[];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(instDir, "rules.json"), "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) return;
    rules = parsed;
  } catch {
    return;
  }

  let input: {
    conversationId?: string;
    cwd?: string;
    transcriptPath?: string;
    stepIdx?: number;
    toolCall?: { id?: string; name?: string; args?: Record<string, unknown> | null };
  };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return;
  }

  const toolName = typeof input.toolCall?.name === "string" ? input.toolCall.name : "";
  if (!toolName) return;
  const args =
    input.toolCall?.args && typeof input.toolCall.args === "object" && !Array.isArray(input.toolCall.args)
      ? input.toolCall.args
      : {};
  const baseCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : process.cwd();
  const convId = typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : "";
  const convHash = convId ? crypto.createHash("sha256").update(convId).digest("hex").slice(0, 24) : "";

  const audit = (event: string, extra: Record<string, unknown>) => {
    try {
      const logPath = path.join(paseoHome, "plugin-data", "paseo-smart-router", "exit-gates.jsonl");
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        logPath,
        `${JSON.stringify({ at: new Date().toISOString(), event, toolName, convRef: convHash.slice(0, 12) || null, ...extra })}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Never block on telemetry write failures.
    }
  };

  const expandTilde = (p: string): string => {
    if (!home) return p;
    if (p === "~") return home;
    if (p.startsWith("~/")) return path.join(home, p.slice(2));
    return p;
  };
  const resolveCanonical = (rawPath: string): { resolved: string; canonical: string } | null => {
    try {
      const expanded = expandTilde(rawPath.trim());
      if (!expanded) return null;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
      let canonical = resolved;
      try {
        canonical = fs.realpathSync(resolved);
      } catch {
        try {
          canonical = path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return { resolved, canonical };
    } catch {
      return null;
    }
  };

  const WRITE_TOOLS = new Set([
    "edit_file",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
  ]);

  const matchedRules: CompiledRuleReadEntry[] = [];
  if (WRITE_TOOLS.has(toolName)) {
    const rawTarget = args.Path ?? args.TargetFile ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget !== "string" || !rawTarget.trim()) return;
    const pair = resolveCanonical(rawTarget);
    if (!pair) return;
    const candidates = [pair.canonical, pair.resolved];
    const targetExists = fs.existsSync(pair.canonical);
    for (const rule of rules) {
      if (!rule.tools.includes(toolName)) continue;
      if (rule.pathPatterns.length === 0) continue;
      // Avoid self-deadlock when creating a brand-new required rule file with write_file.
      if (
        (toolName === "write_file" || toolName === "write_to_file") &&
        !targetExists &&
        candidates.some((c) => rule.requiredPaths.includes(c))
      ) {
        continue;
      }
      const excluded = rule.excludePathPatterns.some((pat) => {
        try {
          const rx = new RegExp(pat, "i");
          return candidates.some((c) => rx.test(c));
        } catch {
          return false;
        }
      });
      if (excluded) continue;
      const matched = rule.pathPatterns.some((pat) => {
        try {
          const rx = new RegExp(pat, "i");
          return candidates.some((c) => rx.test(c));
        } catch {
          return false;
        }
      });
      if (matched) matchedRules.push(rule);
    }
  } else if (toolName === "run_command") {
    const rawCmd = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (!rawCmd.trim()) return;
    const cmdRules = rules.filter((r) => r.tools.includes("run_command") && r.commandExecutables.length > 0);
    if (cmdRules.length === 0) return;
    const parsed = extractCmds(rawCmd, baseCwd, home);
    if (!parsed.ok) {
      audit("rule_read_unknown", { reason: parsed.reason });
      return;
    }
    for (const rule of cmdRules) {
      const exeSet = new Set(rule.commandExecutables.map((e) => e.toLowerCase()));
      const hit = parsed.commands.some((cmd) => {
        if (!exeSet.has(cmd.exe.toLowerCase())) return false;
        if (isHelpOrVer(cmd.args)) return false;
        const excluded = rule.excludeCommandPatterns.some((pat) => {
          try {
            return new RegExp(pat, "i").test(cmd.commandLine);
          } catch {
            return false;
          }
        });
        return !excluded;
      });
      if (hit) matchedRules.push(rule);
    }
  } else if (toolName === "call_mcp_tool") {
    const serverName = typeof args.ServerName === "string" ? args.ServerName : "";
    const mcpTool = typeof args.ToolName === "string" ? args.ToolName : "";
    if (!serverName || !mcpTool) return;
    for (const rule of rules) {
      if (!rule.tools.includes("call_mcp_tool")) continue;
      if (rule.mcpServer && rule.mcpServer !== serverName) continue;
      const matched =
        rule.mcpToolPatterns.length === 0 ||
        rule.mcpToolPatterns.some((pat) => {
          try {
            return new RegExp(pat, "i").test(mcpTool);
          } catch {
            return false;
          }
        });
      if (matched) matchedRules.push(rule);
    }
  }

  // Zero-friction fast exit when the tool call matches no configured hard-condition rule.
  if (matchedRules.length === 0) return;
  if (!convHash) return;

  const sessionsDir = path.join(guardRoot, "sessions");
  const sessionPath = path.join(sessionsDir, `${convHash}.json`);
  const toStepMap = (raw: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
      }
    }
    return out;
  };
  let state: {
    version: number;
    initializedFromTranscript?: boolean;
    transcriptOffset: number;
    transcriptIno?: number;
    lastCheckpointStep: number;
    readPaths: Record<string, number>;
    satisfiedCommands: Record<string, number>;
  } = {
    version: 2,
    initializedFromTranscript: false,
    transcriptOffset: 0,
    lastCheckpointStep: -1,
    readPaths: {},
    satisfiedCommands: {},
  };
  try {
    const prev = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    if (prev && typeof prev === "object") {
      state = {
        version: 2,
        initializedFromTranscript: prev.initializedFromTranscript === true,
        transcriptOffset: typeof prev.transcriptOffset === "number" && prev.transcriptOffset >= 0 ? prev.transcriptOffset : 0,
        transcriptIno: typeof prev.transcriptIno === "number" ? prev.transcriptIno : undefined,
        lastCheckpointStep: typeof prev.lastCheckpointStep === "number" ? prev.lastCheckpointStep : -1,
        readPaths: toStepMap(prev.readPaths),
        satisfiedCommands: toStepMap(prev.satisfiedCommands),
      };
    }
  } catch {
    // No cached session state yet.
  }

  // Incrementally scan transcriptPath for completed CHECKPOINT (compaction) boundaries, and on
  // first-ever encounter of a warm session (no PostToolUse state yet), hydrate prior reads safely.
  const transcriptPath = typeof input.transcriptPath === "string" && input.transcriptPath.trim() ? input.transcriptPath.trim() : "";
  if (transcriptPath) {
    let fd: number | null = null;
    try {
      const st = fs.statSync(transcriptPath);
      if (st.isFile() && st.size > 0) {
        const replaced =
          (state.transcriptIno !== undefined && state.transcriptIno !== st.ino) ||
          st.size < state.transcriptOffset;
        const offset = replaced ? 0 : state.transcriptOffset;
        if (replaced) {
          state.readPaths = {};
          state.satisfiedCommands = {};
          state.lastCheckpointStep = -1;
          state.initializedFromTranscript = false;
        }
        if (st.size > offset) {
          const toRead = Math.min(st.size - offset, 8 * 1024 * 1024);
          fd = fs.openSync(transcriptPath, "r");
          const buf = Buffer.alloc(toRead);
          const n = fs.readSync(fd, buf, 0, toRead, offset);
          const chunk = buf.subarray(0, n);
          const lastNl = chunk.lastIndexOf(0x0a);
          if (lastNl >= 0) {
            const committedText = chunk.subarray(0, lastNl + 1).toString("utf8");
            const lines = committedText.split("\n");
            const hydrateReads = !state.initializedFromTranscript;
            const parsedSteps: Array<{
              type?: string;
              status?: string;
              step_index?: number;
              content?: string;
              exit_code?: number;
              truncated_fields?: unknown;
              tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
            }> = [];
            for (const ln of lines) {
              if (!ln.trim()) continue;
              try {
                parsedSteps.push(JSON.parse(ln));
              } catch {
                // Skip malformed line cleanly.
              }
            }

            for (let i = 0; i < parsedSteps.length; i += 1) {
              const step = parsedSteps[i]!;
              if (
                step.type === "CHECKPOINT" &&
                step.status === "DONE" &&
                typeof step.step_index === "number" &&
                step.step_index > state.lastCheckpointStep
              ) {
                state.lastCheckpointStep = step.step_index;
                continue;
              }
              if (!hydrateReads || step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) {
                continue;
              }
              const stepNum = typeof step.step_index === "number" ? step.step_index : 0;
              const nextGenerics: typeof parsedSteps = [];
              for (let j = i + 1; j < parsedSteps.length; j += 1) {
                if (parsedSteps[j]!.type === "GENERIC") nextGenerics.push(parsedSteps[j]!);
                else if (parsedSteps[j]!.type === "PLANNER_RESPONSE") break;
              }
              const unambiguous = nextGenerics.length === step.tool_calls.length;
              for (let k = 0; k < step.tool_calls.length; k += 1) {
                const tc = step.tool_calls[k]!;
                const tcArgs = tc.args && typeof tc.args === "object" ? tc.args : {};
                const gen = unambiguous ? nextGenerics[k] : undefined;
                if (tc.name === "read_file" || tc.name === "view_file") {
                  if (!gen) continue;
                  const genContent = typeof gen.content === "string" ? gen.content : "";
                  if (/^(?:Error:|ENOENT|File not found|Failed to read)/i.test(genContent.trim())) continue;
                  const startLine = typeof tcArgs.StartLine === "number" ? tcArgs.StartLine : undefined;
                  const endLine = typeof tcArgs.EndLine === "number" ? tcArgs.EndLine : undefined;
                  const full =
                    (startLine === undefined || startLine <= 5) &&
                    (endLine === undefined || endLine - (startLine ?? 1) + 1 >= 20);
                  if (!full) continue;
                  const rawP = tcArgs.Path ?? tcArgs.AbsolutePath ?? tcArgs.FilePath ?? tcArgs.file_path ?? tcArgs.path;
                  if (typeof rawP === "string" && rawP.trim()) {
                    const pair = resolveCanonical(rawP);
                    if (pair) {
                      if ((state.readPaths[pair.resolved] ?? -2) < stepNum) state.readPaths[pair.resolved] = stepNum;
                      if ((state.readPaths[pair.canonical] ?? -2) < stepNum) state.readPaths[pair.canonical] = stepNum;
                    }
                  }
                } else if (tc.name === "run_command") {
                  if (!gen || (typeof gen.exit_code === "number" && gen.exit_code !== 0)) continue;
                  const rawC = typeof tcArgs.CommandLine === "string" ? tcArgs.CommandLine : "";
                  if (rawC.trim()) {
                    const extracted = extractCmds(rawC, baseCwd, home);
                    if (extracted.ok) {
                      for (const c of extracted.commands) {
                        const key = c.commandLine.slice(0, 200);
                        if ((state.satisfiedCommands[key] ?? -2) < stepNum) state.satisfiedCommands[key] = stepNum;
                      }
                    }
                  }
                }
              }
            }

            state.transcriptOffset = offset + lastNl + 1;
            state.transcriptIno = st.ino;
            state.initializedFromTranscript = true;
            try {
              fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
              const tmp = `${sessionPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
              fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
              fs.renameSync(tmp, sessionPath);
            } catch {
              // Ignore cache write errors.
            }
          }
        }
      }
    } catch {
      // Fail open if transcript is unreadable.
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
  }

  const missing: CompiledRuleReadEntry[] = [];
  for (const rule of matchedRules) {
    const minStep = rule.resetOnCompaction !== false ? state.lastCheckpointStep : -2;
    const satisfiedByPath = rule.requiredPaths.some((req) => (state.readPaths[req] ?? -2) > minStep);
    if (satisfiedByPath) continue;
    const satisfiedByCmd = rule.satisfiedByCommandPatterns.some((pat) => {
      try {
        const rx = new RegExp(pat, "i");
        return Object.entries(state.satisfiedCommands).some(([cmd, stepNum]) => stepNum > minStep && rx.test(cmd));
      } catch {
        return false;
      }
    });
    if (satisfiedByCmd) continue;
    missing.push(rule);
  }

  if (missing.length === 0) return;

  const first = missing[0]!;
  const allIds = missing.map((r) => r.id).join(",");
  const guidanceLines = missing.map((r) =>
    r.guidanceCommand
      ? `read "${r.guidancePath}" with read_file OR run \`${r.guidanceCommand}\``
      : `read "${r.guidancePath}" with read_file`,
  );
  audit("rule_read_deny", { ruleIds: missing.map((r) => r.id), checkpointStep: state.lastCheckpointStep });
  const reason =
    `[SR:RULE_READ_REQUIRED:${allIds}] Required rule/skill has not been read in the current context` +
    `${state.lastCheckpointStep >= 0 ? " since the latest compaction" : ""} (Prompt Cache preserved). ` +
    `What passes: ${guidanceLines.join("; then ")} first, then retry this ${toolName} call.` +
    (first.guidancePath ? ` Primary path: ${first.guidancePath}` : "");
  process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
}

export function agyExitGatesPostToolUseHook() {
  const nodeProgram = `(${runExitGatesPostToolUseHook.toString()})(require("node:fs"),require("node:path"),require("node:crypto"),${extractExecutedShellCommands.toString()})`;
  const command =
    'case "${PASEO_AGENT_ID:-}" in (*/*|*..*|"") cat >/dev/null; exit 0;; esac; ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; [ -n "$h" ] || { cat >/dev/null; exit 0; }; ' +
    'active=0; ' +
    `for m in "$h/plugin-data/paseo-smart-router/${AGY_RULE_READ_GUARD_DIRNAME}"/inst-*/active.enabled "$h/plugin-data/paseo-smart-router/${AGY_EXIT_GATES_DIRNAME}"/inst-*.json; do [ -f "$m" ] && { active=1; break; }; done; ` +
    'if [ "$active" = 0 ]; then cat >/dev/null; exit 0; fi; ' +
    `exec node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "^(read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command|call_mcp_tool)$",
    hooks: [{ type: "command", command, timeout: 5 }],
  } as const;
}

export function agyRuleReadGuardPreToolUseHook() {
  const nodeProgram = `(${runRuleReadGuardPreToolUseHook.toString()})(require("node:fs"),require("node:path"),require("node:crypto"),${extractExecutedShellCommands.toString()},${isHelpOrVersionArgs.toString()})`;
  const command =
    'case "${PASEO_AGENT_ID:-}" in (*/*|*..*|"") cat >/dev/null; exit 0;; esac; ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; [ -n "$h" ] || { cat >/dev/null; exit 0; }; ' +
    `d="$h/plugin-data/paseo-smart-router/${AGY_RULE_READ_GUARD_DIRNAME}"; ` +
    'inst=""; for m in "$d"/inst-*/active.enabled; do [ -f "$m" ] || continue; inst="${m%/active.enabled}"; done; ' +
    'if [ -z "$inst" ] || [ -f "$inst/optout/$PASEO_AGENT_ID.json" ]; then cat >/dev/null; exit 0; fi; ' +
    `exec env SMART_ROUTER_RULE_GUARD_INST="$inst" SMART_ROUTER_RULE_GUARD_ROOT="$d" node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command|call_mcp_tool)$",
    hooks: [{ type: "command", command, timeout: 5 }],
  } as const;
}

export class RuleReadGuardManager {
  private readonly paseoHome: string;
  private readonly home: string;
  private readonly instanceId: string;
  private readonly logger: Pick<Console, "warn" | "log">;
  private syncChain: Promise<void> = Promise.resolve();
  private desiredEnabled = false;
  private policyEpoch = 0;
  private disposed = false;
  private compiledRules: CompiledRuleReadEntry[] = [];
  private optedOutAgents = new Set<string>();

  constructor(options?: {
    readonly paseoHome?: string;
    readonly homeOverride?: string;
    readonly logger?: Pick<Console, "warn" | "log">;
  }) {
    this.paseoHome = resolve(options?.paseoHome ?? resolvePaseoHome());
    this.home = resolve(options?.homeOverride ?? homedir());
    this.logger = options?.logger ?? console;
    const stamp = String(Date.now()).padStart(15, "0");
    this.instanceId = `inst-${stamp}-pid-${process.pid}-${randomBytes(6).toString("hex")}`;
  }

  getRootDir(): string {
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", AGY_RULE_READ_GUARD_DIRNAME);
  }

  getInstanceDir(): string {
    return join(this.getRootDir(), this.instanceId);
  }

  isEnabled(): boolean {
    return !this.disposed && this.desiredEnabled && this.compiledRules.length > 0;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.syncChain.then(work);
    this.syncChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async pruneDeadInstances(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.getRootDir());
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === this.instanceId) continue;
      const match = INSTANCE_DIR_RE.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (pid === process.pid || isProcessAlive(pid)) continue;
      await rm(join(this.getRootDir(), name), { recursive: true, force: true }).catch(() => {});
    }
  }

  async syncPolicy(enabled: boolean): Promise<boolean> {
    if (this.disposed) return false;
    this.desiredEnabled = enabled;
    this.policyEpoch += 1;
    const epoch = this.policyEpoch;
    return this.runSerialized(async () => {
      if (this.disposed || this.policyEpoch !== epoch) return false;
      const instDir = this.getInstanceDir();
      if (!enabled) {
        this.compiledRules = [];
        await rm(instDir, { recursive: true, force: true }).catch(() => {});
        return false;
      }
      const rules = await loadPrivateRuleReadGuardConfig(this.paseoHome, this.home);
      if (this.disposed || this.policyEpoch !== epoch) return false;
      if (!rules || rules.length === 0) {
        this.compiledRules = [];
        await rm(instDir, { recursive: true, force: true }).catch(() => {});
        return false;
      }
      this.compiledRules = rules;
      try {
        await mkdir(join(instDir, "optout"), { recursive: true, mode: 0o700 });
        await writeFileAtomicExclusive(
          join(instDir, "rules.json"),
          `${JSON.stringify(rules)}\n`,
          0o600,
        );
        for (const agentId of this.optedOutAgents) {
          await writeFileAtomicExclusive(
            join(instDir, "optout", `${agentId}.json`),
            `${JSON.stringify({ optOut: true })}\n`,
            0o600,
          );
        }
        if (this.disposed || this.policyEpoch !== epoch) {
          await rm(instDir, { recursive: true, force: true }).catch(() => {});
          return false;
        }
        await writeFileAtomicExclusive(join(instDir, "active.enabled"), `${this.instanceId}\n`, 0o600);
        await this.pruneDeadInstances();
        return true;
      } catch (err) {
        this.logger.warn(
          "[smart-router:rule-read-guard] failed to sync rules:",
          err instanceof Error ? err.message : String(err),
        );
        return false;
      }
    });
  }

  async ensureActiveMarker(): Promise<void> {
    if (!this.isEnabled()) return;
    const exists = await stat(join(this.getInstanceDir(), "active.enabled")).catch(() => null);
    if (!exists) {
      await this.syncPolicy(true);
    }
  }

  async onOpenBefore(
    request: Pick<PluginSessionOpenRequest, "agentId" | "purpose" | "background" | "labels" | "metadata">,
  ): Promise<void> {
    if (request.purpose !== "interactive" || !isSafeAgentId(request.agentId)) return;
    const optOut = isRuleReadGuardOptedOut(request);
    await this.setAgentOptOut(request.agentId, optOut);
  }

  async onAgentHint(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    if (this.disposed || !isSafeAgentId(agent.id)) return;
    if (isRuleReadGuardOptedOut({ metadata: agent.metadata, background: agent.background })) {
      await this.setAgentOptOut(agent.id, true);
      return;
    }
    if (!this.desiredEnabled) return;
    const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    if (!refreshed || refreshed.id !== agent.id) return;
    const optOut = isRuleReadGuardOptedOut({
      metadata: refreshed.metadata as Record<string, unknown> | null | undefined,
      labels: refreshed.labels as Record<string, string> | null | undefined,
      background: refreshed.background,
      internal: (refreshed as { internal?: boolean }).internal,
    });
    await this.setAgentOptOut(agent.id, optOut);
  }

  async onAgentArchived(agentId: string): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    await this.setAgentOptOut(agentId, false);
  }

  private async setAgentOptOut(agentId: string, optOut: boolean): Promise<void> {
    await this.runSerialized(async () => {
      if (this.disposed) return;
      const had = this.optedOutAgents.has(agentId);
      if (had === optOut) return;
      const markerPath = join(this.getInstanceDir(), "optout", `${agentId}.json`);
      if (optOut) {
        this.optedOutAgents.add(agentId);
        if (this.isEnabled()) {
          await mkdir(join(this.getInstanceDir(), "optout"), { recursive: true, mode: 0o700 });
          await writeFileAtomicExclusive(markerPath, `${JSON.stringify({ optOut: true })}\n`, 0o600).catch(() => {});
        }
      } else {
        this.optedOutAgents.delete(agentId);
        await rm(markerPath, { force: true }).catch(() => {});
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    this.desiredEnabled = false;
    this.policyEpoch += 1;
    this.compiledRules = [];
    this.optedOutAgents.clear();
    try {
      rmSync(this.getInstanceDir(), { recursive: true, force: true });
    } catch (err) {
      this.logger.warn(
        "[smart-router:rule-read-guard] failed to clean instance directory on dispose:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}
