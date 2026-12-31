import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { PluginHandlerContext, PluginHookAgent, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { identifyBot, isLiveBotChat, residentBot, type BotSession } from "../shared/bot-identity";
import { SCHEDULE_ID_LABEL_KEY, SCHEDULE_RUN_LABEL_KEY } from "../shared/agent-helpers";
import type { ManagerInlineBrakePolicyConfig } from "../shared/settings";
import { expandHomePath, writeFileAtomicExclusive } from "./isolated-home-guard";
import { resolvePaseoHome } from "./paths";

type Paseo = PluginHandlerContext["paseo"];

export const AGY_MANAGER_BRAKE_SENTINEL_DIRNAME = "agy-manager-brake.d";
export const MANAGER_BRAKE_OPT_OUT_METADATA_KEY = "smart-router.disableManagerBrake";
export const MANAGER_BRAKE_OPT_OUT_LABEL_KEY = "smart-router.disable-manager-brake";
const PA_SCHEDULE_RUN_METADATA_KEY = "personal-assistants.schedule-run";
const INSTANCE_DIR_RE = /^inst-\d{15}-pid-(\d+)-[0-9a-f]+$/;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export type ManagerBrakeState = "disabled" | "initializing" | "active" | "degraded";

export interface ManagerBrakeStatus {
  readonly state: ManagerBrakeState;
  readonly registeredAgents: number;
  readonly lastError: string | null;
}

export interface ManagerBrakeSessionCandidate extends BotSession {
  readonly background?: boolean | null;
  readonly internal?: boolean | null;
  readonly archivedAt?: string | null;
  readonly status?: string | null;
  readonly persistence?: { readonly sessionId?: string | null } | null;
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const norm = value.trim().toLowerCase();
    return norm === "true" || norm === "1" || norm === "yes" || norm === "on";
  }
  return false;
}

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function hasManagerBrakeOptOut(session: BotSession): boolean {
  const meta = session.metadata;
  if (
    meta &&
    (isTruthyFlag(meta[MANAGER_BRAKE_OPT_OUT_METADATA_KEY]) ||
      isTruthyFlag(meta[MANAGER_BRAKE_OPT_OUT_LABEL_KEY]))
  ) {
    return true;
  }
  const labels = session.labels;
  return Boolean(
    labels &&
      (isTruthyFlag(labels[MANAGER_BRAKE_OPT_OUT_LABEL_KEY]) ||
        isTruthyFlag(labels[MANAGER_BRAKE_OPT_OUT_METADATA_KEY])),
  );
}

