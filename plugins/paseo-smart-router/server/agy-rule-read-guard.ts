import { randomBytes } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { mkdir, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isHiddenHelperAgent } from "../shared/bot-identity";
import { hasGuardLabel, isEnabledFlag } from "../shared/label-guards";
import { isReadOnlyCapabilitySession } from "./dispatch-guard";
import { expandHomePath, writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";
import {
  extractExecutedShellCommands,
  isHelpOrVersionArgs,
  summarizeShellCommandSafely,
} from "./shell-commands";

type Paseo = PluginHandlerContext["paseo"];

const READONLY_AGENTS_DIRNAME = "agy-readonly-agents";
export const AGY_RULE_READ_GUARD_DIRNAME = "agy-rule-read-guard.d";
export const AGY_EXIT_GATES_DIRNAME = "agy-exit-gates.d";
export const RULE_READ_GUARD_OPT_OUT_METADATA_KEY = "smart-router.disableRuleReadGuard";
export const RULE_READ_GUARD_OPT_OUT_LABEL_KEY = "smart-router.disable-rule-read-guard";
export const WORKFLOW_CANARY_LABEL_KEY = "workflow.canary";
export const RULE_READ_DEADLOCK_THRESHOLD = 3;

const INSTANCE_DIR_RE = /^inst-\d{15}-pid-(\d+)-[0-9a-f]+$/;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export const RULE_GUARD_TOOL_NAMES = [
  "read_file",
  "view_file",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "run_command",
  "call_mcp_tool",
] as const;

const regexPatternSchema = z.string().min(1).refine(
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

// H4: zero arbitrary mechanical caps on rule or pattern counts.
export const ruleReadGuardRuleSchema = z
  .object({
    id: z.string().trim().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/i),
    action: z.enum(["require_read", "deny"]).default("require_read"),
    description: z.string().trim().optional(),
    tools: z.array(z.enum(RULE_GUARD_TOOL_NAMES)).min(1),
    pathPatterns: z.array(regexPatternSchema).optional(),
    // Invalid opening guidance must not disable the underlying enforcement rules.
    workspacePathPatterns: z.array(regexPatternSchema).optional().catch(undefined),
    excludePathPatterns: z.array(regexPatternSchema).optional(),
    commandExecutables: z.array(z.string().trim().min(1)).optional(),
    excludeCommandPatterns: z.array(regexPatternSchema).optional(),
    mcpServer: z.string().trim().min(1).optional(),
    mcpToolPatterns: z.array(regexPatternSchema).optional(),
    requiredAnyOf: z.array(z.string().trim().min(1)).optional(),
    satisfiedByCommandPatterns: z.array(regexPatternSchema).optional(),
    resetOnCompaction: z.boolean().default(true),
    guidancePath: z.string().trim().min(1).optional(),
    guidanceCommand: z.string().trim().min(1).optional(),
    denyReason: z.string().trim().min(1).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.action === "require_read") {
      if (!rule.requiredAnyOf || rule.requiredAnyOf.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["requiredAnyOf"],
          message: "requiredAnyOf must contain at least one path for require_read rules",
        });
      }
      if (!rule.guidancePath) {
        ctx.addIssue({
          code: "custom",
          path: ["guidancePath"],
          message: "guidancePath is required for require_read rules",
        });
      }
      return;
    }
    const hasTrigger =
      (rule.pathPatterns && rule.pathPatterns.length > 0) ||
      (rule.commandExecutables && rule.commandExecutables.length > 0) ||
      Boolean(rule.mcpServer) ||
      (rule.mcpToolPatterns && rule.mcpToolPatterns.length > 0);
    if (!hasTrigger) {
      ctx.addIssue({
        code: "custom",
        path: ["pathPatterns"],
        message: "deny rules must specify at least one pathPatterns, commandExecutables, or MCP trigger",
      });
    }
    if (!rule.denyReason && !rule.description && !rule.guidancePath) {
      ctx.addIssue({
        code: "custom",
        path: ["denyReason"],
        message: "deny rules must specify denyReason, description, or guidancePath",
      });
    }
  });

export type RuleReadGuardRule = z.output<typeof ruleReadGuardRuleSchema>;

export const ruleReadGuardFileSchema = z.object({
  version: z.literal(1).default(1),
  rules: z.array(ruleReadGuardRuleSchema),
});

export type RuleReadGuardFile = z.output<typeof ruleReadGuardFileSchema>;

export interface CompiledRuleReadEntry {
  readonly id: string;
  readonly action: "require_read" | "deny";
  readonly tools: readonly string[];
  readonly pathPatterns: readonly string[];
  readonly workspacePathPatterns?: readonly string[];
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
  readonly denyReason?: string;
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
    (isEnabledFlag(meta[RULE_READ_GUARD_OPT_OUT_METADATA_KEY]) ||
      isEnabledFlag(meta[RULE_READ_GUARD_OPT_OUT_LABEL_KEY]))
  ) {
    return true;
  }
  if (
    hasGuardLabel(labels, RULE_READ_GUARD_OPT_OUT_LABEL_KEY, isEnabledFlag) ||
    hasGuardLabel(labels, RULE_READ_GUARD_OPT_OUT_METADATA_KEY, isEnabledFlag) ||
    hasGuardLabel(labels, WORKFLOW_CANARY_LABEL_KEY, isEnabledFlag)
  ) {
    return true;
  }
  return false;
}