export function isResidentManagerSession(session: ManagerBrakeSessionCandidate): boolean {
  if (session.background === true || session.internal === true) return false;
  if (!isLiveBotChat(session)) return false;
  if (hasManagerBrakeOptOut(session)) return false;
  if (
    hasNonEmptyString(session.labels?.[SCHEDULE_ID_LABEL_KEY]) ||
    hasNonEmptyString(session.labels?.[SCHEDULE_RUN_LABEL_KEY]) ||
    session.metadata?.[PA_SCHEDULE_RUN_METADATA_KEY] !== undefined
  ) {
    return false;
  }
  return residentBot(session) !== null;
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

// Executed outside the plugin process by Antigravity `PreToolUse`. Keep 100% self-contained
// with zero outer-scope references so bundling and managed upgrades stay path-independent.
function enforceManagerBrake(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  crypto: typeof import("node:crypto"),
): void {
  const instDir = process.env.SMART_ROUTER_BRAKE_INST;
  const brakeRoot = process.env.SMART_ROUTER_BRAKE_ROOT;
  const agentId = process.env.PASEO_AGENT_ID;
  const home = process.env.HOME || "";
  if (!instDir || !brakeRoot || !agentId) return;
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(agentId) || agentId === "." || agentId === ".." || agentId.includes("..")) {
    return;
  }

  const handoffExample =
    'create_workspace(...) -> create_agent({ workspaceId: "<new-workspace-id>", title: "<=60 chars>", provider: "smart-router/<route>", initialPrompt: "...", detached: true, labels: { "smart-router.no-credits-burn": "true" } })';
  let policy: { allowedWriteRoots: string[]; maxShellCallsPerTurn: number } | undefined;

  const deny = (kind: "write" | "command" | "budget" | "invalid", detail: string) => {
    let reason: string;
    if (kind === "write") {
      const roots = policy?.allowedWriteRoots ?? [];
      const rootHint =
        roots.length > 0
          ? ` Allowed write roots: ${roots.slice(0, 6).join(", ")}${roots.length > 6 ? ` (+${roots.length - 6} more)` : ""}.`
          : "";
      reason =
        `[SR:MANAGER_BRAKE_WRITE] Manager inline brake (write boundary): resident Manager sessions may only write inside allowed vault, artifact, or non-Git bot workspace paths, not "${detail}".${rootHint} ` +
        `What passes: write inside those roots, or hand off code/config/system edits via Paseo MCP (${handoffExample}).`;
    } else if (kind === "command") {
      reason =
        `[SR:MANAGER_BRAKE_SHELL] Manager inline brake (out-of-bounds command): blocked "${detail}" in this resident Manager session. ` +
        `What passes: read-only local checks within the turn shell budget, or hand off system/config/repo/cross-host work via Paseo MCP (${handoffExample}).`;
    } else if (kind === "budget") {
      reason =
        `[SR:MANAGER_BRAKE_BUDGET] Manager inline brake (turn shell budget): 0/${detail} run_command calls remaining in this turn (lightweight limit ${detail} reached) — do not retry run_command. ` +
        `What passes right now: read_file, allowed-root edit_file/write_file, and Paseo MCP tools; hand off multi-step work via Paseo MCP (${handoffExample}).`;
    } else {
      reason =
        `[SR:MANAGER_BRAKE_INVALID] Manager inline brake: could not verify tool input or policy (${detail}). ` +
        `Retry with complete tool arguments or hand off via Paseo MCP (${handoffExample}).`;
    }
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
  };
  let agentRecord: { cwd?: string | null; turnId?: string | null };
  try {
    const rawAgent = fs.readFileSync(path.join(instDir, "agents", `${agentId}.json`), "utf8");
    agentRecord = JSON.parse(rawAgent);
    if (!agentRecord || typeof agentRecord !== "object" || Array.isArray(agentRecord)) {
      deny("invalid", "malformed agent registration");
      return;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return;
    deny("invalid", "unreadable agent registration");
    return;
  }

  try {
    const rawPolicy = fs.readFileSync(path.join(instDir, "policy.json"), "utf8");
    const parsed = JSON.parse(rawPolicy);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.allowedWriteRoots) ||
      typeof parsed.maxShellCallsPerTurn !== "number"
    ) {
      deny("invalid", "malformed policy");
      return;
    }
    policy = {
      allowedWriteRoots: parsed.allowedWriteRoots.filter((r: unknown): r is string => typeof r === "string" && r.length > 0),
      maxShellCallsPerTurn: parsed.maxShellCallsPerTurn,
    };
  } catch {
    deny("invalid", "unreadable policy");
    return;
  }

  let input: {
    conversationId?: string;
    cwd?: string;
    artifactDirectoryPath?: string;
    transcriptPath?: string;
    lastUserInput?: string;
    stepIdx?: number;
    toolCall?: { id?: string; name?: string; args?: Record<string, unknown> | null };
  };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    deny("invalid", "malformed hook stdin");
    return;
  }
  const toolName = input?.toolCall?.name;
  if (typeof toolName !== "string" || !toolName) {
    deny("invalid", "missing tool name");
    return;
  }
  const args =
    input.toolCall?.args && typeof input.toolCall.args === "object" && !Array.isArray(input.toolCall.args)
      ? input.toolCall.args
      : {};
  const baseCwd =
    (typeof input.cwd === "string" && input.cwd.trim()) ||
    (typeof agentRecord.cwd === "string" && agentRecord.cwd.trim()) ||
    process.cwd();

  const expandTilde = (p: string): string => {
    if (!home) return p;
    if (p === "~") return home;
    if (p.startsWith("~/")) return path.join(home, p.slice(2));
    return p;
  };

  // Resolve each symlink component before processing ".." or uncreated leaf components.
  const resolveCanonical = (rawPath: string, cwdDir: string): string | null => {
    try {
      const expanded = expandTilde(rawPath);
      const full = path.isAbsolute(expanded) ? expanded : cwdDir + path.sep + expanded;
      const parts = full.split(path.sep).reverse();
      let dir = path.parse(path.resolve(full)).root;
      let hops = 0;
      while (parts.length > 0) {
        const part = parts.pop()!;
        if (!part || part === ".") continue;
        const next = path.resolve(dir, part);
        const st = fs.lstatSync(next, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) {
          if (++hops > 40) return null;
          const link = fs.readlinkSync(next);
          if (path.isAbsolute(link)) dir = path.parse(link).root;
          parts.push(...link.split(path.sep).reverse());
        } else {
          dir = next;
        }
      }
      return dir;
    } catch {
      return null;
    }
  };

  const isInsideRoot = (candidate: string, root: string): boolean => {
    const rel = path.relative(root, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  const hasGitAncestor = (dirPath: string): boolean => {
    let cur = dirPath;
    for (;;) {
      if (fs.existsSync(path.join(cur, ".git"))) return true;
      const parent = path.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  };

  const canonicalAllowedRoots: string[] = [];
  for (const root of policy.allowedWriteRoots) {
    const resolved = resolveCanonical(root, home || baseCwd);
    if (resolved) canonicalAllowedRoots.push(resolved);
  }
  const canonicalArtifactRoot =
    typeof input.artifactDirectoryPath === "string" && path.isAbsolute(input.artifactDirectoryPath)
      ? resolveCanonical(input.artifactDirectoryPath, home || baseCwd)
      : null;
  const canonicalBotWsRoot =
    typeof agentRecord.cwd === "string" && path.isAbsolute(agentRecord.cwd)
      ? resolveCanonical(agentRecord.cwd, home || baseCwd)
      : null;
  const botWsIsNonGit = canonicalBotWsRoot ? !hasGitAncestor(canonicalBotWsRoot) : false;
  const FORBIDDEN_WS_SEGMENTS = new Set([".claude", ".gemini", ".codex", ".paseo", ".git"]);

  const isWithinAllowedWriteRoots = (targetPath: string, cwdDir: string): boolean => {
    const canon = resolveCanonical(targetPath, cwdDir);
    if (!canon) return false;
    for (const root of canonicalAllowedRoots) {
      if (isInsideRoot(canon, root)) return true;
    }
    if (canonicalArtifactRoot && isInsideRoot(canon, canonicalArtifactRoot)) return true;
    if (canonicalBotWsRoot && botWsIsNonGit && isInsideRoot(canon, canonicalBotWsRoot)) {
      const rel = path.relative(canonicalBotWsRoot, canon);
      const segs = rel ? rel.split(path.sep) : [];
      if (segs.some((s) => FORBIDDEN_WS_SEGMENTS.has(s.toLowerCase()))) return false;
      // Reject writes inside nested git repositories located under the bot workspace.
      let walk = canonicalBotWsRoot;
      for (let i = 0; i < segs.length; i += 1) {
        walk = path.join(walk, segs[i]!);
        if (fs.existsSync(path.join(walk, ".git"))) return false;
      }
      return true;
    }
    return false;
  };

  const WRITE_TOOLS = new Set([
    "edit_file",
    "write_file",
    "replace_file_content",
    "multi_replace_file_content",
    "write_to_file",
  ]);

  if (WRITE_TOOLS.has(toolName)) {
    const target = args.Path ?? args.TargetFile ?? args.FilePath ?? args.file_path ?? args.path;
    if (typeof target !== "string" || !target.trim()) {
      deny("invalid", "missing file path");
      return;
    }
    if (!isWithinAllowedWriteRoots(target, baseCwd)) {
      deny("write", target);
    }
    return;
  }

  if (toolName !== "run_command") return;
  const rawCommand = args.CommandLine;
  if (typeof rawCommand !== "string") {
    deny("invalid", "missing CommandLine");
    return;
  }

  type Token = { text: string; singleQuoted: boolean; raw: string };
  type Redirect = { op: string; target: string; singleQuoted: boolean };
  type Segment = { tokens: Token[]; redirects: Redirect[]; hasCmdSubst: boolean };

  const stripHeredocs = (cmd: string): { text: string; hasHeredoc: boolean } => {
    const lines = cmd.split(/\r?\n/);
    let hasHeredoc = false;
    let openQuote: "" | "'" | '"' = "";
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const docs: Array<{ stripTabs: boolean; delim: string }> = [];
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j]!;
        if (openQuote === "'") {
          if (ch === "'") openQuote = "";
          continue;
        }
        if (openQuote === '"') {
          if (ch === "\\" && j + 1 < line.length) {
            j += 1;
          } else if (ch === '"') {
            openQuote = "";
          }
          continue;
        }
        if (ch === "\\" && j + 1 < line.length) {
          j += 1;
          continue;
        }
        if (ch === "#" && (j === 0 || /[\s;&|()]/.test(line[j - 1]!))) break;
        if (ch === "'" || ch === '"') {
          openQuote = ch;
          continue;
        }
        if (ch === "<" && line[j + 1] === "<" && line[j + 2] !== "<") {
          const rest = line.slice(j + 2);
          const m = /^(-?)[ \t]*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\2|([A-Za-z_][A-Za-z0-9_]*))(?=[\s;&|()#]|$)/.exec(rest);
          if (m) {
            docs.push({ stripTabs: m[1] === "-", delim: m[3] ?? m[4]! });
            hasHeredoc = true;
            j += 1 + m[0].length;
          }
        }
      }
      if (docs.length === 0) continue;
      let cursor = i + 1;
      for (const doc of docs) {
        while (cursor < lines.length) {
          const check = doc.stripTabs ? lines[cursor]!.replace(/^\t+/, "") : lines[cursor]!;
          lines[cursor] = "";
          cursor += 1;
          if (check === doc.delim) break;
        }
      }
      i = cursor - 1;
    }
    return { text: lines.join("\n"), hasHeredoc };
  };

  const tokenizeSegments = (src: string): Segment[] | null => {
    const segments: Segment[] = [];
    let tokens: Token[] = [];
    let redirects: Redirect[] = [];
    let hasCmdSubst = false;
    let cur = "";
    let raw = "";
    let started = false;
    let quote: "" | "'" | '"' = "";
    let allSingle = true;
    let pendingRedirOp: string | null = null;

    const pushToken = () => {
      if (!started) return;
      if (pendingRedirOp !== null) {
        redirects.push({ op: pendingRedirOp, target: cur, singleQuoted: allSingle });
        pendingRedirOp = null;
      } else {
        tokens.push({ text: cur, singleQuoted: allSingle, raw });
      }
      cur = "";
      raw = "";
      started = false;
      allSingle = true;
    };

    const pushSegment = () => {
      pushToken();
      if (pendingRedirOp !== null) return false;
      if (tokens.length > 0 || redirects.length > 0) {
        segments.push({ tokens, redirects, hasCmdSubst });
        tokens = [];
        redirects = [];
        hasCmdSubst = false;
      }
      return true;
    };

    for (let i = 0; i < src.length; i += 1) {
      const c = src[i]!;
      if (quote === "'") {
        raw += c;
        if (c === "'") quote = "";
        else cur += c;
        continue;
      }
      if (quote === '"') {
        raw += c;
        if (c === "\\" && i + 1 < src.length) {
          const next = src[++i]!;
          raw += next;
          if (next === "\n") continue;
          if ('"\\$`'.includes(next)) cur += next;
          else cur += "\\" + next;
        } else if (c === '"') {
          quote = "";
        } else {
          if ((c === "$" && src[i + 1] === "(") || c === "`") hasCmdSubst = true;
          cur += c;
        }
        continue;
      }
      if (c === "#" && !started) {
        while (i < src.length && src[i] !== "\n") i += 1;
        if (!pushSegment()) return null;
        continue;
      }
      if (c === "\\" && i + 1 < src.length) {
        const next = src[++i]!;
        if (next === "\n") continue;
        cur += next;
        raw += "\\" + next;
        started = true;
        allSingle = false;
        continue;
      }
      if (c === "'") {
        quote = "'";
        raw += c;
        started = true;
        continue;
      }
      if (c === '"') {
        quote = '"';
        raw += c;
        started = true;
        allSingle = false;
        continue;
      }
      if (c === " " || c === "\t") {
        pushToken();
        continue;
      }
      if (c === "\n" || c === ";" || c === "|" || c === "&") {
        if (c === "&" && (src[i + 1] === ">" || src[i + 1] === "<")) {
          pushToken();
          let op = "&" + src[++i]!;
          if (src[i + 1] === ">") op += src[++i]!;
          pendingRedirOp = op;
          continue;
        }
        if ((c === "|" && src[i + 1] === "|") || (c === "&" && src[i + 1] === "&")) i += 1;
        if (!pushSegment()) return null;
        continue;
      }
      if (c === "(" || c === ")") {
        // Keep $(...) substitution intact inside a token while splitting bare subshell parens.
        if (c === "(" && cur.endsWith("$")) {
          hasCmdSubst = true;
          cur += c;
          raw += c;
          let depth = 1;
          let subQ: "" | "'" | '"' = "";
          while (i + 1 < src.length && depth > 0) {
            const ch = src[++i]!;
            cur += ch;
            raw += ch;
            if (subQ === "'") {
              if (ch === "'") subQ = "";
            } else if (subQ === '"') {
              if (ch === "\\" && i + 1 < src.length) {
                const esc = src[++i]!;
                cur += esc;
                raw += esc;
              } else if (ch === '"') subQ = "";
            } else {
              if (ch === "'" || ch === '"') subQ = ch;
              else if (ch === "(") depth += 1;
              else if (ch === ")") depth -= 1;
            }
          }
          continue;
        }
        if (!pushSegment()) return null;
        continue;
      }
      if (c === ">" || c === "<") {
        const fdPrefix = started && !raw.includes("'") && !raw.includes('"') && /^\d+$/.test(cur) ? cur : "";
        if (fdPrefix) {
          cur = "";
          raw = "";
          started = false;
          allSingle = true;
        } else {
          pushToken();
        }
        let op = fdPrefix + c;
        if (c === ">" && (src[i + 1] === ">" || src[i + 1] === "|" || src[i + 1] === "&")) {
          op += src[++i]!;
        } else if (c === "<" && (src[i + 1] === "<" || src[i + 1] === ">" || src[i + 1] === "&")) {
          op += src[++i]!;
          if (op.endsWith("<<") && (src[i + 1] === "-" || src[i + 1] === "<")) op += src[++i]!;
        }
        if (op.endsWith(">&") || op.endsWith("<&")) {
          // Consume fd duplication target (e.g. 2>&1) as redirect target token
          let fdTarget = "&";
          while (i + 1 < src.length && /[0-9-]/.test(src[i + 1]!)) fdTarget += src[++i]!;
          redirects.push({ op: op.slice(0, -1), target: fdTarget, singleQuoted: false });
          continue;
        }
        pendingRedirOp = op;
        continue;
      }
      if (c === "`") hasCmdSubst = true;
      cur += c;
      raw += c;
      started = true;
      allSingle = false;
    }

    if (quote !== "") return null;
    if (!pushSegment()) return null;
    return segments;
  };

  const expandVars = (value: string, singleQuoted: boolean, envVars: Map<string, string>): string | null => {
    if (singleQuoted) return value;
    if (value.includes("$(") || value.includes("`")) return null;
    let failed = false;
    const replaced = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, a, b) => {
      const name = a || b;
      const v = envVars.get(name);
      if (v === undefined) {
        failed = true;
        return "";
      }
      return v;
    });
    return failed ? null : replaced;
  };

  const isOutputRedirect = (op: string): boolean => {
    if (op.includes("<<")) return false;
    if (op.includes("<>")) return true;
    return op.includes(">");
  };

  const WRAPPERS = new Map<string, [string[], string[]]>([
    ["env", [["-u", "--unset", "-C", "--chdir"], ["-i", "--ignore-environment", "-"]]],
    ["timeout", [["-s", "--signal", "-k", "--kill-after"], ["--foreground", "--preserve-status", "-v", "--verbose"]]],
    ["nohup", [[], []]],
    ["command", [[], ["-p"]]],
    ["nice", [["-n", "--adjustment"], []]],
    ["time", [["-f", "--format", "-o", "--output"], ["-p", "-v"]]],
  ]);

  const SSH_VALUE_FLAGS = new Set([
    "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w",
  ]);
  const GIT_VALUE_FLAGS = new Set([
    "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env",
  ]);
  const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
  const PASEO_VALUE_FLAGS = new Set(["--host", "-H", "--home", "--server"]);
  const PKG_VALUE_FLAGS = new Set(["-C", "--cwd", "--prefix", "--dir"]);
  const REMOTE_DENIED_EXES = new Set([
    "python", "python3", "node", "bun", "ruby", "perl", "dash", "ksh", "fish",
    "eval", "exec", "source", ".", "mkdir", "cp", "mv", "rm", "touch", "tee", "chmod", "chown",
    "ln", "dd", "truncate", "install", "mktemp", "sudo",
    "systemctl", "crontab", "brew", "npm", "pnpm", "yarn", "pip", "pip3", "uv",
  ]);

  const inspectCommand = (cmd: string, startCwd: string, remoteMode: boolean, depth: number): string | null => {
    if (depth > 4) return "nested shell invocation";
    const { text, hasHeredoc } = stripHeredocs(cmd);
    if (remoteMode && hasHeredoc) return "remote heredoc script";
    const segments = tokenizeSegments(text);
    if (!segments) return remoteMode ? "unparseable remote shell command" : null;

    const envVars = new Map<string, string>();
    if (home) envVars.set("HOME", home);
    let curCwd = startCwd;

    for (const seg of segments) {
      if (remoteMode && seg.hasCmdSubst) return "remote command substitution";

      for (const redir of seg.redirects) {
        if (!isOutputRedirect(redir.op)) continue;
        if (redir.target === "/dev/null" || /^&(?:\d+|-)$/.test(redir.target)) continue;
        if (remoteMode) return `remote redirect (${redir.op} ${redir.target})`;
        const expanded = expandVars(redir.target, redir.singleQuoted, envVars);
        if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) {
          return `redirect ${redir.op} ${expanded ?? redir.target}`;
        }
      }

      if (seg.tokens.length === 0) continue;

      // Track standalone VAR=value assignments (and `export VAR=value`)
      let idx = 0;
      const firstWord = seg.tokens[0]!.text;
      if (firstWord === "export") {
        for (let k = 1; k < seg.tokens.length; k += 1) {
          const tok = seg.tokens[k]!;
          const eq = tok.text.indexOf("=");
          if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.text.slice(0, eq))) {
            const val = expandVars(tok.text.slice(eq + 1), tok.singleQuoted, envVars);
            if (val !== null) envVars.set(tok.text.slice(0, eq), val);
          }
        }
        continue;
      }
      while (idx < seg.tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg.tokens[idx]!.text)) {
        const tok = seg.tokens[idx]!;
        const eq = tok.text.indexOf("=");
        const val = expandVars(tok.text.slice(eq + 1), tok.singleQuoted, envVars);
        if (val !== null && idx === seg.tokens.length - 1) {
          envVars.set(tok.text.slice(0, eq), val);
        }
        idx += 1;
      }
      if (idx >= seg.tokens.length) continue;

      // Skip shell control keywords when prefixing a command (`then`, `do`, `else`, `!`)
      while (idx < seg.tokens.length && ["!", "then", "do", "else", "elif"].includes(seg.tokens[idx]!.text)) {
        idx += 1;
      }
      if (idx >= seg.tokens.length) continue;

      // Unwrap benign wrappers (env, timeout, nice, nohup, command, time)
      let exeToken = seg.tokens[idx]!;
      idx += 1;
      while (WRAPPERS.has(path.basename(exeToken.text))) {
        const wrapper = path.basename(exeToken.text);
        const [valued, switches] = WRAPPERS.get(wrapper)!;
        while (idx < seg.tokens.length && seg.tokens[idx]!.text.startsWith("-")) {
          const fl = seg.tokens[idx]!.text;
          idx += 1;
          if (fl === "--") break;
          if (switches.includes(fl)) continue;
          if (valued.includes(fl)) idx += 1;
        }
        if (wrapper === "timeout" && idx < seg.tokens.length && /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(seg.tokens[idx]!.text)) {
          idx += 1;
        }
        while (idx < seg.tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg.tokens[idx]!.text)) {
          idx += 1;
        }
        if (idx >= seg.tokens.length) {
          exeToken = { text: "", singleQuoted: false, raw: "" };
          break;
        }
        exeToken = seg.tokens[idx]!;
        idx += 1;
      }
      if (!exeToken.text) continue;

      const exe = path.basename(exeToken.text);
      const cmdTokens = seg.tokens.slice(idx);
      const words = cmdTokens.map((t) => t.text);

      if (exe === "cd") {
        const destTok = cmdTokens.find((t) => !t.text.startsWith("-"));
        if (destTok) {
          const expanded = expandVars(destTok.text, destTok.singleQuoted, envVars);
          if (expanded) curCwd = path.resolve(curCwd, expandTilde(expanded));
        }
        continue;
      }

      if (exe === "sudo") return "sudo";

      // Shell re-invocation (unwrap `-c`/`-lc` in both local and remote modes; allow local scripts inside allowed write roots).
      if (exe === "eval" || exe === "exec") return exe;
      if (/^(?:ba|da|z|k|fi|a|tc|c)?sh$/.test(exe)) {
        const cIdx = words.findIndex((w) => w === "-c" || /^-[a-zA-Z]*c$/.test(w));
        if (cIdx >= 0 && typeof words[cIdx + 1] === "string") {
          const innerDeny = inspectCommand(words[cIdx + 1]!, curCwd, remoteMode, depth + 1);
          if (innerDeny) return innerDeny;
          continue;
        }
        if (!remoteMode && !hasHeredoc) {
          let scriptTok: Token | undefined;
          let readsStdin = false;
          for (let k = 0; k < cmdTokens.length; k += 1) {
            const tok = cmdTokens[k]!;
            if (tok.text === "-s" || tok.text === "-") {
              readsStdin = true;
              break;
            }
            if (tok.text === "--") {
              scriptTok = cmdTokens[k + 1];
              break;
            }
            if (tok.text.startsWith("-")) {
              if (tok.text === "-o" || tok.text === "+o") k += 1;
              continue;
            }
            scriptTok = tok;
            break;
          }
          if (!readsStdin && scriptTok) {
            const expanded = expandVars(scriptTok.text, scriptTok.singleQuoted, envVars);
            if (expanded && isWithinAllowedWriteRoots(expanded, curCwd)) {
              continue;
            }
          }
        }
        return `${remoteMode ? "remote " : ""}${exe} script execution`;
      }

      if (remoteMode) {
        if (REMOTE_DENIED_EXES.has(exe) || /^python\d/.test(exe)) {
          return `remote ${exe}`;
        }
        if (exe === "sed" && words.some((w) => w === "--in-place" || /^-[a-zA-Z]*i/.test(w))) {
          return "remote sed -i";
        }
      }

      // Git & GitHub delivery mutations
      if (exe === "git") {
        let p = 0;
        while (p < words.length && words[p]!.startsWith("-")) {
          p += GIT_VALUE_FLAGS.has(words[p]!) ? 2 : 1;
        }
        const action = words[p];
        const rest = words.slice(p + 1);
        const sub = rest.find((w) => !w.startsWith("-"));
        if (
          action &&
          [
            "add", "commit", "push", "pull", "merge", "rebase", "cherry-pick", "reset", "restore",
            "clean", "checkout", "switch", "apply", "am", "revert", "stash", "rm", "mv", "init", "clone",
          ].includes(action)
        ) {
          return `git ${action}`;
        }
        if (action === "config") {
          const readOnlyFlags = new Set(["-l", "--list", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--show-origin", "--show-scope", "--name-only"]);
          const mutatingFlags = new Set(["--unset", "--unset-all", "--replace-all", "--add", "--remove-section", "--rename-section", "--edit", "-e"]);
          const nonFlags: string[] = [];
          let hasReadFlag = false;
          let hasMutateFlag = false;
          for (let k = 0; k < rest.length; k += 1) {
            const w = rest[k]!;
            if (w === "--") {
              nonFlags.push(...rest.slice(k + 1));
              break;
            }
            if (w === "-f" || w === "--file" || w === "--blob" || w === "--type" || w === "--default") {
              k += 1;
              continue;
            }
            if (mutatingFlags.has(w)) hasMutateFlag = true;
            else if (readOnlyFlags.has(w)) hasReadFlag = true;
            else if (!w.startsWith("-")) nonFlags.push(w);
          }
          if (hasMutateFlag || (!hasReadFlag && nonFlags.length !== 1) || (nonFlags.length > 1 && !rest.includes("--get-regexp"))) {
            return "git config mutation";
          }
        }
        if (action === "worktree" && sub && ["add", "remove", "prune", "move"].includes(sub)) {
          return `git worktree ${sub}`;
        }
        if (action === "branch" && rest.some((w) => /^-[dDmMcC]$/.test(w) || ["--delete", "--move", "--copy"].includes(w))) {
          return "git branch mutation";
        }
        if (action === "tag" && rest.some((w) => /^-[adfs]$/.test(w) || ["--delete", "--annotate", "--sign", "--force"].includes(w))) {
          return "git tag mutation";
        }
        continue;
      }

      if (exe === "gh") {
        let p = 0;
        while (p < words.length && words[p]!.startsWith("-")) {
          p += GH_VALUE_FLAGS.has(words[p]!) ? 2 : 1;
        }
        const action = words[p];
        let q = p + 1;
        while (q < words.length && words[q]!.startsWith("-")) {
          q += GH_VALUE_FLAGS.has(words[q]!) ? 2 : 1;
        }
        const sub = words[q];
        const tail = words.slice(q + 1);
        if (action === "pr") {
          if (sub && ["create", "edit", "merge", "review", "ready", "reopen"].includes(sub)) {
            return `gh pr ${sub}`;
          }
          if (sub === "checks" && tail.some((w) => w === "-w" || w === "--watch" || w === "--watch=true")) {
            return "gh pr checks --watch";
          }
        } else if (action === "run" && sub === "watch") {
          return "gh run watch";
        } else if (action === "release" && sub && ["create", "edit", "delete"].includes(sub)) {
          return `gh release ${sub}`;
        } else if (action === "api") {
          for (let k = p + 1; k < words.length; k += 1) {
            const w = words[k]!;
            if (w === "-X" || w === "--method") {
              const method = (words[k + 1] ?? "").toUpperCase();
              if (method && method !== "GET" && method !== "HEAD") return `gh api -X ${method}`;
            } else if (w.startsWith("--method=")) {
              const method = w.slice("--method=".length).toUpperCase();
              if (method && method !== "GET" && method !== "HEAD") return `gh api ${w}`;
            } else if (w === "-f" || w === "-F" || w === "--field" || w === "--raw-field" || w === "--input" ||
              w.startsWith("--field=") || w.startsWith("--raw-field=") || w.startsWith("--input=")) {
              return `gh api ${w}`;
            }
          }
        }
        continue;
      }

      // Cross-host transfers & remote SSH
      if (exe === "scp") return "scp";
      if (exe === "rsync") {
        const positionals: Token[] = [];
        for (let k = 0; k < cmdTokens.length; k += 1) {
          const w = cmdTokens[k]!.text;
          if (w === "--") {
            positionals.push(...cmdTokens.slice(k + 1));
            break;
          }
          if (w.startsWith("-")) {
            if (["-e", "--rsh", "--exclude", "--include", "--filter", "--chmod", "--chown", "--log-file", "--port", "--bwlimit", "--timeout", "--temp-dir"].includes(w)) {
              k += 1;
            }
            continue;
          }
          positionals.push(cmdTokens[k]!);
        }
        if (positionals.some((t) => /^[^/]+:/.test(t.text) || t.text.startsWith("rsync://"))) {
          return "remote rsync";
        }
        const dest = positionals[positionals.length - 1];
        if (!dest) return "rsync";
        const expanded = expandVars(dest.text, dest.singleQuoted, envVars);
        if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) {
          return `rsync to ${expanded ?? dest.text}`;
        }
        continue;
      }
      if (exe === "ssh") {
        let p = 0;
        while (p < words.length && words[p]!.startsWith("-")) {
          const fl = words[p]!;
          if (fl === "--") {
            p += 1;
            break;
          }
          p += SSH_VALUE_FLAGS.has(fl) ? 2 : 1;
        }
        const host = words[p];
        const remoteParts = words.slice(p + 1);
        if (!host || remoteParts.length === 0) return "interactive ssh";
        const remoteDeny = inspectCommand(remoteParts.join(" "), curCwd, true, depth + 1);
        if (remoteDeny) return remoteDeny;
        continue;
      }

      // System, service, network, proxy, and package mutations
      if (exe === "defaults" && words[0] && ["write", "delete", "import", "rename"].includes(words[0])) {
        return `defaults ${words[0]}`;
      }
      if (exe === "launchctl" && words[0] && ["load", "unload", "bootstrap", "bootout", "kickstart", "enable", "disable", "remove", "submit", "kill", "setenv", "unsetenv"].includes(words[0])) {
        return `launchctl ${words[0]}`;
      }
      if (exe === "networksetup" && words.some((w) => /^-(?:set|create|delete|remove|add|order|rename)/i.test(w))) {
        return "networksetup mutation";
      }
      if (exe === "scutil" && words.includes("--set")) return "scutil --set";
      if (exe === "pfctl" && words.some((w) => /^-[edfFa]/.test(w))) return "pfctl mutation";
      if (exe === "sysctl" && (words.includes("-w") || words.some((w) => !w.startsWith("-") && w.includes("=")))) {
        return "sysctl write";
      }
      if (exe === "systemctl" && words[0] && ["start", "stop", "restart", "reload", "enable", "disable", "mask", "unmask", "daemon-reload"].includes(words[0])) {
        return `systemctl ${words[0]}`;
      }
      if (exe === "crontab" && !words.includes("-l")) return "crontab mutation";
      if (exe === "tailscale" || exe === "Tailscale") {
        const sub = words.find((w) => !w.startsWith("-"));
        if (sub && ["set", "up", "down", "login", "logout", "switch", "cert"].includes(sub)) {
          return `tailscale ${sub}`;
        }
      }
      if (exe === "surge-cli") {
        const sub = words.find((w) => !w.startsWith("-"));
        if (sub && ["reload", "set", "enable", "disable", "select", "switch", "module", "profile", "rule", "policy", "kill", "flush"].includes(sub)) {
          return `surge-cli ${sub}`;
        }
      }
      if (exe === "paseo") {
        let p = 0;
        while (p < words.length && words[p]!.startsWith("-")) {
          p += PASEO_VALUE_FLAGS.has(words[p]!) ? 2 : 1;
        }
        const action = words[p];
        const sub = words[p + 1];
        if (action === "plugin") {
          if (sub && ["install", "remove", "uninstall", "reload", "enable", "disable"].includes(sub)) {
            return `paseo plugin ${sub}`;
          }
          if (sub === "update" && !words.slice(p + 2).includes("--check")) return "paseo plugin update";
        } else if (action === "daemon" && sub && ["restart", "stop", "start", "install", "uninstall"].includes(sub)) {
          return `paseo daemon ${sub}`;
        }
      }
      if (exe === "brew" && words[0] && ["install", "reinstall", "upgrade", "uninstall", "remove", "rm", "tap", "untap", "pin", "unpin", "services"].includes(words[0])) {
        return `brew ${words[0]}`;
      }
      if (["npm", "pnpm", "yarn", "bun"].includes(exe)) {
        let p = 0;
        while (p < words.length && words[p]!.startsWith("-")) {
          p += PKG_VALUE_FLAGS.has(words[p]!) ? 2 : 1;
        }
        const sub = words[p];
        if (sub && ["install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "upgrade", "publish", "link", "unlink"].includes(sub)) {
          return `${exe} ${sub}`;
        }
      }
      if ((exe === "pip" || exe === "pip3") && words[0] && ["install", "uninstall"].includes(words[0])) {
        return `${exe} ${words[0]}`;
      }
      if (exe === "uv") {
        const sub = words[0];
        if (sub && ["add", "remove", "sync"].includes(sub)) return `uv ${sub}`;
        if ((sub === "pip" || sub === "tool") && words[1] && ["install", "uninstall", "upgrade"].includes(words[1])) {
          return `uv ${sub} ${words[1]}`;
        }
      }
      if (exe === "curl") {
        for (let k = 0; k < cmdTokens.length; k += 1) {
          const w = cmdTokens[k]!.text;
          if (/^--(?:data(?:-\w+)?|form(?:-string)?|json|upload-file|config)(?:=|$)/.test(w) || /^-[^-]*[dFTK]/.test(w)) {
            return `curl ${w}`;
          }
          if (w === "-X" || w === "--request") {
            const m = (words[k + 1] ?? "").toUpperCase();
            if (m && !["GET", "HEAD", "OPTIONS"].includes(m)) return `curl -X ${m}`;
          } else if (w.startsWith("--request=")) {
            const m = w.slice("--request=".length).toUpperCase();
            if (m && !["GET", "HEAD", "OPTIONS"].includes(m)) return `curl ${w}`;
          } else if (w === "-o" || w === "--output") {
            const outTok = cmdTokens[k + 1];
            if (outTok && outTok.text !== "-" && outTok.text !== "/dev/null") {
              const expanded = expandVars(outTok.text, outTok.singleQuoted, envVars);
              if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `curl -o ${expanded ?? outTok.text}`;
            }
          } else if (w === "-O" || w === "--remote-name") {
            if (!isWithinAllowedWriteRoots(curCwd, curCwd)) return "curl -O outside allowed roots";
          }
        }
      }

      // Local file-mutating shell commands
      if (!remoteMode) {
        if (exe === "sed" && words.some((w) => w === "--in-place" || /^-[a-zA-Z]*i/.test(w))) {
          let hasExplicitScript = false;
          const nonFlags: Token[] = [];
          for (let k = 0; k < cmdTokens.length; k += 1) {
            const w = cmdTokens[k]!.text;
            if (w === "-e" || w === "-f") {
              hasExplicitScript = true;
              k += 1;
            } else if (w === "-i") {
              // BSD/macOS sed -i takes a separate suffix argument (often "")
              k += 1;
            } else if (w.startsWith("-")) {
              continue;
            } else {
              nonFlags.push(cmdTokens[k]!);
            }
          }
          const targets = hasExplicitScript ? nonFlags : nonFlags.slice(1);
          if (targets.length === 0) return "sed -i";
          for (const t of targets) {
            const expanded = expandVars(t.text, t.singleQuoted, envVars);
            if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) {
              return `sed -i ${expanded ?? t.text}`;
            }
          }
        }
        if ((exe === "perl" || exe === "ruby") && words.some((w) => w === "-i" || /^-i.+/.test(w))) {
          return `${exe} -i`;
        }
        if (exe === "tee") {
          for (const t of cmdTokens.filter((tok) => !tok.text.startsWith("-"))) {
            if (t.text === "/dev/null") continue;
            const expanded = expandVars(t.text, t.singleQuoted, envVars);
            if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `tee ${expanded ?? t.text}`;
          }
        }
        if (exe === "cp" || exe === "mv" || exe === "ln") {
          const targets = cmdTokens.filter((tok) => !tok.text.startsWith("-"));
          const dest = targets[targets.length - 1];
          if (dest) {
            const expanded = expandVars(dest.text, dest.singleQuoted, envVars);
            if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `${exe} to ${expanded ?? dest.text}`;
          }
          if (exe === "mv") {
            for (const srcTok of targets.slice(0, -1)) {
              const expanded = expandVars(srcTok.text, srcTok.singleQuoted, envVars);
              if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `mv from ${expanded ?? srcTok.text}`;
            }
          }
        }
        if (["rm", "touch", "mkdir", "chmod", "chown", "truncate"].includes(exe)) {
          const targets: Token[] = [];
          for (let k = 0; k < cmdTokens.length; k += 1) {
            const w = cmdTokens[k]!.text;
            if (w === "--") {
              targets.push(...cmdTokens.slice(k + 1));
              break;
            }
            if (w.startsWith("-")) {
              if (["-m", "-s", "-t", "-r", "--mode", "--size"].includes(w)) k += 1;
              continue;
            }
            targets.push(cmdTokens[k]!);
          }
          // chmod/chown have mode/owner as first positional
          const fileTargets = exe === "chmod" || exe === "chown" ? targets.slice(1) : targets;
          for (const t of fileTargets) {
            const expanded = expandVars(t.text, t.singleQuoted, envVars);
            if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `${exe} ${expanded ?? t.text}`;
          }
        }
        if (exe === "dd") {
          const ofArg = cmdTokens.find((t) => t.text.startsWith("of="));
          if (ofArg) {
            const rawOf = ofArg.text.slice(3);
            if (rawOf !== "/dev/null") {
              const expanded = expandVars(rawOf, ofArg.singleQuoted, envVars);
              if (!expanded || !isWithinAllowedWriteRoots(expanded, curCwd)) return `dd of=${expanded ?? rawOf}`;
            }
          }
        }
      }
    }
    return null;
  };

  const mutationDeny = inspectCommand(rawCommand, baseCwd, false, 0);
  if (mutationDeny) {
    deny("command", mutationDeny);
    return;
  }

  // Layer 2: per-turn lightweight shell call budget (0 disables budget while keeping Layer 1 active).
  const maxCalls = policy.maxShellCallsPerTurn;
  if (!Number.isFinite(maxCalls) || maxCalls <= 0) return;

  const findLatestUserStep = (transcriptFile: string | undefined, maxStepIdx: number | undefined): number | null => {
    if (!transcriptFile) return null;
    let fd: number | null = null;
    try {
      fd = fs.openSync(transcriptFile, "r");
      const size = fs.fstatSync(fd).size;
      if (size <= 0) return null;
      const CHUNK = 65_536;
      const buf = Buffer.alloc(CHUNK);
      let pos = size;
      let carry = "";
      // Stream backwards in fixed 64 KiB windows all the way to byte 0 so >2 MiB turns never switch keys mid-turn.
      while (pos > 0) {
        const readLen = Math.min(CHUNK, pos);
        pos -= readLen;
        const n = fs.readSync(fd, buf, 0, readLen, pos);
        const text = buf.subarray(0, n).toString("utf8") + carry;
        const lines = text.split("\n");
        carry = pos > 0 ? lines.shift()! : "";
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = lines[i]!;
          if (!line.includes('"USER_INPUT"')) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed?.type === "USER_INPUT" && typeof parsed.step_index === "number") {
              if (maxStepIdx === undefined || parsed.step_index <= maxStepIdx) {
                return parsed.step_index;
              }
            }
          } catch {
            // Skip malformed line
          }
        }
      }
      if (carry.includes('"USER_INPUT"')) {
        try {
          const parsed = JSON.parse(carry);
          if (parsed?.type === "USER_INPUT" && typeof parsed.step_index === "number") {
            if (maxStepIdx === undefined || parsed.step_index <= maxStepIdx) {
              return parsed.step_index;
            }
          }
        } catch {}
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  };

  const convId = typeof input.conversationId === "string" ? input.conversationId : "";
  const stepIdx = typeof input.stepIdx === "number" && Number.isFinite(input.stepIdx) ? input.stepIdx : undefined;
  const userStep = findLatestUserStep(
    typeof input.transcriptPath === "string" ? input.transcriptPath : undefined,
    stepIdx,
  );
  const rawTurnMaterial =
    userStep !== null
      ? `${convId}::user_step:${userStep}`
      : `${convId}::${typeof agentRecord.turnId === "string" ? agentRecord.turnId : ""}::${
          typeof input.lastUserInput === "string" ? input.lastUserInput : ""
        }`;
  const turnKey = crypto.createHash("sha256").update(rawTurnMaterial).digest("hex").slice(0, 24);
  const rawCallId = typeof input.toolCall?.id === "string" ? input.toolCall.id : "";
  const safeCallId = rawCallId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  const callFile =
    safeCallId && safeCallId !== "." && safeCallId !== ".." && !safeCallId.includes("..")
      ? `call-${safeCallId}`
      : `step-${stepIdx ?? "x"}-${crypto.randomBytes(4).toString("hex")}`;

  const agentTurnsDir = path.join(brakeRoot, "turns", agentId);
  const turnDir = path.join(agentTurnsDir, turnKey);
  const lockDir = path.join(turnDir, ".lock");

  const sleepMs = (ms: number) => {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const end = Date.now() + ms;
      while (Date.now() < end) {}
    }
  };

  try {
    fs.mkdirSync(turnDir, { recursive: true, mode: 0o700 });
    let locked = false;
    const deadline = Date.now() + 1_200;
    while (!locked) {
      try {
        fs.mkdirSync(lockDir, { mode: 0o700 });
        locked = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "EEXIST") break;
        const st = fs.statSync(lockDir, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > 2_000) {
          try {
            fs.rmdirSync(lockDir);
          } catch {}
          continue;
        }
        if (Date.now() >= deadline) break;
        sleepMs(5);
      }
    }
    if (!locked) {
      // Never write an unserialized slot if contention exceeds the lock deadline; allow only already-claimed dedup IDs.
      const existing = fs.readdirSync(turnDir).filter((f) => f !== ".lock");
      if (existing.includes(callFile)) return;
      deny("invalid", "could not acquire per-turn shell counter lock");
      return;
    }
    try {
      const existing = fs.readdirSync(turnDir).filter((f) => f !== ".lock");
      if (existing.includes(callFile)) return;
      if (existing.length >= maxCalls) {
        deny("budget", String(maxCalls));
        return;
      }
      try {
        fs.writeFileSync(path.join(turnDir, callFile), "", { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw err;
      }
    } finally {
      try {
        fs.rmdirSync(lockDir);
      } catch {}
    }

    // Keep at most 4 recent immutable turn directories per agent.
    try {
      const siblings = fs.readdirSync(agentTurnsDir);
      if (siblings.length > 6) {
        const ranked = siblings
          .map((name) => ({
            name,
            mtimeMs: fs.statSync(path.join(agentTurnsDir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
          }))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of ranked.slice(4)) {
          if (stale.name === turnKey) continue;
          try {
            fs.rmSync(path.join(agentTurnsDir, stale.name), { recursive: true, force: true });
          } catch {}
        }
      }
    } catch {}
  } catch {
    // Turn counter storage failure must not crash the hook or falsely break legitimate calls.
  }
}

const brakeNodeProgram = `(${enforceManagerBrake.toString()})(require("node:fs"),require("node:path"),require("node:crypto"))`;

export function managerBrakeToolHook(sentinelDirname = AGY_MANAGER_BRAKE_SENTINEL_DIRNAME) {
  const command =
    'case "${PASEO_AGENT_ID:-}" in (*/*|*..*|"") cat >/dev/null; exit 0;; esac; ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; ' +
    '[ -n "$h" ] || { cat >/dev/null; exit 0; }; ' +
    `d="$h/plugin-data/paseo-smart-router/${sentinelDirname}"; ` +
    'inst=""; ' +
    'for m in "$d"/inst-*/active.enabled; do [ -f "$m" ] || continue; cand="${m%/active.enabled}"; [ -f "$cand/agents/$PASEO_AGENT_ID.json" ] && inst="$cand"; done; ' +
    'if [ -n "$inst" ]; then ' +
    `exec env SMART_ROUTER_BRAKE_INST="$inst" SMART_ROUTER_BRAKE_ROOT="$d" node -e '${brakeNodeProgram.replaceAll("'", "'\\''")}'; ` +
    'fi; cat >/dev/null';
  return {
    matcher: "^(edit_file|write_file|replace_file_content|multi_replace_file_content|write_to_file|run_command)$",
    hooks: [{ type: "command", command, timeout: 5 }],
  };
}

interface TrackedResidentAgent {
  cwd: string | null;
  turnId: string | null;
}

export class ManagerBrakeManager {
  private readonly home: string;
  private readonly paseoHome: string;
  private readonly platform: NodeJS.Platform;
  private readonly logger: Pick<Console, "warn" | "log">;
  private readonly instanceId: string;
  private readonly trackedAgents = new Map<string, TrackedResidentAgent>();
  private readonly knownBotCwds = new Set<string>();
  private readonly archivedEpoch = new Map<string, number>();
  private opChain: Promise<void> = Promise.resolve();
  private mutationSeq = 0;
  private policyEpoch = 0;
  private desiredEnabled = false;
  private activePolicy: ManagerInlineBrakePolicyConfig | null = null;
  private state: ManagerBrakeState = "disabled";
  private lastError: string | null = null;
  private disposed = false;

  constructor(options?: {
    readonly paseoHome?: string;
    readonly homeOverride?: string;
    readonly platform?: NodeJS.Platform;
    readonly logger?: Pick<Console, "warn" | "log">;
  }) {
    this.home = resolve(options?.homeOverride ?? homedir());
    this.paseoHome = resolve(options?.paseoHome ?? resolvePaseoHome());
    this.platform = options?.platform ?? process.platform;
    this.logger = options?.logger ?? console;
    const ts = String(Date.now()).padStart(15, "0");
    this.instanceId = `inst-${ts}-pid-${process.pid}-${randomBytes(6).toString("hex")}`;
  }

  getRootDir(): string {
    return join(this.paseoHome, "plugin-data", "paseo-smart-router", AGY_MANAGER_BRAKE_SENTINEL_DIRNAME);
  }

  getInstanceDir(): string {
    return join(this.getRootDir(), this.instanceId);
  }

  getStatus(): ManagerBrakeStatus {
    return {
      state: this.disposed ? "disabled" : this.state,
      registeredAgents: this.trackedAgents.size,
      lastError: this.lastError,
    };
  }

  isEnabled(): boolean {
    return !this.disposed && this.platform !== "win32" && this.desiredEnabled;
  }

  private runSerialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(work);
    this.opChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async normalizeAllowedRoots(roots: readonly string[]): Promise<string[]> {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of roots) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const expanded = expandHomePath(trimmed, this.home);
      const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(this.home, expanded);
      const canonical = await realpath(abs).catch(() => abs);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        normalized.push(canonical);
      }
    }
    return normalized;
  }

  private async writeAgentFile(agentId: string, entry: TrackedResidentAgent): Promise<void> {
    if (!isSafeAgentId(agentId)) return;
    const target = join(this.getInstanceDir(), "agents", `${agentId}.json`);
    await writeFileAtomicExclusive(target, `${JSON.stringify(entry)}\n`, 0o600);
  }

  private async removeAgentFile(agentId: string): Promise<void> {
    if (!isSafeAgentId(agentId)) return;
    await rm(join(this.getInstanceDir(), "agents", `${agentId}.json`), { force: true }).catch(() => {});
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

  async syncPolicy(policy: ManagerInlineBrakePolicyConfig | undefined): Promise<void> {
    if (this.disposed) return;
    this.policyEpoch += 1;
    const epoch = this.policyEpoch;
    this.desiredEnabled = this.platform !== "win32" && policy?.enabled === true;
    await this.runSerialized(async () => {
      if (this.disposed || this.policyEpoch !== epoch) return;
      if (this.platform === "win32" || policy?.enabled !== true) {
        this.activePolicy = null;
        this.state = "disabled";
        this.lastError = null;
        await rm(this.getInstanceDir(), { recursive: true, force: true }).catch(() => {});
        if (this.platform !== "win32") {
          await this.pruneDeadInstances();
        }
        return;
      }

      this.activePolicy = {
        enabled: true,
        allowedWriteRoots: [...policy.allowedWriteRoots],
        maxShellCallsPerTurn: policy.maxShellCallsPerTurn,
      };
      if (this.state === "disabled") this.state = "initializing";

      try {
        const allowedWriteRoots = await this.normalizeAllowedRoots(policy.allowedWriteRoots);
        const instDir = this.getInstanceDir();
        await mkdir(join(instDir, "agents"), { recursive: true, mode: 0o700 });
        await writeFileAtomicExclusive(
          join(instDir, "policy.json"),
          `${JSON.stringify({ allowedWriteRoots, maxShellCallsPerTurn: policy.maxShellCallsPerTurn })}\n`,
          0o600,
        );
        for (const [id, entry] of this.trackedAgents) {
          await this.writeAgentFile(id, entry);
        }
        if (this.disposed || this.policyEpoch !== epoch) {
          await rm(instDir, { recursive: true, force: true }).catch(() => {});
          return;
        }
        await writeFileAtomicExclusive(join(instDir, "active.enabled"), `${this.instanceId}\n`, 0o600);
        await this.pruneDeadInstances();
        this.lastError = null;
        if (this.state === "initializing") this.state = "active";
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.state = "degraded";
        this.lastError = message;
        this.logger.warn("[smart-router:manager-brake] failed to sync policy:", message);
      }
    });
  }

  async reconcileAll(paseo: Paseo): Promise<boolean> {
    if (!this.isEnabled()) return false;
    const startSeq = this.mutationSeq;
    const collected = new Map<string, TrackedResidentAgent>();
    let failed = false;
    let failureMsg: string | null = null;
    try {
      let cursor: string | undefined;
      do {
        const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
        for (const { agent } of page.entries) {
          const extras = agent as { parentAgentId?: string | null; internal?: boolean };
          const candidate: ManagerBrakeSessionCandidate = {
            metadata: agent.metadata as Record<string, unknown> | null | undefined,
            labels: agent.labels as Record<string, string> | null | undefined,
            parentAgentId: extras.parentAgentId,
            background: agent.background,
            internal: extras.internal,
            archivedAt: agent.archivedAt,
            status: agent.status,
            persistence: agent.persistence,
          };
          if (isResidentManagerSession(candidate) && isSafeAgentId(agent.id)) {
            collected.set(agent.id, {
              cwd: typeof agent.cwd === "string" && agent.cwd.trim() ? agent.cwd : null,
              turnId: agent.activeTurn?.turnId ?? null,
            });
          }
        }
        cursor = page.pageInfo?.hasMore ? page.pageInfo.nextCursor ?? undefined : undefined;
      } while (cursor && this.isEnabled());
    } catch (err) {
      failed = true;
      failureMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn("[smart-router:manager-brake] reconcileAll list failed:", failureMsg);
    }

    return this.runSerialized(async () => {
      if (!this.isEnabled()) return false;
      if (failed) {
        this.state = "degraded";
        this.lastError = failureMsg;
        return false;
      }

      const instAgentsDir = join(this.getInstanceDir(), "agents");
      await mkdir(instAgentsDir, { recursive: true, mode: 0o700 });

      for (const [id, entry] of collected) {
        const archivedAtSeq = this.archivedEpoch.get(id);
        if (archivedAtSeq !== undefined && archivedAtSeq > startSeq) continue;
        const existing = this.trackedAgents.get(id);
        const merged: TrackedResidentAgent = {
          cwd: entry.cwd ?? existing?.cwd ?? null,
          turnId: existing?.turnId ?? entry.turnId ?? null,
        };
        this.trackedAgents.set(id, merged);
        if (merged.cwd) this.knownBotCwds.add(merged.cwd);
        await this.writeAgentFile(id, merged);
      }

      // Only prune agents absent from the full snapshot when they were not added concurrently after startSeq.
      for (const existingId of Array.from(this.trackedAgents.keys())) {
        if (collected.has(existingId)) continue;
        if (this.mutationSeq > startSeq) continue;
        this.trackedAgents.delete(existingId);
        await this.removeAgentFile(existingId);
      }

      this.state = "active";
      this.lastError = null;
      return true;
    });
  }

  async onOpenBefore(
    request: Pick<
      PluginSessionOpenRequest,
      "agentId" | "provider" | "cwd" | "purpose" | "reason" | "background" | "labels" | "metadata"
    >,
  ): Promise<void> {
    if (request.purpose !== "interactive") return;
    if (!isSafeAgentId(request.agentId)) return;
    const isResident = isResidentManagerSession({
      metadata: request.metadata,
      labels: request.labels,
      background: request.background,
    });

    await this.runSerialized(async () => {
      if (this.disposed) return;
      this.mutationSeq += 1;
      if (isResident) {
        this.archivedEpoch.delete(request.agentId);
        const existing = this.trackedAgents.get(request.agentId);
        const entry: TrackedResidentAgent = {
          cwd: request.cwd?.trim() || existing?.cwd || null,
          turnId: existing?.turnId ?? null,
        };
        this.trackedAgents.set(request.agentId, entry);
        if (entry.cwd) this.knownBotCwds.add(entry.cwd);
        if (this.isEnabled()) {
          await mkdir(join(this.getInstanceDir(), "agents"), { recursive: true, mode: 0o700 });
          await this.writeAgentFile(request.agentId, entry);
        }
      } else if (this.trackedAgents.has(request.agentId)) {
        this.trackedAgents.delete(request.agentId);
        if (this.isEnabled()) await this.removeAgentFile(request.agentId);
      }
    });
  }

  async onAgentHint(agent: PluginHookAgent, paseo: Paseo, turnId?: string | null): Promise<void> {
    if (this.disposed || !isSafeAgentId(agent.id)) return;

    const unregister = async () => {
      await this.runSerialized(async () => {
        if (!this.trackedAgents.has(agent.id)) return;
        this.mutationSeq += 1;
        this.trackedAgents.delete(agent.id);
        if (this.isEnabled()) await this.removeAgentFile(agent.id);
      });
    };

    const metaBotRole = identifyBot({ metadata: agent.metadata, parentAgentId: agent.parentAgentId })?.role;
    const obviouslyNotResident =
      Boolean(agent.parentAgentId) ||
      agent.background === true ||
      hasManagerBrakeOptOut({ metadata: agent.metadata }) ||
      agent.metadata?.[PA_SCHEDULE_RUN_METADATA_KEY] !== undefined ||
      (metaBotRole !== undefined && metaBotRole !== "resident");

    if (obviouslyNotResident) {
      if (this.trackedAgents.has(agent.id)) await unregister();
      return;
    }

    const wasTracked = this.trackedAgents.has(agent.id);
    // PluginHookAgent omits labels; refresh the full snapshot when already tracked (to detect opt-out/demotion),
    // when degraded (to recover label-only bots after a failed scan), or when metadata/bot cwd hints at a resident bot.
    const maybeResident =
      wasTracked ||
      this.state === "degraded" ||
      residentBot({ metadata: agent.metadata, parentAgentId: agent.parentAgentId }) !== null ||
      (Boolean(agent.cwd) && this.knownBotCwds.has(agent.cwd));
    if (!maybeResident) return;

    const refreshed = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
    if (!refreshed || refreshed.id !== agent.id) {
      if (wasTracked && turnId !== undefined) {
        await this.runSerialized(async () => {
          const cur = this.trackedAgents.get(agent.id);
          if (!cur || cur.turnId === turnId) return;
          this.mutationSeq += 1;
          const next = { ...cur, cwd: agent.cwd?.trim() || cur.cwd, turnId };
          this.trackedAgents.set(agent.id, next);
          if (this.isEnabled()) await this.writeAgentFile(agent.id, next);
        });
      }
      return;
    }

    const refreshedExtras = refreshed as { parentAgentId?: string | null; internal?: boolean };
    const isResident = isResidentManagerSession({
      metadata: refreshed.metadata as Record<string, unknown> | null | undefined,
      labels: refreshed.labels as Record<string, string> | null | undefined,
      parentAgentId: refreshedExtras.parentAgentId ?? agent.parentAgentId,
      background: refreshed.background,
      internal: refreshedExtras.internal,
      archivedAt: refreshed.archivedAt,
      status: refreshed.status,
      persistence: refreshed.persistence,
    });
    if (!isResident) {
      if (wasTracked) await unregister();
      return;
    }

    await this.runSerialized(async () => {
      if (this.disposed) return;
      const cur = this.trackedAgents.get(agent.id);
      const nextCwd = refreshed.cwd?.trim() || agent.cwd?.trim() || cur?.cwd || null;
      const nextTurnId = turnId !== undefined ? turnId : (cur?.turnId ?? refreshed.activeTurn?.turnId ?? null);
      if (cur && cur.cwd === nextCwd && cur.turnId === nextTurnId) return;
      this.mutationSeq += 1;
      this.archivedEpoch.delete(agent.id);
      const entry: TrackedResidentAgent = { cwd: nextCwd, turnId: nextTurnId };
      this.trackedAgents.set(agent.id, entry);
      if (entry.cwd) this.knownBotCwds.add(entry.cwd);
      if (this.isEnabled()) {
        await mkdir(join(this.getInstanceDir(), "agents"), { recursive: true, mode: 0o700 });
        await this.writeAgentFile(agent.id, entry);
      }
    });
  }

  async onAgentArchived(agentId: string): Promise<void> {
    if (this.disposed || !isSafeAgentId(agentId)) return;
    await this.runSerialized(async () => {
      this.mutationSeq += 1;
      this.archivedEpoch.set(agentId, this.mutationSeq);
      this.trackedAgents.delete(agentId);
      await this.removeAgentFile(agentId);
      await rm(join(this.getRootDir(), "turns", agentId), { recursive: true, force: true }).catch(() => {});
    });
  }

  async ensureActiveMarker(): Promise<void> {
    if (!this.isEnabled() || !this.activePolicy) return;
    const activePath = join(this.getInstanceDir(), "active.enabled");
    const exists = await stat(activePath).catch(() => null);
    if (!exists) {
      await this.syncPolicy(this.activePolicy);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.desiredEnabled = false;
    this.policyEpoch += 1;
    this.activePolicy = null;
    this.state = "disabled";
    this.trackedAgents.clear();
    try {
      rmSync(this.getInstanceDir(), { recursive: true, force: true });
    } catch (err) {
      this.logger.warn(
        "[smart-router:manager-brake] failed to remove instance directory on dispose:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}