function isSafeAgentId(id: string): boolean {
  return typeof id === "string" && SAFE_AGENT_ID_RE.test(id) && id !== "." && id !== ".." && !id.includes("..");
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
  logger: Pick<Console, "warn"> = console,
): Promise<CompiledRuleReadEntry[] | null> {
  const filePath = join(paseoHome, "plugin-settings", "paseo-smart-router", "rule-read-guard.json");
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await fh.stat();
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    if (!st.isFile() || (uid !== null && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      logger.warn(
        `[smart-router:rule-read-guard] refusing insecure ${filePath}: must be an owner-only (0600) regular file`,
      );
      return null;
    }
    const raw = await fh.readFile("utf8");
    const parsed = ruleReadGuardFileSchema.parse(JSON.parse(raw));
    const compiled: CompiledRuleReadEntry[] = [];
    for (const rule of parsed.rules) {
      const reqSet = new Set<string>();
      for (const rawReq of rule.requiredAnyOf ?? []) {
        const expanded = resolve(expandHomePath(rawReq, homeDir));
        reqSet.add(expanded);
        const canon = await realpath(expanded).catch(async () => {
          const parent = dirname(expanded);
          if (parent === expanded) return null;
          const parentCanon = await realpath(parent).catch(() => null);
          return parentCanon ? join(parentCanon, basename(expanded)) : null;
        });
        if (canon) reqSet.add(canon);
      }
      const denyReason = rule.denyReason ?? rule.description;
      compiled.push({
        id: rule.id,
        action: rule.action,
        tools: [...rule.tools],
        pathPatterns: [...(rule.pathPatterns ?? [])],
        workspacePathPatterns: rule.workspacePathPatterns,
        excludePathPatterns: [...(rule.excludePathPatterns ?? [])],
        commandExecutables: (rule.commandExecutables ?? []).map((e) => e.toLowerCase()),
        excludeCommandPatterns: [...(rule.excludeCommandPatterns ?? [])],
        ...(rule.mcpServer ? { mcpServer: rule.mcpServer } : {}),
        mcpToolPatterns: [...(rule.mcpToolPatterns ?? [])],
        requiredPaths: Array.from(reqSet),
        satisfiedByCommandPatterns: [...(rule.satisfiedByCommandPatterns ?? [])],
        resetOnCompaction: rule.resetOnCompaction !== false,
        guidancePath: rule.guidancePath ?? "",
        ...(rule.guidanceCommand ? { guidanceCommand: rule.guidanceCommand } : {}),
        ...(denyReason ? { denyReason } : {}),
      });
    }
    return compiled;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      logger.warn(
        `[smart-router:rule-read-guard] failed to load ${filePath}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// Executed outside the plugin process by Antigravity `PostToolUse`.
// Append-only single evidence ledger (fixes M1 concurrent overwrite & H4 256-entry eviction),
// real-file fullRead line check (H4), local raw-first sensitivity taint (C1), and default-deny
// structured command summary with zero raw CLI args persisted to disk (C3).
function runExitGatesPostToolUseHook(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  crypto: typeof import("node:crypto"),
  extractCmds: typeof extractExecutedShellCommands,
  summarizeSafe: typeof summarizeShellCommandSafely,
): void {
  const agentId = process.env.PASEO_AGENT_ID;
  const paseoHome = process.env.PASEO_HOME || (process.env.HOME ? path.join(process.env.HOME, ".paseo") : "");
  const home = process.env.HOME || "";
  if (!agentId || !paseoHome) return;

  let input: {
    conversationId?: string;
    cwd?: string;
    workspacePaths?: string[];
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
  const pluginDataDir = path.join(paseoHome, "plugin-data", "paseo-smart-router");
  const egDir = path.join(pluginDataDir, "agy-exit-gates.d");
  const rgDir = path.join(pluginDataDir, "agy-rule-read-guard.d");

  const expandTilde = (p: string): string => {
    if (!home) return p;
    if (p === "~") return home;
    if (p.startsWith("~/")) return path.join(home, p.slice(2));
    return p;
  };
  const realpathBest = (p: string): string =>
    typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(p) : fs.realpathSync(p);
  const resolvePathPair = (rawPath: string): { resolved: string; canonical: string } | null => {
    try {
      const expanded = expandTilde(rawPath.trim());
      if (!expanded) return null;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseCwd, expanded);
      let canonical = resolved;
      try {
        canonical = realpathBest(resolved);
      } catch {
        try {
          canonical = path.join(realpathBest(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return { resolved, canonical };
    } catch {
      return null;
    }
  };

  // Load broker skipPaths (if semantic gates active) for immediate C1 raw-first sticky tainting.
  const skipPaths: string[] = [];
  try {
    const entries = fs.readdirSync(egDir).filter((n) => /^inst-.*\.json$/.test(n)).sort();
    const newest = entries[entries.length - 1];
    if (newest) {
      const ptr = JSON.parse(fs.readFileSync(path.join(egDir, newest), "utf8"));
      if (Array.isArray(ptr?.skipPaths)) {
        for (const sp of ptr.skipPaths) {
          if (typeof sp === "string" && sp) skipPaths.push(sp.normalize("NFC").toLowerCase().replace(/\/+$/, ""));
        }
      }
    }
  } catch {
    // Broker pointer absent (only rule-read-guard may be enabled).
  }

  const SENSITIVE_LOCAL_RE =
    /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;

  const isPathSensitive = (raw: string): boolean => {
    if (!raw) return false;
    if (SENSITIVE_LOCAL_RE.test(raw)) return true;
    const norm = path.normalize(raw).normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (norm === sp || norm.startsWith(`${sp}${path.sep}`)) return true;
    }
    return false;
  };

  let sensitiveHit = false;
  const checkRawPath = (raw: string) => {
    if (!raw) return;
    if (isPathSensitive(raw)) {
      sensitiveHit = true;
      return;
    }
    const pair = resolvePathPair(raw);
    if (pair && (isPathSensitive(pair.resolved) || isPathSensitive(pair.canonical))) {
      sensitiveHit = true;
    }
  };

  checkRawPath(baseCwd);
  if (Array.isArray(input.workspacePaths)) {
    for (const wp of input.workspacePaths) {
      if (typeof wp === "string") checkRawPath(wp);
    }
  }

  const ledgerDir = path.join(egDir, "ledgers");
  const digestProof = (kind: "path" | "rule", value: string): string =>
    crypto.createHash("sha256").update(`sr-${kind}-v1:${convId}\0${value}`).digest("hex").slice(0, 32);
  const loadActiveRules = (): CompiledRuleReadEntry[] | null => {
    try {
      const instNames = fs.readdirSync(rgDir).filter((n) => /^inst-/.test(n)).sort();
      const activeInst = [...instNames]
        .reverse()
        .find((n) => fs.existsSync(path.join(rgDir, n, "active.enabled")));
      if (!activeInst) return null;
      const parsed = JSON.parse(fs.readFileSync(path.join(rgDir, activeInst, "rules.json"), "utf8"));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  let pathStr: string | undefined;
  let realPathStr: string | undefined;
  let pathDigests: string[] | undefined;
  let fullRead: boolean | undefined;
  let readRange: [number, number] | undefined;
  let cmdSummary: string | undefined;
  let satisfiedRuleIds: string[] | undefined;
  let satisfiedRuleDigests: string[] | undefined;
  let mcpServer: string | undefined;
  let mcpTool: string | undefined;

  if (toolName === "read_file" || toolName === "view_file") {
    const rawTarget = args.Path ?? args.AbsolutePath ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget === "string" && rawTarget.trim()) {
      checkRawPath(rawTarget);
      const pair = resolvePathPair(rawTarget);
      if (pair) {
        pathStr = pair.resolved;
        realPathStr = pair.canonical;
        // H4: verify actual target file line range instead of arbitrary <=5 / >=20 line thresholds.
        const hasStart = args.StartLine !== undefined && args.StartLine !== null;
        const hasEnd = args.EndLine !== undefined && args.EndLine !== null;
        const hasOffset = args.ByteOffset !== undefined && args.ByteOffset !== null;
        const startLine =
          typeof args.StartLine === "number" && Number.isFinite(args.StartLine) ? args.StartLine : undefined;
        const endLine =
          typeof args.EndLine === "number" && Number.isFinite(args.EndLine) ? args.EndLine : undefined;
        const byteOffset =
          typeof args.ByteOffset === "number" && Number.isFinite(args.ByteOffset) ? args.ByteOffset : undefined;
        if (
          (hasStart && startLine === undefined) ||
          (hasEnd && endLine === undefined) ||
          (hasOffset && (byteOffset === undefined || byteOffset !== 0))
        ) {
          fullRead = false;
        } else if (!hasStart && !hasEnd) {
          fullRead = true;
        } else {
          let actualLines: number | null = null;
          try {
            const content = fs.readFileSync(pair.canonical, "utf8");
            const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
            actualLines = trimmed.length === 0 ? 0 : trimmed.split("\n").length;
          } catch {
            actualLines = null;
          }
          fullRead =
            (startLine === undefined || startLine === 1) &&
            (endLine === undefined || (actualLines !== null && endLine >= actualLines));
          if (!fullRead && !hasError) {
            const effStart = startLine ?? 1;
            const effEnd = endLine ?? actualLines ?? undefined;
            if (effStart >= 1 && effEnd !== undefined && effEnd >= effStart) {
              readRange = [Math.floor(effStart), Math.floor(effEnd)];
            }
          }
        }

        // Preserve full path redaction for sensitive sessions/files while recording an opaque,
        // per-conversation salted digest strictly for paths required by active guard rules.
        if (sensitiveHit && !hasError && (fullRead === true || readRange !== undefined)) {
          const activeRules = loadActiveRules();
          if (activeRules) {
            const candidateNorms = new Set<string>([
              pair.resolved.normalize("NFC"),
              pair.canonical.normalize("NFC"),
            ]);
            const matchedDigests = new Set<string>();
            for (const rule of activeRules) {
              if (!Array.isArray(rule.requiredPaths)) continue;
              for (const req of rule.requiredPaths) {
                if (typeof req !== "string") continue;
                const normReq = req.normalize("NFC");
                if (candidateNorms.has(normReq)) {
                  matchedDigests.add(digestProof("path", normReq));
                }
              }
            }
            if (matchedDigests.size > 0) {
              pathDigests = Array.from(matchedDigests);
            }
          }
        }
      }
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
      checkRawPath(rawTarget);
      const pair = resolvePathPair(rawTarget);
      if (pair) {
        pathStr = pair.resolved;
        realPathStr = pair.canonical;
      }
    }
  } else if (toolName === "run_command") {
    const rawCmd = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (rawCmd.trim()) {
      // C1: inspect raw command and EVERY extracted raw path candidate BEFORE summarizing.
      if (SENSITIVE_LOCAL_RE.test(rawCmd)) sensitiveHit = true;
      const parsed = extractCmds(rawCmd, baseCwd, home);
      for (const candidatePath of parsed.rawPathCandidates) {
        checkRawPath(candidatePath);
      }
      // C3: persist ONLY the default-deny value-redacted command action summary (zero raw args/env values).
      cmdSummary = summarizeSafe(parsed.ok ? parsed.commands : null);

      // H3 & C3: grant Pillar 1 rule satisfaction ONLY on unconditional commands (never `||`/`;`/`|`/`if`),
      // storing strictly matched rule IDs (or salted opaque digests when sensitive) instead of raw shell commands.
      if (!hasError && parsed.ok) {
        const unconditionalCmds = parsed.commands.filter((c) => !c.conditional);
        if (unconditionalCmds.length > 0) {
          const rules = loadActiveRules();
          if (rules) {
            const matchedIds = new Set<string>();
            for (const rule of rules) {
              if (!Array.isArray(rule.satisfiedByCommandPatterns) || rule.satisfiedByCommandPatterns.length === 0) {
                continue;
              }
              const hit = rule.satisfiedByCommandPatterns.some((pat) => {
                try {
                  const rx = new RegExp(pat, "i");
                  return unconditionalCmds.some((c) => rx.test(c.commandLine));
                } catch {
                  return false;
                }
              });
              if (hit) matchedIds.add(rule.id);
            }
            if (matchedIds.size > 0) {
              if (sensitiveHit) {
                satisfiedRuleDigests = Array.from(matchedIds, (id) => digestProof("rule", id));
              } else {
                satisfiedRuleIds = Array.from(matchedIds);
              }
            }
          }
        }
      }
    }
  } else if (toolName === "call_mcp_tool") {
    if (typeof args.ServerName === "string") mcpServer = args.ServerName;
    if (typeof args.ToolName === "string") mcpTool = args.ToolName;
  }

  if (hasError && !sensitiveHit) {
    const rawError = String(input.error);
    if (SENSITIVE_LOCAL_RE.test(rawError)) {
      sensitiveHit = true;
    } else {
      const normErr = rawError.normalize("NFC").toLowerCase();
      for (const sp of skipPaths) {
        if (sp && normErr.includes(sp)) {
          sensitiveHit = true;
          break;
        }
      }
      if (!sensitiveHit) {
        const pathTokens = rawError.match(/(?:~\/|\/)[^\s'"`,;:()[\]{}]+/g);
        if (pathTokens) {
          for (const tok of pathTokens) {
            checkRawPath(tok);
            if (sensitiveHit) break;
          }
        }
      }
    }
  }

  // C1: persist sticky conversation-level sensitive taint immediately so path #121+ or earlier commands can never be lost.
  if (sensitiveHit) {
    try {
      const sensDir = path.join(egDir, "sensitive");
      fs.mkdirSync(sensDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(sensDir, `${convHash}.flag`), `${new Date().toISOString()}\n`, { mode: 0o600 });
    } catch {
      // ignore
    }
  }

  try {
    fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
    const entry = {
      at: new Date().toISOString(),
      id: typeof input.toolCall?.id === "string" ? input.toolCall.id : undefined,
      stepIdx: typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : null,
      name: toolName,
      ok: !hasError,
      ...(hasError && !sensitiveHit ? { error: String(input.error).slice(0, 200) } : {}),
      ...(sensitiveHit ? { sensitive: true } : {}),
      // C3: omit file path and unredacted command/error details from disk if sensitive;
      // retain only opaque per-conversation digests for active guard rule satisfaction.
      ...(!sensitiveHit && pathStr ? { path: pathStr } : {}),
      ...(!sensitiveHit && realPathStr && realPathStr !== pathStr ? { realPath: realPathStr } : {}),
      ...(pathDigests && pathDigests.length > 0 ? { pathDigests } : {}),
      ...(fullRead !== undefined ? { fullRead } : {}),
      ...(readRange ? { readRange } : {}),
      ...(!sensitiveHit && cmdSummary ? { cmdSummary } : {}),
      ...(!sensitiveHit && satisfiedRuleIds && satisfiedRuleIds.length > 0 ? { satisfiedRuleIds } : {}),
      ...(satisfiedRuleDigests && satisfiedRuleDigests.length > 0 ? { satisfiedRuleDigests } : {}),
      ...(mcpServer ? { mcpServer } : {}),
      ...(mcpTool ? { mcpTool } : {}),
    };
    fs.appendFileSync(path.join(ledgerDir, `${convHash}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // Fail open on ledger write errors.
  }
}

// Executed outside the plugin process by Antigravity `PreToolUse`.
// Reconstructs valid reads/satisfactions from the single append-only ledger + full chunked CHECKPOINT scan (fixes M1 & H4).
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
  if (!agentId || !paseoHome) return;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(agentId) || agentId === "." || agentId === ".." || agentId.includes("..")) {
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
  const WRITE_TOOLS = new Set([
    "edit_file",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
  ]);

  if (WRITE_TOOLS.has(toolName) &&
      fs.existsSync(path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-readonly-agents", `${agentId}.json`))) {
    const reason = `[SR:READONLY_CAPABILITY_BLOCK] ${toolName} cannot edit files in a read-only session. Return findings to the writer.`;
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    return;
  }
  if (!instDir || !guardRoot || fs.existsSync(path.join(instDir, "optout", `${agentId}.json`))) return;
  let rules: CompiledRuleReadEntry[];
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(instDir, "rules.json"), "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) return;
    rules = parsed;
  } catch {
    return;
  }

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
  const realpathBest = (p: string): string =>
    typeof fs.realpathSync.native === "function" ? fs.realpathSync.native(p) : fs.realpathSync(p);
  const resolveCanonical = (rawPath: string, cwd = baseCwd): { resolved: string; canonical: string } | null => {
    try {
      const expanded = expandTilde(rawPath.trim());
      if (!expanded) return null;
      const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
      let canonical = resolved;
      try {
        canonical = realpathBest(resolved);
      } catch {
        try {
          canonical = path.join(realpathBest(path.dirname(resolved)), path.basename(resolved));
        } catch {
          canonical = resolved;
        }
      }
      return { resolved, canonical };
    } catch {
      return null;
    }
  };

  const READ_TOOLS = new Set(["read_file", "view_file"]);
  const matchesPathRule = (
    candidates: readonly string[],
    rule: CompiledRuleReadEntry,
    excludeCandidates: readonly string[] = candidates,
  ): boolean => {
    if (rule.pathPatterns.length === 0 || candidates.length === 0) return false;
    const excluded = rule.excludePathPatterns.some((pat) => {
      try {
        const rx = new RegExp(pat, "i");
        return excludeCandidates.some((c) => rx.test(c));
      } catch {
        return false;
      }
    });
    if (excluded) return false;
    return rule.pathPatterns.some((pat) => {
      try {
        const rx = new RegExp(pat, "i");
        return candidates.some((c) => rx.test(c));
      } catch {
        return false;
      }
    });
  };

  const expandSimpleBraces = (token: string): string[] => {
    const MAX_EXPAND = 32;
    let results = [token];
    for (let pass = 0; pass < 4; pass += 1) {
      let expandedAny = false;
      const next: string[] = [];
      for (const cur of results) {
        const m = /^(.*?)\{([^{}]+,[^{}]+)\}(.*)$/.exec(cur);
        if (!m) {
          next.push(cur);
          continue;
        }
        expandedAny = true;
        const prefix = m[1]!;
        const parts = m[2]!.split(",");
        const suffix = m[3]!;
        for (const p of parts) {
          if (next.length >= MAX_EXPAND) break;
          next.push(`${prefix}${p}${suffix}`);
        }
      }
      results = next;
      if (!expandedAny || results.length >= MAX_EXPAND) break;
    }
    return results;
  };

  const globSegmentToRegex = (seg: string): RegExp => {
    let re = "^";
    for (let i = 0; i < seg.length; i += 1) {
      const ch = seg[i]!;
      if (ch === "*") re += "[^/]*";
      else if (ch === "?") re += "[^/]";
      else if (ch === "[") {
        const close = seg.indexOf("]", i + 1);
        if (close > i + 1) {
          const inner = seg.slice(i + 1, close).replace(/\\/g, "\\\\");
          re += `[${inner.startsWith("!") ? `^${inner.slice(1)}` : inner}]`;
          i = close;
        } else {
          re += "\\[";
        }
      } else {
        re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    return new RegExp(`${re}$`);
  };

  const expandFilesystemGlobs = (rawPattern: string, cwd: string): string[] => {
    if (!/[*?[]/.test(rawPattern) || !rawPattern.includes("/")) return [];
    const expanded = expandTilde(rawPattern.trim());
    if (!expanded) return [];
    const abs = path.isAbsolute(expanded) ? expanded : path.join(cwd, expanded);
    const parts = abs.split("/").filter((p) => p.length > 0);
    let dirs = ["/"];
    const MAX_MATCHES = 128;
    for (const part of parts) {
      const next: string[] = [];
      if (!/[*?[]/.test(part)) {
        for (const d of dirs) {
          const cand = path.join(d, part);
          if (fs.existsSync(cand)) next.push(cand);
          if (next.length >= MAX_MATCHES) break;
        }
      } else {
        const rx = globSegmentToRegex(part);
        for (const d of dirs) {
          let entries: string[];
          try {
            entries = fs.readdirSync(d);
          } catch {
            continue;
          }
          for (const ent of entries) {
            if (!rx.test(ent)) continue;
            next.push(path.join(d, ent));
            if (next.length >= MAX_MATCHES) break;
          }
          if (next.length >= MAX_MATCHES) break;
        }
      }
      dirs = next;
      if (dirs.length === 0) break;
    }
    return dirs;
  };

  const matchesRawOrResolvedPathRule = (rawCandidate: string, rule: CompiledRuleReadEntry, cwd = baseCwd): boolean => {
    const trimmed = rawCandidate.trim();
    if (!trimmed) return false;
    const checkOne = (val: string): boolean => {
      const cands: string[] = [val];
      let exclCands: string[] = [val];
      const pair = resolveCanonical(val, cwd);
      if (pair) {
        cands.push(pair.canonical, pair.resolved);
        exclCands = rule.action === "deny" ? [pair.canonical] : [pair.canonical, pair.resolved];
      }
      return matchesPathRule(cands, rule, exclCands);
    };
    const braceVariants = trimmed.includes("{") && trimmed.includes(",") ? expandSimpleBraces(trimmed) : [trimmed];
    for (const variant of braceVariants) {
      if (checkOne(variant)) return true;
      if (rule.action === "deny" && /[*?[]/.test(variant) && variant.includes("/")) {
        for (const matchedPath of expandFilesystemGlobs(variant, cwd)) {
          if (checkOne(matchedPath)) return true;
        }
      }
    }
    return false;
  };

  const INTERPRETER_EXE_RE =
    /^(?:python[\d.]*|node|bun|deno|perl|ruby|php|lua|awk|gawk|mawk|sed|jq|sqlite3|osascript|xargs|(?:ba|da|z|k|fi|a|tc|c)?sh)$/i;

  const scanTextForBlockedPaths = (text: string, rule: CompiledRuleReadEntry, cwd: string): boolean => {
    const subTokens = text.match(/[^\s'"`,;:()[\]{}]+/g);
    if (!subTokens) return false;
    for (const st of subTokens) {
      if (st.includes("/") && matchesRawOrResolvedPathRule(st, rule, cwd)) return true;
    }
    return false;
  };

  const matchedRules: CompiledRuleReadEntry[] = [];
  const targetCandidates: string[] = [];
  if (READ_TOOLS.has(toolName)) {
    const rawTarget = args.Path ?? args.AbsolutePath ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget !== "string" || !rawTarget.trim()) return;
    const pair = resolveCanonical(rawTarget);
    if (!pair) return;
    const candidates = [pair.canonical, pair.resolved];
    targetCandidates.push(...candidates);
    for (const rule of rules) {
      if (!rule.tools.includes(toolName)) continue;
      // Never let a `require_read` rule block reading its own required rule file.
      if (rule.action !== "deny" && candidates.some((c) => rule.requiredPaths.includes(c))) {
        continue;
      }
      const exclCands = rule.action === "deny" ? [pair.canonical] : candidates;
      if (matchesPathRule(candidates, rule, exclCands)) matchedRules.push(rule);
    }
  } else if (WRITE_TOOLS.has(toolName)) {
    const rawTarget = args.Path ?? args.TargetFile ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof rawTarget !== "string" || !rawTarget.trim()) return;
    const pair = resolveCanonical(rawTarget);
    if (!pair) return;
    const candidates = [pair.canonical, pair.resolved];
    targetCandidates.push(...candidates);
    const targetExists = fs.existsSync(pair.canonical);
    for (const rule of rules) {
      if (!rule.tools.includes(toolName)) continue;
      if (rule.pathPatterns.length === 0) continue;
      if (
        rule.action !== "deny" &&
        (toolName === "write_file" || toolName === "write_to_file") &&
        !targetExists &&
        candidates.some((c) => rule.requiredPaths.includes(c))
      ) {
        continue;
      }
      const exclCands = rule.action === "deny" ? [pair.canonical] : candidates;
      if (matchesPathRule(candidates, rule, exclCands)) matchedRules.push(rule);
    }
  } else if (toolName === "run_command") {
    const rawCmd = typeof args.CommandLine === "string" ? args.CommandLine : "";
    if (!rawCmd.trim()) return;
    const cmdExeRules = rules.filter((r) => r.tools.includes("run_command") && r.commandExecutables.length > 0);
    const cmdDenyPathRules = rules.filter(
      (r) => r.action === "deny" && r.tools.includes("run_command") && r.pathPatterns.length > 0,
    );
    if (cmdExeRules.length === 0 && cmdDenyPathRules.length === 0) return;
    const parsed = extractCmds(rawCmd, baseCwd, home);

    // Evaluate fail-closed path-based deny rules FIRST, even on unparseable shell commands.
    for (const rule of cmdDenyPathRules) {
      let blocked = matchesRawOrResolvedPathRule(baseCwd, rule, baseCwd);
      if (!blocked && !parsed.ok) {
        blocked =
          parsed.rawPathCandidates.some((cand) => matchesRawOrResolvedPathRule(cand, rule, baseCwd)) ||
          (parsed.redirectPaths ?? []).some((rp) => matchesRawOrResolvedPathRule(rp, rule, baseCwd)) ||
          matchesPathRule([rawCmd], rule) ||
          scanTextForBlockedPaths(rawCmd, rule, baseCwd);
      } else if (!blocked && parsed.ok) {
        if ((parsed.redirectPaths ?? []).some((rp) => matchesRawOrResolvedPathRule(rp, rule, baseCwd))) {
          blocked = true;
        }
        for (const cmd of parsed.commands) {
          if (blocked) break;
          if (matchesRawOrResolvedPathRule(cmd.cwd, rule, baseCwd)) {
            blocked = true;
            break;
          }
          if ((cmd.redirectPaths ?? []).some((rp) => matchesRawOrResolvedPathRule(rp, rule, cmd.cwd))) {
            blocked = true;
            break;
          }
          const excluded = rule.excludeCommandPatterns.some((pat) => {
            try {
              return new RegExp(pat, "i").test(cmd.commandLine);
            } catch {
              return false;
            }
          });
          if (excluded) continue;
          for (const arg of cmd.args) {
            if (matchesRawOrResolvedPathRule(arg, rule, cmd.cwd)) {
              blocked = true;
              break;
            }
            if (/[\s'"`,;:()[\]{}]/.test(arg) && scanTextForBlockedPaths(arg, rule, cmd.cwd)) {
              blocked = true;
              break;
            }
          }
          if (!blocked && cmd.heredocBodies && cmd.heredocBodies.length > 0 && INTERPRETER_EXE_RE.test(cmd.exe)) {
            for (const body of cmd.heredocBodies) {
              if (scanTextForBlockedPaths(body, rule, cmd.cwd)) {
                blocked = true;
                break;
              }
            }
          }
        }
      }
      if (blocked) matchedRules.push(rule);
    }

    if (!parsed.ok) {
      // Fail closed for executable `action: "deny"` rules even when the shell command fails to parse.
      const rawWords = rawCmd
        .split(/[\s;|&()]+/)
        .map((w) => w.replace(/^['"]+|['"]+$/g, ""))
        .filter(Boolean);
      for (const rule of cmdExeRules) {
        if (rule.action !== "deny") continue;
        const exeSet = new Set(rule.commandExecutables.map((e) => e.toLowerCase()));
        if (rawWords.some((w) => exeSet.has(path.basename(w).toLowerCase()))) {
          if (!matchedRules.includes(rule)) matchedRules.push(rule);
        }
      }
      if (matchedRules.length === 0 && cmdExeRules.length > 0) {
        audit("rule_read_unknown", { reason: parsed.reason });
        return;
      }
    } else {
      for (const rule of cmdExeRules) {
        const exeSet = new Set(rule.commandExecutables.map((e) => e.toLowerCase()));
        const hit = parsed.commands.some((cmd) => {
          if (!exeSet.has(cmd.exe.toLowerCase())) return false;
          if (rule.action !== "deny" && isHelpOrVer(cmd.args)) return false;
          const excluded = rule.excludeCommandPatterns.some((pat) => {
            try {
              return new RegExp(pat, "i").test(cmd.commandLine);
            } catch {
              return false;
            }
          });
          return !excluded;
        });
        if (hit && !matchedRules.includes(rule)) matchedRules.push(rule);
      }
    }
  } else if (toolName === "call_mcp_tool") {
    const serverName = typeof args.ServerName === "string" ? args.ServerName : "";
    const mcpTool = typeof args.ToolName === "string" ? args.ToolName : "";
    if (!serverName || !mcpTool) return;
    const collectMcpStrings = (val: unknown, out: string[], depth = 0) => {
      if (depth > 6 || out.length >= 256 || val === null || val === undefined) return;
      if (typeof val === "string") {
        if (val.trim()) out.push(val);
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) collectMcpStrings(item, out, depth + 1);
        return;
      }
      if (typeof val === "object") {
        for (const v of Object.values(val as Record<string, unknown>)) {
          collectMcpStrings(v, out, depth + 1);
        }
      }
    };
    const mcpArgStrings: string[] = [];
    collectMcpStrings(args.Arguments ?? args, mcpArgStrings);
    for (const rule of rules) {
      if (!rule.tools.includes("call_mcp_tool")) continue;
      if (!rule.mcpServer && rule.mcpToolPatterns.length === 0 && rule.pathPatterns.length === 0) continue;
      if (rule.mcpServer && rule.mcpServer !== serverName) continue;
      const toolMatched =
        rule.mcpToolPatterns.length === 0 ||
        rule.mcpToolPatterns.some((pat) => {
          try {
            return new RegExp(pat, "i").test(mcpTool);
          } catch {
            return false;
          }
        });
      if (!toolMatched) continue;
      if (rule.pathPatterns.length > 0) {
        const pathMatched = mcpArgStrings.some(
          (s) =>
            matchesRawOrResolvedPathRule(s, rule, baseCwd) ||
            (/[\s'"`,;:()[\]{}]/.test(s) && scanTextForBlockedPaths(s, rule, baseCwd)),
        );
        if (!pathMatched) continue;
      }
      matchedRules.push(rule);
    }
  }

  if (matchedRules.length === 0) return;

  const digestProof = (kind: "path" | "rule", value: string): string =>
    crypto.createHash("sha256").update(`sr-${kind}-v1:${convId || "no-conv"}\0${value}`).digest("hex").slice(0, 32);

  // Unconditional fail-closed block rules (`action: "deny"`) reject immediately, even if `conversationId` is absent.
  const matchedDenyRules = matchedRules.filter((r) => r.action === "deny");
  if (matchedDenyRules.length > 0) {
    const SENSITIVE_BLOCK_RE =
      /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;
    const egDirBlock = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d");
    const convSensBlock = Boolean(convHash && fs.existsSync(path.join(egDirBlock, "sensitive", `${convHash}.flag`)));
    const blockAuditIds = matchedDenyRules.map((r) =>
      convSensBlock || SENSITIVE_BLOCK_RE.test(r.id) || SENSITIVE_BLOCK_RE.test(baseCwd)
        ? `redacted:${digestProof("rule", r.id).slice(0, 12)}`
        : r.id,
    );
    audit("rule_read_block", { ruleIds: blockAuditIds });
    const allBlockIds = matchedDenyRules.map((r) => r.id).join(",");
    const details = matchedDenyRules
      .map((r) => r.denyReason || r.guidancePath || `Rule "${r.id}" blocks this access`)
      .join("; ");
    const reason =
      `[SR:RULE_GUARD_BLOCK:${allBlockIds}] ${details} ` +
      `STOP: do not attempt to read, modify, or extract these protected files via ${toolName} or alternative tools.`;
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    return;
  }

  if (!convHash) return;

  // Build exact set of required paths and salted digests for matched rules so we never lose reads to eviction or redaction (H4).
  const neededPathByNorm = new Map<string, string[]>();
  const neededPathByDigest = new Map<string, string[]>();
  const neededRuleByDigest = new Map<string, string>();
  for (const r of matchedRules) {
    neededRuleByDigest.set(digestProof("rule", r.id), r.id);
    for (const req of r.requiredPaths) {
      const norm = req.normalize("NFC");
      const byNorm = neededPathByNorm.get(norm);
      if (byNorm) byNorm.push(req);
      else neededPathByNorm.set(norm, [req]);
      const dg = digestProof("path", norm);
      const byDg = neededPathByDigest.get(dg);
      if (byDg) byDg.push(req);
      else neededPathByDigest.set(dg, [req]);
    }
  }
  const readPaths: Record<string, number> = {};
  const readRanges: Record<string, Array<{ step: number; start: number; end: number }>> = {};
  const pushReadRange = (req: string, step: number, start: number, end: number) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) return;
    const list = readRanges[req];
    if (list) list.push({ step, start, end });
    else readRanges[req] = [{ step, start, end }];
  };
  const satisfiedRules: Record<string, number> = {};
  const ledgerActivity: Array<{ step: number; kind: "full_read" | "partial_read" | "failed_read" | "cmd_ok" }> = [];

  // 1. Reconstruct reads & rule satisfactions from the single append-only PostToolUse ledger (M1).
  const ledgerPath = path.join(
    paseoHome,
    "plugin-data",
    "paseo-smart-router",
    "agy-exit-gates.d",
    "ledgers",
    `${convHash}.jsonl`,
  );
  let hasLedger = false;
  try {
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    hasLedger = true;
    for (const ln of rawLedger.split("\n")) {
      if (!ln.trim()) continue;
      let row: {
        stepIdx?: number | null;
        name?: string;
        ok?: boolean;
        path?: string;
        realPath?: string;
        pathDigests?: string[];
        fullRead?: boolean;
        readRange?: [number, number];
        satisfiedRuleIds?: string[];
        satisfiedRuleDigests?: string[];
      };
      try {
        row = JSON.parse(ln);
      } catch {
        continue;
      }
      const stepNum = typeof row.stepIdx === "number" && Number.isFinite(row.stepIdx) ? row.stepIdx : 0;
      if (row.name === "read_file" || row.name === "view_file") {
        if (row.ok !== true) {
          ledgerActivity.push({ step: stepNum, kind: "failed_read" });
          continue;
        }
        ledgerActivity.push({ step: stepNum, kind: row.fullRead === false ? "partial_read" : "full_read" });
      }
      if (row.ok !== true) continue;
      if (row.name === "read_file" || row.name === "view_file") {
        const matchedReqs = new Set<string>();
        for (const p of [row.path, row.realPath]) {
          if (typeof p !== "string") continue;
          const targets = neededPathByNorm.get(p.normalize("NFC"));
          if (!targets) continue;
          for (const req of targets) matchedReqs.add(req);
        }
        if (Array.isArray(row.pathDigests)) {
          for (const dg of row.pathDigests) {
            if (typeof dg !== "string") continue;
            const targets = neededPathByDigest.get(dg);
            if (!targets) continue;
            for (const req of targets) matchedReqs.add(req);
          }
        }
        if (row.fullRead !== false) {
          for (const req of matchedReqs) {
            if ((readPaths[req] ?? -2) < stepNum) readPaths[req] = stepNum;
          }
        } else if (
          Array.isArray(row.readRange) &&
          row.readRange.length === 2 &&
          typeof row.readRange[0] === "number" &&
          typeof row.readRange[1] === "number"
        ) {
          for (const req of matchedReqs) {
            pushReadRange(req, stepNum, row.readRange[0], row.readRange[1]);
          }
        }
      }
      if (row.name === "run_command") {
        ledgerActivity.push({ step: stepNum, kind: "cmd_ok" });
        if (Array.isArray(row.satisfiedRuleIds)) {
          for (const rid of row.satisfiedRuleIds) {
            if (typeof rid === "string" && (satisfiedRules[rid] ?? -2) < stepNum) {
              satisfiedRules[rid] = stepNum;
            }
          }
        }
        if (Array.isArray(row.satisfiedRuleDigests)) {
          for (const dg of row.satisfiedRuleDigests) {
            if (typeof dg !== "string") continue;
            const rid = neededRuleByDigest.get(dg);
            if (rid && (satisfiedRules[rid] ?? -2) < stepNum) {
              satisfiedRules[rid] = stepNum;
            }
          }
        }
      }
    }
  } catch {
    hasLedger = false;
  }

  // 2. Scan transcriptPath in full chunks to EOF (H4: zero 8 MiB cutoff!) for latest completed CHECKPOINT
  //    and latest PLANNER_RESPONSE (so parallel tool batches in one turn count as 1 denial turn).
  //    Also hydrate warm pre-plugin sessions when no PostToolUse ledger exists yet.
  let lastCheckpointStep = -1;
  let lastPlannerStep = -1;
  let transcriptReadAttempts = 0;
  const transcriptPath =
    typeof input.transcriptPath === "string" && input.transcriptPath.trim() ? input.transcriptPath.trim() : "";
  if (transcriptPath) {
    const cursorDir = path.join(guardRoot, "checkpoints");
    const cursorPath = path.join(cursorDir, `${convHash}.json`);
    let cursorOffset = 0;
    let cursorIno: number | undefined;
    if (hasLedger) {
      try {
        const prev = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
        if (prev && typeof prev === "object") {
          if (typeof prev.offset === "number" && prev.offset >= 0) cursorOffset = prev.offset;
          if (typeof prev.ino === "number") cursorIno = prev.ino;
          if (typeof prev.lastCheckpointStep === "number") lastCheckpointStep = prev.lastCheckpointStep;
          if (typeof prev.lastPlannerStep === "number") lastPlannerStep = prev.lastPlannerStep;
        }
      } catch {
        // Fresh cursor.
      }
    }

    let fd: number | null = null;
    try {
      const st = fs.statSync(transcriptPath);
      if (st.isFile() && st.size > 0) {
        const replaced =
          !hasLedger ||
          (cursorIno !== undefined && cursorIno !== st.ino) ||
          st.size < cursorOffset;
        let offset = replaced ? 0 : cursorOffset;
        if (replaced) {
          lastCheckpointStep = -1;
          lastPlannerStep = -1;
        }

        if (st.size > offset) {
          fd = fs.openSync(transcriptPath, "r");
          const CHUNK = 2 * 1024 * 1024;
          const buf = Buffer.alloc(CHUNK);
          let carry = "";
          let committedOffset = offset;
          const hydrateSteps: Array<{
            type?: string;
            status?: string;
            step_index?: number;
            content?: string;
            exit_code?: number;
            tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
          }> = [];

          while (offset < st.size) {
            const toRead = Math.min(CHUNK, st.size - offset);
            const n = fs.readSync(fd, buf, 0, toRead, offset);
            if (n <= 0) break;
            const rawChunk = buf.subarray(0, n);
            const lastNl = rawChunk.lastIndexOf(0x0a);
            if (lastNl < 0) {
              carry += rawChunk.toString("utf8");
              offset += n;
              continue;
            }
            const text = carry + rawChunk.subarray(0, lastNl + 1).toString("utf8");
            carry = rawChunk.subarray(lastNl + 1).toString("utf8");
            committedOffset = offset + lastNl + 1;
            offset += n;

            for (const ln of text.split("\n")) {
              if (!ln.trim()) continue;
              if (!hasLedger) {
                try {
                  const s = JSON.parse(ln);
                  hydrateSteps.push(s);
                  if (
                    s?.type === "CHECKPOINT" &&
                    s?.status === "DONE" &&
                    typeof s.step_index === "number" &&
                    s.step_index > lastCheckpointStep
                  ) {
                    lastCheckpointStep = s.step_index;
                  } else if (
                    s?.type === "PLANNER_RESPONSE" &&
                    typeof s.step_index === "number" &&
                    s.step_index > lastPlannerStep
                  ) {
                    lastPlannerStep = s.step_index;
                  }
                } catch {
                  // ignore malformed line
                }
              } else if (ln.includes('"CHECKPOINT"') || ln.includes('"PLANNER_RESPONSE"')) {
                try {
                  const s = JSON.parse(ln);
                  if (
                    s?.type === "CHECKPOINT" &&
                    s?.status === "DONE" &&
                    typeof s.step_index === "number" &&
                    s.step_index > lastCheckpointStep
                  ) {
                    lastCheckpointStep = s.step_index;
                  } else if (
                    s?.type === "PLANNER_RESPONSE" &&
                    typeof s.step_index === "number" &&
                    s.step_index > lastPlannerStep
                  ) {
                    lastPlannerStep = s.step_index;
                  }
                } catch {
                  // ignore malformed line
                }
              }
            }
          }

          // Flush a complete trailing JSON line without a final newline (without advancing committedOffset past it).
          if (carry.trim()) {
            try {
              const s = JSON.parse(carry);
              if (!hasLedger) hydrateSteps.push(s);
              if (
                s?.type === "CHECKPOINT" &&
                s?.status === "DONE" &&
                typeof s.step_index === "number" &&
                s.step_index > lastCheckpointStep
              ) {
                lastCheckpointStep = s.step_index;
              } else if (
                s?.type === "PLANNER_RESPONSE" &&
                typeof s.step_index === "number" &&
                s.step_index > lastPlannerStep
              ) {
                lastPlannerStep = s.step_index;
              }
            } catch {
              // Incomplete trailing JSON line.
            }
          }

          // Hydrate pre-plugin warm session reads/commands strictly from unambiguous transcript steps.
          if (!hasLedger && hydrateSteps.length > 0) {
            for (let i = 0; i < hydrateSteps.length; i += 1) {
              const step = hydrateSteps[i]!;
              if (step.type !== "PLANNER_RESPONSE" || !Array.isArray(step.tool_calls)) continue;
              const stepNum = typeof step.step_index === "number" ? step.step_index : 0;
              for (const tc of step.tool_calls) {
                if (tc.name === "read_file" || tc.name === "view_file") {
                  transcriptReadAttempts += 1;
                }
              }
              const nextGenerics: typeof hydrateSteps = [];
              for (let j = i + 1; j < hydrateSteps.length; j += 1) {
                if (hydrateSteps[j]!.type === "GENERIC") nextGenerics.push(hydrateSteps[j]!);
                else if (hydrateSteps[j]!.type === "PLANNER_RESPONSE") break;
              }
              if (nextGenerics.length !== step.tool_calls.length) continue;
              for (let k = 0; k < step.tool_calls.length; k += 1) {
                const tc = step.tool_calls[k]!;
                const tcArgs = tc.args && typeof tc.args === "object" ? tc.args : {};
                const gen = nextGenerics[k]!;
                if (tc.name === "read_file" || tc.name === "view_file") {
                  if (gen.status !== "DONE") continue;
                  if (typeof gen.exit_code === "number" && gen.exit_code !== 0) continue;
                  const genContent = typeof gen.content === "string" ? gen.content.trim() : "";
                  if (
                    !genContent ||
                    /^(?:Error:|ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EINVAL|Permission denied|File not found|Failed to read|Cannot read)/i.test(
                      genContent,
                    )
                  ) {
                    continue;
                  }
                  const rawP = tcArgs.Path ?? tcArgs.AbsolutePath ?? tcArgs.FilePath ?? tcArgs.file_path ?? tcArgs.path;
                  if (typeof rawP !== "string" || !rawP.trim()) continue;
                  const pair = resolveCanonical(rawP);
                  if (!pair) continue;
                  const resolvedTargets = neededPathByNorm.get(pair.resolved.normalize("NFC")) ?? [];
                  const canonicalTargets = neededPathByNorm.get(pair.canonical.normalize("NFC")) ?? [];
                  if (resolvedTargets.length === 0 && canonicalTargets.length === 0) continue;
                  const hasStart = tcArgs.StartLine !== undefined && tcArgs.StartLine !== null;
                  const hasEnd = tcArgs.EndLine !== undefined && tcArgs.EndLine !== null;
                  const hasOffset = tcArgs.ByteOffset !== undefined && tcArgs.ByteOffset !== null;
                  const startLine =
                    typeof tcArgs.StartLine === "number" && Number.isFinite(tcArgs.StartLine)
                      ? tcArgs.StartLine
                      : undefined;
                  const endLine =
                    typeof tcArgs.EndLine === "number" && Number.isFinite(tcArgs.EndLine)
                      ? tcArgs.EndLine
                      : undefined;
                  const byteOffset =
                    typeof tcArgs.ByteOffset === "number" && Number.isFinite(tcArgs.ByteOffset)
                      ? tcArgs.ByteOffset
                      : undefined;
                  let full = true;
                  let hydratedRange: [number, number] | null = null;
                  if (
                    (hasStart && startLine === undefined) ||
                    (hasEnd && endLine === undefined) ||
                    (hasOffset && (byteOffset === undefined || byteOffset !== 0))
                  ) {
                    full = false;
                  } else if (hasStart || hasEnd) {
                    let actualLines: number | null = null;
                    try {
                      const c = fs.readFileSync(pair.canonical, "utf8");
                      const tr = c.endsWith("\n") ? c.slice(0, -1) : c;
                      actualLines = tr.length === 0 ? 0 : tr.split("\n").length;
                    } catch {
                      actualLines = null;
                    }
                    full =
                      (startLine === undefined || startLine === 1) &&
                      (endLine === undefined || (actualLines !== null && endLine >= actualLines));
                    if (!full) {
                      const effStart = startLine ?? 1;
                      const effEnd = endLine ?? actualLines ?? undefined;
                      if (effStart >= 1 && effEnd !== undefined && effEnd >= effStart) {
                        hydratedRange = [Math.floor(effStart), Math.floor(effEnd)];
                      }
                    }
                  }
                  if (full) {
                    for (const req of [...resolvedTargets, ...canonicalTargets]) {
                      if ((readPaths[req] ?? -2) < stepNum) readPaths[req] = stepNum;
                    }
                  } else if (hydratedRange) {
                    for (const req of [...resolvedTargets, ...canonicalTargets]) {
                      pushReadRange(req, stepNum, hydratedRange[0], hydratedRange[1]);
                    }
                  }
                } else if (tc.name === "run_command") {
                  // H2 & H3: require explicit numeric exit_code === 0 AND unconditional execution.
                  if (gen.exit_code !== 0 || gen.status === "RUNNING") continue;
                  const rawC = typeof tcArgs.CommandLine === "string" ? tcArgs.CommandLine : "";
                  if (!rawC.trim()) continue;
                  const extracted = extractCmds(rawC, baseCwd, home);
                  if (!extracted.ok) continue;
                  const uncond = extracted.commands.filter((c) => !c.conditional);
                  for (const rule of matchedRules) {
                    const hit = rule.satisfiedByCommandPatterns.some((pat) => {
                      try {
                        const rx = new RegExp(pat, "i");
                        return uncond.some((c) => rx.test(c.commandLine));
                      } catch {
                        return false;
                      }
                    });
                    if (hit && (satisfiedRules[rule.id] ?? -2) < stepNum) {
                      satisfiedRules[rule.id] = stepNum;
                    }
                  }
                }
              }
            }
          }

          if (hasLedger) {
            try {
              fs.mkdirSync(cursorDir, { recursive: true, mode: 0o700 });
              const tmp = `${cursorPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
              fs.writeFileSync(
                tmp,
                `${JSON.stringify({ ino: st.ino, offset: committedOffset, lastCheckpointStep, lastPlannerStep })}\n`,
                { mode: 0o600 },
              );
              fs.renameSync(tmp, cursorPath);
            } catch {
              // Cursor cache is purely an optimization.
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

  const lineCountCache = new Map<string, number | null>();
  const getFileLineCount = (reqPath: string): number | null => {
    if (lineCountCache.has(reqPath)) return lineCountCache.get(reqPath)!;
    let count: number | null = null;
    try {
      const content = fs.readFileSync(reqPath, "utf8");
      const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
      count = trimmed.length === 0 ? 0 : trimmed.split("\n").length;
    } catch {
      count = null;
    }
    lineCountCache.set(reqPath, count);
    return count;
  };
  const evaluateRequiredPathRead = (
    reqPath: string,
    minStep: number,
  ): {
    satisfiedStep: number;
    partialSummary?: string;
  } => {
    const directStep = readPaths[reqPath] ?? -2;
    if (directStep > minStep) return { satisfiedStep: directStep };
    const ranges = (readRanges[reqPath] ?? []).filter((r) => r.step > minStep);
    if (ranges.length === 0) return { satisfiedStep: -2 };
    const totalLines = getFileLineCount(reqPath);
    const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number; maxStep: number }> = [];
    for (const iv of sorted) {
      const last = merged[merged.length - 1];
      if (!last || iv.start > last.end + 1) {
        merged.push({ start: iv.start, end: iv.end, maxStep: iv.step });
      } else {
        if (iv.end > last.end) last.end = iv.end;
        if (iv.step > last.maxStep) last.maxStep = iv.step;
      }
    }
    if (totalLines !== null && totalLines > 0) {
      const covering = merged.find((m) => m.start <= 1 && m.end >= totalLines);
      if (covering) return { satisfiedStep: covering.maxStep };
    }
    const spans = merged.map((m) => `${m.start}-${m.end}`).join(", ");
    return {
      satisfiedStep: -2,
      partialSummary:
        totalLines !== null
          ? `covered lines ${spans} of ${totalLines}`
          : `covered lines ${spans} (incomplete)`,
    };
  };

  const missing: CompiledRuleReadEntry[] = [];
  const satisfiedMatched: CompiledRuleReadEntry[] = [];
  const partialHintByRuleId = new Map<string, string>();
  const coverageSigByRuleId = new Map<string, string>();
  const effectiveStepByRuleId = new Map<string, number>();
  for (const rule of matchedRules) {
    const minStep = rule.resetOnCompaction !== false ? lastCheckpointStep : -2;
    let bestPathStep = -2;
    let partialHint: string | undefined;
    const covParts: string[] = [];
    for (const req of rule.requiredPaths) {
      const evalRes = evaluateRequiredPathRead(req, minStep);
      if (evalRes.satisfiedStep > bestPathStep) bestPathStep = evalRes.satisfiedStep;
      if (evalRes.partialSummary) {
        if (!partialHint) partialHint = evalRes.partialSummary;
        covParts.push(`${digestProof("path", req.normalize("NFC")).slice(0, 8)}:${evalRes.partialSummary}`);
      }
    }
    coverageSigByRuleId.set(
      rule.id,
      covParts.length > 0 ? crypto.createHash("sha256").update(covParts.sort().join("|")).digest("hex").slice(0, 12) : "",
    );
    const cmdStep = satisfiedRules[rule.id] ?? -2;
    const bestEffective = Math.max(bestPathStep, cmdStep);
    effectiveStepByRuleId.set(rule.id, bestEffective);
    if (bestEffective > minStep) {
      satisfiedMatched.push(rule);
      continue;
    }
    if (partialHint) partialHintByRuleId.set(rule.id, partialHint);
    missing.push(rule);
  }

  // Track consecutive same-rule denials without effective progress using opaque salted keys
  // inside a cross-process lockfile critical section (zero sensitive plaintext, zero lost counts).
  const DEADLOCK_THRESHOLD = 3;
  interface StreakRow {
    count: number;
    checkpointStep: number;
    lastEffectiveStep: number;
    coverageSig?: string;
    ruleSig: string;
    lastPlannerStep: number;
    lastStepIdx: number | null;
    lastToolCallId: string;
    firstDeniedAt: string;
    lastDeniedAt: string;
    lastToolName: string;
  }
  const streakDir = path.join(guardRoot, "denial-streaks");
  const streakPath = path.join(streakDir, `${convHash}.json`);
  const lockPath = path.join(streakDir, `${convHash}.lock`);
  const activeRuleKeys = new Set<string>(rules.map((r) => digestProof("rule", r.id)));
  const sleepSync = (ms: number) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        // busy-wait fallback if SharedArrayBuffer is unavailable
      }
    }
  };
  const withStreakLock = <T>(fn: () => T): { ok: true; value: T } | { ok: false } => {
    let lockFd: number | null = null;
    try {
      fs.mkdirSync(streakDir, { recursive: true, mode: 0o700 });
      const deadline = Date.now() + 1_200;
      while (Date.now() <= deadline) {
        try {
          lockFd = fs.openSync(lockPath, "wx", 0o600);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code !== "EEXIST") return { ok: false };
          try {
            const st = fs.statSync(lockPath);
            if (Date.now() - st.mtimeMs > 5_000) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {
            continue;
          }
          sleepSync(4 + (process.pid % 5));
        }
      }
      if (lockFd === null) return { ok: false };
      return { ok: true, value: fn() };
    } catch {
      return { ok: false };
    } finally {
      if (lockFd !== null) {
        try {
          fs.closeSync(lockFd);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
      }
    }
  };
  const loadStreaks = (): Record<string, StreakRow> | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(streakPath, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.streaks && typeof parsed.streaks === "object") {
        return parsed.streaks as Record<string, StreakRow>;
      }
      return {};
    } catch {
      return null;
    }
  };
  const saveStreaks = (streaks: Record<string, StreakRow>) => {
    try {
      // Prune only inactive rules removed from rules.json; never evict active rule streaks (L1).
      for (const k of Object.keys(streaks)) {
        if (!activeRuleKeys.has(k)) delete streaks[k];
      }
      const keys = Object.keys(streaks);
      if (keys.length === 0) {
        try {
          fs.unlinkSync(streakPath);
        } catch {
          // ignore
        }
        return;
      }
      fs.mkdirSync(streakDir, { recursive: true, mode: 0o700 });
      const tmp = `${streakPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, streaks })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, streakPath);
    } catch {
      // Streak persistence errors must never relax fail-closed enforcement.
    }
  };

  if (satisfiedMatched.length > 0 && fs.existsSync(streakPath)) {
    withStreakLock(() => {
      const existing = loadStreaks();
      if (!existing) return;
      let changed = false;
      for (const rule of satisfiedMatched) {
        const key = digestProof("rule", rule.id);
        if (Object.prototype.hasOwnProperty.call(existing, key)) {
          delete existing[key];
          changed = true;
        }
      }
      if (changed) saveStreaks(existing);
    });
  }

  if (missing.length === 0) return;

  const toolCallId = typeof input.toolCall?.id === "string" ? input.toolCall.id : "";
  const currentStepIdx = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : null;
  const nowIso = new Date().toISOString();

  const updateStreaksUnlocked = () => {
    const streaks = loadStreaks() ?? {};
    const computed = missing.map((rule) => {
      const ruleKey = digestProof("rule", rule.id);
      const minStep = rule.resetOnCompaction !== false ? lastCheckpointStep : -2;
      let lastEffectiveStep = effectiveStepByRuleId.get(rule.id) ?? (satisfiedRules[rule.id] ?? -2);
      for (const req of rule.requiredPaths) {
        const st = readPaths[req] ?? -2;
        if (st > lastEffectiveStep) lastEffectiveStep = st;
      }
      const ruleSig = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            p: rule.requiredPaths,
            c: rule.satisfiedByCommandPatterns,
            r: rule.resetOnCompaction !== false,
          }),
        )
        .digest("hex")
        .slice(0, 16);
      const coverageSig = coverageSigByRuleId.get(rule.id) ?? "";
      const prev = streaks[ruleKey];
      const sameContext = Boolean(
        prev &&
          typeof prev.count === "number" &&
          prev.count >= 1 &&
          prev.checkpointStep === minStep &&
          prev.lastEffectiveStep === lastEffectiveStep &&
          (prev.coverageSig ?? "") === coverageSig &&
          prev.ruleSig === ruleSig,
      );
      const isDuplicateToolCall = Boolean(sameContext && toolCallId && prev?.lastToolCallId === toolCallId);
      const isSamePlannerBatch = Boolean(
        sameContext &&
          lastPlannerStep >= 0 &&
          typeof prev?.lastPlannerStep === "number" &&
          prev.lastPlannerStep === lastPlannerStep,
      );
      // When transcript lacks PLANNER_RESPONSE (e.g. empty or truncated), collapse identical stepIdx calls conservatively.
      const isSameStepFallback = Boolean(
        sameContext &&
          lastPlannerStep < 0 &&
          currentStepIdx !== null &&
          typeof prev?.lastStepIdx === "number" &&
          prev.lastStepIdx === currentStepIdx,
      );
      const count = !sameContext
        ? 1
        : isDuplicateToolCall || isSamePlannerBatch || isSameStepFallback
          ? prev!.count
          : prev!.count + 1;
      const incremented = !sameContext || (!isDuplicateToolCall && !isSamePlannerBatch && !isSameStepFallback);
      streaks[ruleKey] = {
        count,
        checkpointStep: minStep,
        lastEffectiveStep,
        coverageSig,
        ruleSig,
        lastPlannerStep,
        lastStepIdx: currentStepIdx,
        lastToolCallId: toolCallId,
        firstDeniedAt: sameContext && prev?.firstDeniedAt ? prev.firstDeniedAt : nowIso,
        lastDeniedAt: nowIso,
        lastToolName: toolName,
      };
      return { rule, minStep, count, incremented };
    });
    saveStreaks(streaks);
    return computed;
  };

  const lockResult = withStreakLock(updateStreaksUnlocked);
  const missingMeta = lockResult.ok
    ? lockResult.value
    : missing.map((rule) => ({
        rule,
        minStep: rule.resetOnCompaction !== false ? lastCheckpointStep : -2,
        count: 1,
        incremented: false,
      }));

  const first = missing[0]!;
  const allIds = missing.map((r) => r.id).join(",");
  const formatConcretePath = (r: CompiledRuleReadEntry): string => {
    const raw = r.guidancePath;
    if (!raw) return r.requiredPaths[0] ?? "";
    if (raw.startsWith("~/") && home) {
      const expanded = expandTilde(raw);
      return expanded !== raw ? `${expanded} (${raw})` : raw;
    }
    return raw;
  };
  const guidanceLines = missing.map((r) => {
    const pathLabel = formatConcretePath(r);
    return r.guidanceCommand
      ? `read "${pathLabel}" with read_file (omit StartLine/EndLine/ByteOffset for a full read) OR run \`${r.guidanceCommand}\``
      : `read "${pathLabel}" with read_file (omit StartLine/EndLine/ByteOffset for a full read)`;
  });
  const immediatePartialHints = missing
    .map((r) => {
      const hint = partialHintByRuleId.get(r.id);
      return hint ? `"${r.id}" had only partial read(s) (${hint})` : null;
    })
    .filter((x): x is string => Boolean(x));
  const SENSITIVE_AUDIT_RE =
    /(?:^|[\s/_.-])(?:investment|investments|trading|broker|brokerage|portfolio|positions|sec-filing|secrets?|credentials?|keychain|bitwarden|vault-secrets|passwords?|tokens?|billing-keys|tax|taxes|bank|banking|medical|health-records)(?:$|[\s/_.-])|(?:secrets\.env|\.env(?:\b|[._-])|id_ed25519|id_rsa|pages\/projects\/investment|AI\/scripts\/investment|投资|持仓|仓位|证券|券商|实盘交易|私钥|密钥库|涉密|机密账单|体检|血脂|心率|病历|处方|信用卡|银行卡|保单|报税)/i;
  const egDir = path.join(paseoHome, "plugin-data", "paseo-smart-router", "agy-exit-gates.d");
  const convSensitive = fs.existsSync(path.join(egDir, "sensitive", `${convHash}.flag`));
  const skipPaths: string[] = [];
  try {
    const ptrNames = fs.readdirSync(egDir).filter((n) => /^inst-.*\.json$/.test(n)).sort();
    const newestPtr = ptrNames[ptrNames.length - 1];
    if (newestPtr) {
      const ptr = JSON.parse(fs.readFileSync(path.join(egDir, newestPtr), "utf8"));
      if (Array.isArray(ptr?.skipPaths)) {
        for (const sp of ptr.skipPaths) {
          if (typeof sp === "string" && sp) {
            skipPaths.push(path.normalize(sp).normalize("NFC").toLowerCase().replace(/\/+$/, ""));
          }
        }
      }
    }
  } catch {
    // Broker pointer optional when only rule-read-guard is active.
  }
  const matchesSkipPath = (raw: string): boolean => {
    if (!raw || skipPaths.length === 0) return false;
    const norm = path.normalize(raw).normalize("NFC").toLowerCase();
    for (const sp of skipPaths) {
      if (norm === sp || norm.startsWith(`${sp}${path.sep}`)) return true;
    }
    return false;
  };
  const isSensitivePath = (raw: string): boolean => {
    if (!raw) return false;
    if (SENSITIVE_AUDIT_RE.test(raw) || matchesSkipPath(raw)) return true;
    const pair = resolveCanonical(raw);
    return Boolean(
      pair &&
        (SENSITIVE_AUDIT_RE.test(pair.resolved) ||
          SENSITIVE_AUDIT_RE.test(pair.canonical) ||
          matchesSkipPath(pair.resolved) ||
          matchesSkipPath(pair.canonical)),
    );
  };
  const contextSensitive =
    convSensitive ||
    isSensitivePath(baseCwd) ||
    targetCandidates.some((tc) => isSensitivePath(tc));
  const redactRuleId = (r: CompiledRuleReadEntry): string => {
    const isSensitiveRule =
      contextSensitive ||
      SENSITIVE_AUDIT_RE.test(r.id) ||
      r.requiredPaths.some((req) => isSensitivePath(req));
    return isSensitiveRule ? `redacted:${digestProof("rule", r.id).slice(0, 12)}` : r.id;
  };
  const auditRuleIds = missing.map(redactRuleId);
  const deadlocked = missingMeta.filter((m) => m.count >= DEADLOCK_THRESHOLD);
  const maxConsecutiveDenials = Math.max(...missingMeta.map((m) => m.count));

  const sameTurnBatch = missingMeta.length > 0 && missingMeta.every((m) => !m.incremented);
  audit("rule_read_deny", {
    ruleIds: auditRuleIds,
    checkpointStep: lastCheckpointStep,
    consecutiveDenials: maxConsecutiveDenials,
    deadlock: deadlocked.length > 0,
    sameTurnBatch,
  });

  if (deadlocked.length > 0) {
    const diagMinStep = Math.max(...deadlocked.map((d) => d.minStep));
    let fullReads = 0;
    let partialReads = 0;
    let failedReads = 0;
    let cmdsOk = 0;
    for (const ev of ledgerActivity) {
      if (ev.step <= diagMinStep) continue;
      if (ev.kind === "full_read") fullReads += 1;
      else if (ev.kind === "partial_read") partialReads += 1;
      else if (ev.kind === "failed_read") failedReads += 1;
      else if (ev.kind === "cmd_ok") cmdsOk += 1;
    }
    let diagnosticCode: "no_ledger" | "partial_reads_only" | "failed_reads_only" | "reads_unmatched" | "no_read_attempts";
    let diagDetail: string;
    if (!hasLedger && transcriptReadAttempts > 0) {
      diagnosticCode = "no_ledger";
      diagDetail = `PostToolUse ledger is missing despite ${transcriptReadAttempts} read attempt(s) in transcript (possible hook/ledger fault).`;
    } else if (partialReads > 0 && fullReads === 0) {
      diagnosticCode = "partial_reads_only";
      diagDetail = `Observed ${partialReads} partial read_file/view_file call(s) since reset and 0 full reads; omit StartLine/EndLine/ByteOffset to satisfy the rule.`;
    } else if (failedReads > 0 && fullReads === 0) {
      diagnosticCode = "failed_reads_only";
      diagDetail = `Observed ${failedReads} failed read_file/view_file call(s) since reset and 0 full reads; verify the required path exists and is readable.`;
    } else if (fullReads > 0) {
      diagnosticCode = "reads_unmatched";
      diagDetail = `Observed ${fullReads} full read_file/view_file call(s) since reset, yet none satisfied the required rule path/digest (possible path/symlink mismatch, config drift, or guard ledger fault).`;
    } else {
      diagnosticCode = "no_read_attempts";
      diagDetail = "Observed 0 read_file/view_file attempts in the ledger since reset.";
    }

    const deadlockedIds = deadlocked.map((d) => d.rule.id).join(",");
    const maxDeadlockCount = Math.max(...deadlocked.map((d) => d.count));
    if (deadlocked.some((d) => d.incremented)) {
      audit("rule_read_deadlock", {
        ruleIds: deadlocked.map((d) => redactRuleId(d.rule)),
        consecutiveDenials: maxDeadlockCount,
        threshold: DEADLOCK_THRESHOLD,
        checkpointStep: lastCheckpointStep,
        hasLedger,
        ledgerReadsSinceReset: fullReads,
        ledgerPartialReadsSinceReset: partialReads,
        ledgerFailedReadsSinceReset: failedReads,
        ledgerCmdsSinceReset: cmdsOk,
        diagnosticCode,
      });
    }

    const partialDeadlockNote =
      immediatePartialHints.length > 0 ? ` Partial read coverage: ${immediatePartialHints.join("; ")}.` : "";
    const reason =
      `[SR:RULE_READ_REQUIRED:${allIds}] [SR:RULE_READ_DEADLOCK:${deadlockedIds}] ` +
      `Deadlock detected: ${maxDeadlockCount} consecutive denials for "${deadlockedIds}" with no effective rule-read progress` +
      `${lastCheckpointStep >= 0 ? " since the latest compaction" : ""}. ` +
      `Diagnosis (${diagnosticCode}): ${diagDetail}${partialDeadlockNote} ` +
      `STOP retrying ${toolName} immediately — do not loop. ` +
      `If you have not yet completed the required full read/command, do it once (${guidanceLines.join("; then ")}); ` +
      `if you already did and remain blocked, stop now and report this deadlock blocker to the user/dispatcher.` +
      (first.guidancePath ? ` Primary path: ${first.guidancePath}` : "");
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    return;
  }

  const partialNote =
    immediatePartialHints.length > 0
      ? ` Earlier read incomplete: ${immediatePartialHints.join("; ")} — read the remaining lines or omit StartLine/EndLine/ByteOffset.`
      : "";
  const reason =
    `[SR:RULE_READ_REQUIRED:${allIds}] Required rule/skill has not been read in the current context` +
    `${lastCheckpointStep >= 0 ? " since the latest compaction" : ""} (Prompt Cache preserved).${partialNote} ` +
    `What passes: ${guidanceLines.join("; then ")} in its own turn first, then retry this ${toolName} call.` +
    (first.guidancePath ? ` Primary path: ${first.guidancePath}` : "");
  process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
}

export function agyExitGatesPostToolUseHook() {
  const nodeProgram = `(${runExitGatesPostToolUseHook.toString()})(require("node:fs"),require("node:path"),require("node:crypto"),${extractExecutedShellCommands.toString()},${summarizeShellCommandSafely.toString()})`;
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
    `ro="$h/plugin-data/paseo-smart-router/${READONLY_AGENTS_DIRNAME}/$PASEO_AGENT_ID.json"; ` +
    'restricted=0; [ ! -f "$ro" ] || restricted=1; ' +
    `d="$h/plugin-data/paseo-smart-router/${AGY_RULE_READ_GUARD_DIRNAME}"; ` +
    'inst=""; for m in "$d"/inst-*/active.enabled; do [ -f "$m" ] || continue; inst="${m%/active.enabled}"; done; ' +
    'if [ "$restricted" = 0 ] && { [ -z "$inst" ] || [ -f "$inst/optout/$PASEO_AGENT_ID.json" ]; }; then cat >/dev/null; exit 0; fi; ' +
    `exec env SMART_ROUTER_RULE_GUARD_INST="$inst" SMART_ROUTER_RULE_GUARD_ROOT="$d" node -e '${nodeProgram.replaceAll("'", "'\\''")}'`;
  return {
    matcher: "^(read_file|view_file|edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command|call_mcp_tool)$",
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
  private loadingRules?: Promise<CompiledRuleReadEntry[] | null>;
  private optedOutAgents = new Set<string>();
  private sequenceByAgent = new Map<string, number>();
  private archiveEpochByAgent = new Map<string, number>();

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

  private ensureCompiledRulesLoaded() {
    // Creation can run while the initial settings sync is still installing the shell hooks.
    return this.loadingRules ??= loadPrivateRuleReadGuardConfig(this.paseoHome, this.home, this.logger);
  }

  async openingGuidancePaths(cwd: string): Promise<string[]> {
    if (this.disposed || !this.desiredEnabled || !cwd) return [];
    let rules: CompiledRuleReadEntry[] | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const loading = this.ensureCompiledRulesLoaded();
      const loaded = await loading;
      if (this.disposed || !this.desiredEnabled) return [];
      if (loading !== this.loadingRules) continue;
      rules = loaded;
      break;
    }
    if (!rules) return [];
    const paths = new Set<string>();
    for (const rule of rules) {
      const path = rule.guidancePath;
      if (rule.action !== "require_read" || !path || /[\r\n\u2028\u2029]/.test(path) ||
          path === this.home || path.startsWith(this.home + "/")) continue;
      if (rule.workspacePathPatterns?.some(pattern => new RegExp(pattern).test(cwd))) paths.add(path);
    }
    return [...paths];
  }

  async syncPolicy(enabled: boolean): Promise<boolean> {
    if (this.disposed) return false;
    this.desiredEnabled = enabled;
    this.loadingRules = undefined;
    this.policyEpoch += 1;
    const epoch = this.policyEpoch;
    return this.runSerialized(async () => {
      if (this.disposed || this.policyEpoch !== epoch) return false;
      const instDir = this.getInstanceDir();
      if (!enabled) {
        this.compiledRules = [];
        await rm(instDir, { recursive: true, force: true }).catch(() => {});
        // H8: clean dead instances from prior crashed daemons even when booting/toggling OFF.
        await this.pruneDeadInstances();
        return false;
      }
      const rules = await this.ensureCompiledRulesLoaded();
      if (this.disposed || this.policyEpoch !== epoch) return false;
      if (!rules || rules.length === 0) {
        this.compiledRules = [];
        await rm(instDir, { recursive: true, force: true }).catch(() => {});
        await this.pruneDeadInstances();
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

  /**
   * H8: Self-heals only the current active epoch without mutating desired policy intent.
   * Never calls `syncPolicy(true)` so a concurrent disable can never be overwritten.
   */
  async ensureActiveMarker(): Promise<void> {
    if (!this.isEnabled()) return;
    const epoch = this.policyEpoch;
    const exists = await stat(join(this.getInstanceDir(), "active.enabled")).catch(() => null);
    if (exists) return;
    await this.runSerialized(async () => {
      if (this.disposed || !this.desiredEnabled || this.policyEpoch !== epoch || this.compiledRules.length === 0) {
        return;
      }
      const instDir = this.getInstanceDir();
      await mkdir(join(instDir, "optout"), { recursive: true, mode: 0o700 });
      await writeFileAtomicExclusive(join(instDir, "rules.json"), `${JSON.stringify(this.compiledRules)}\n`, 0o600);
      for (const agentId of this.optedOutAgents) {
        await writeFileAtomicExclusive(join(instDir, "optout", `${agentId}.json`), '{"optOut":true}\n', 0o600);
      }
      if (this.disposed || !this.desiredEnabled || this.policyEpoch !== epoch) {
        await rm(instDir, { recursive: true, force: true }).catch(() => {});
        return;
      }
      await writeFileAtomicExclusive(join(instDir, "active.enabled"), `${this.instanceId}\n`, 0o600);
    });
  }

  private advance(agentId: string): number {
    const seq = (this.sequenceByAgent.get(agentId) ?? 0) + 1;
    this.sequenceByAgent.set(agentId, seq);
    return seq;
  }

  private readOnlyPath(agentId: string): string {
    if (!isSafeAgentId(agentId)) throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Invalid session ID for read-only enforcement.");
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", READONLY_AGENTS_DIRNAME, `${agentId}.json`);
  }

  async hasReadOnlyMarker(agentId: string): Promise<boolean> {
    try {
      if (!(await stat(this.readOnlyPath(agentId))).isFile()) {
        throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Invalid read-only marker.");
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  private async markReadOnly(agentId: string): Promise<void> {
    try {
      await writeFileAtomicExclusive(this.readOnlyPath(agentId), '{"readOnly":true}\n', 0o600);
    } catch (cause) {
      throw new Error("[SR:READONLY_CAPABILITY_BLOCK] Cannot install read-only marker. Check plugin data permissions.", { cause });
    }
  }

  async onOpenBefore(
    request: Pick<PluginSessionOpenRequest, "agentId" | "purpose" | "background" | "labels" | "metadata">,
  ): Promise<boolean> {
    if (request.purpose !== "interactive") return false;
    const { agentId } = request;
    const restricted = isReadOnlyCapabilitySession(request);
    if (!restricted && !isSafeAgentId(agentId)) return false;
    const seq = this.advance(agentId);
    // Only archive releases an established restriction. Neither absent labels nor reload imply permission.
    const readOnly = await this.runSerialized(async () => {
      if (!restricted) return this.hasReadOnlyMarker(agentId);
      await this.markReadOnly(agentId);
      return true;
    });
    await this.setAgentOptOut(agentId, isRuleReadGuardOptedOut(request), seq);
    return readOnly;
  }

  async onAgentHint(agent: PluginHookAgent, paseo: Paseo): Promise<void> {
    if (this.disposed || !isSafeAgentId(agent.id)) return;
    const seq = this.advance(agent.id);
    const optOut = isRuleReadGuardOptedOut(agent);
    const restricted = isReadOnlyCapabilitySession(agent);
    // Opt-outs follow the newest hint. Every verified restriction in this lifetime counts.
    const archiveEpoch = this.archiveEpochByAgent.get(agent.id) ?? 0;
    const restrict = () => this.runSerialized(async () => {
      if (this.disposed || (this.archiveEpochByAgent.get(agent.id) ?? 0) !== archiveEpoch) return;
      if (!await this.hasReadOnlyMarker(agent.id)) await this.markReadOnly(agent.id);
    });
    // Apply explicit restrictions in event order before any potentially slow label lookup.
    if (restricted) await restrict();
    const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    const live = refreshed?.id === agent.id && !refreshed.archivedAt ? refreshed : undefined;
    if (!restricted && isReadOnlyCapabilitySession(live)) await restrict();
    // Missing refresh data must never undo a previously observed opt-out.
    if (optOut) await this.setAgentOptOut(agent.id, true, seq);
    else if (live) await this.setAgentOptOut(agent.id, isRuleReadGuardOptedOut(live), seq);
  }

  async onAgentArchived(agentId: string): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    // Keep both counters after archive so a delayed refresh cannot match a reused id.
    this.archiveEpochByAgent.set(agentId, (this.archiveEpochByAgent.get(agentId) ?? 0) + 1);
    const seq = this.advance(agentId);
    await this.runSerialized(async () => {
      if (!this.disposed) await rm(this.readOnlyPath(agentId), { force: true });
    });
    await this.setAgentOptOut(agentId, false, seq);
  }

  private async setAgentOptOut(agentId: string, optOut: boolean, expectedSeq: number): Promise<void> {
    await this.runSerialized(async () => {
      if (this.disposed || this.sequenceByAgent.get(agentId) !== expectedSeq) return;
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
    this.sequenceByAgent.clear();
    this.archiveEpochByAgent.clear();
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
