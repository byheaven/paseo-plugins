export interface ExtractedShellCommand {
  readonly exe: string;
  readonly rawExe: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly commandLine: string;
  /** True if execution depended on a branch/pipe/substitution (`||`, `;`, `|`, `if`, `$(...)`) so exit 0 of the outer shell does not prove this command ran and succeeded. */
  readonly conditional: boolean;
}

export type ShellCommandExtractionResult =
  | { readonly ok: true; readonly commands: readonly ExtractedShellCommand[]; readonly rawPathCandidates: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly rawPathCandidates: readonly string[] };

/**
 * Pure, self-contained POSIX shell command segment extractor.
 *
 * Designed to have zero outer-scope imports or closures so it can BOTH run directly
 * in TypeScript tests AND be embedded verbatim via `.toString()` into Antigravity
 * `PreToolUse` / `PostToolUse` hook scripts with a single source of truth.
 */
export function extractExecutedShellCommands(
  rawCommand: string,
  baseCwd: string,
  homeDir: string,
): ShellCommandExtractionResult {
  if (typeof rawCommand !== "string") {
    return { ok: false, reason: "non_string_command", rawPathCandidates: [] };
  }

  const expandTilde = (p: string): string => {
    if (!homeDir) return p;
    if (p === "~") return homeDir;
    if (p.startsWith("~/")) return `${homeDir.replace(/\/+$/, "")}/${p.slice(2)}`;
    return p;
  };

  const baseName = (p: string): string => {
    const trimmed = p.replace(/\/+$/, "");
    const idx = trimmed.lastIndexOf("/");
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  };

  const resolveSimple = (dir: string, target: string): string => {
    const expanded = expandTilde(target);
    const combined = expanded.startsWith("/") ? expanded : `${dir.replace(/\/+$/, "")}/${expanded}`;
    const out: string[] = [];
    for (const part of combined.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (out.length > 0) out.pop();
      } else {
        out.push(part);
      }
    }
    return `/${out.join("/")}`;
  };

  const rawPathSet = new Set<string>();
  const collectPathCandidate = (token: string, cwd: string) => {
    const trimmed = token.trim();
    if (!trimmed || trimmed.length > 2048) return;
    const eqIdx = trimmed.indexOf("=");
    const candidate =
      eqIdx > 0 && /^[A-Za-z0-9_.-]+$/.test(trimmed.slice(0, eqIdx))
        ? trimmed.slice(eqIdx + 1)
        : trimmed;
    if (
      candidate.startsWith("/") ||
      candidate.startsWith("~/") ||
      candidate.startsWith("./") ||
      candidate.startsWith("../") ||
      (candidate.includes("/") && !/^[a-z]+:\/\//i.test(candidate))
    ) {
      rawPathSet.add(resolveSimple(cwd || "/", candidate));
    }
  };

  const stripHeredocs = (cmd: string): string => {
    const lines = cmd.split(/\r?\n/);
    let openQuote = "";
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
          if (ch === "\\" && j + 1 < line.length) j += 1;
          else if (ch === '"') openQuote = "";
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
          const m = /^(-?)[ \t]*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\2|([A-Za-z_][A-Za-z0-9_]*))(?=$|[\s;&|()#])/.exec(
            rest,
          );
          if (m) {
            docs.push({ stripTabs: m[1] === "-", delim: (m[3] ?? m[4])! });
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
    return lines.join("\n");
  };

  interface Token {
    text: string;
    singleQuoted: boolean;
    substitutions: string[];
  }
  interface Segment {
    tokens: Token[];
    conditional: boolean;
  }

  const tokenizeSegments = (src: string): Segment[] | null => {
    const segments: Segment[] = [];
    let tokens: Token[] = [];
    let cur = "";
    let started = false;
    let quote = "";
    let allSingle = true;
    let curSubs: string[] = [];
    let pendingRedir = false;
    let segConditional = false;
    let nextConditional = false;

    const pushToken = () => {
      if (!started) return;
      if (pendingRedir) {
        collectPathCandidate(cur, baseCwd);
        pendingRedir = false;
      } else {
        tokens.push({ text: cur, singleQuoted: allSingle, substitutions: curSubs });
      }
      cur = "";
      started = false;
      allSingle = true;
      curSubs = [];
    };

    const pushSegment = (sepKind: "and" | "or" | "pipe" | "seq" | "eof"): boolean => {
      pushToken();
      if (pendingRedir) return false;
      if (tokens.length > 0) {
        const isCond = segConditional || sepKind === "or" || sepKind === "pipe" || sepKind === "seq";
        segments.push({ tokens, conditional: isCond });
        tokens = [];
      }
      if (sepKind === "or" || sepKind === "pipe" || sepKind === "seq") {
        nextConditional = true;
      }
      segConditional = nextConditional;
      return true;
    };

    const readCommandSub = (startIdx: number): { endIdx: number; inner: string } | null => {
      // startIdx points at '(' immediately after '$'
      let depth = 1;
      let subQ = "";
      let inner = "";
      let i = startIdx;
      while (i + 1 < src.length && depth > 0) {
        const ch = src[++i]!;
        if (subQ === "'") {
          if (ch === "'") subQ = "";
          inner += ch;
        } else if (subQ === '"') {
          if (ch === "\\" && i + 1 < src.length) {
            inner += ch + src[++i]!;
          } else {
            if (ch === '"') subQ = "";
            inner += ch;
          }
        } else if (ch === "'" || ch === '"') {
          subQ = ch;
          inner += ch;
        } else if (ch === "(") {
          depth += 1;
          inner += ch;
        } else if (ch === ")") {
          depth -= 1;
          if (depth > 0) inner += ch;
        } else {
          inner += ch;
        }
      }
      if (depth !== 0) return null;
      return { endIdx: i, inner };
    };

    for (let i = 0; i < src.length; i += 1) {
      const c = src[i]!;
      if (quote === "'") {
        if (c === "'") quote = "";
        else cur += c;
        continue;
      }
      if (quote === '"') {
        if (c === "\\" && i + 1 < src.length) {
          const next = src[++i]!;
          if (next === "\n") continue;
          if ('"\\$`'.includes(next)) cur += next;
          else cur += `\\${next}`;
        } else if (c === "$" && src[i + 1] === "(") {
          const sub = readCommandSub(i + 1);
          if (!sub) return null;
          cur += `$(${sub.inner})`;
          curSubs.push(sub.inner);
          i = sub.endIdx;
        } else if (c === "`") {
          let inner = "";
          let closed = false;
          while (i + 1 < src.length) {
            const ch = src[++i]!;
            if (ch === "`") {
              closed = true;
              break;
            }
            inner += ch;
          }
          if (!closed) return null;
          cur += `\`${inner}\``;
          curSubs.push(inner);
        } else if (c === '"') {
          quote = "";
        } else {
          cur += c;
        }
        continue;
      }
      if (c === "#" && !started) {
        while (i < src.length && src[i] !== "\n") i += 1;
        if (!pushSegment("seq")) return null;
        continue;
      }
      if (c === "\\" && i + 1 < src.length) {
        const next = src[++i]!;
        if (next === "\n") continue;
        cur += next;
        started = true;
        allSingle = false;
        continue;
      }
      if (c === "'") {
        quote = "'";
        started = true;
        continue;
      }
      if (c === '"') {
        quote = '"';
        started = true;
        allSingle = false;
        continue;
      }
      if (c === "`") {
        let inner = "";
        let closed = false;
        while (i + 1 < src.length) {
          const ch = src[++i]!;
          if (ch === "`") {
            closed = true;
            break;
          }
          inner += ch;
        }
        if (!closed) return null;
        cur += `\`${inner}\``;
        curSubs.push(inner);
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
          i += 1;
          if (src[i + 1] === ">") i += 1;
          pendingRedir = true;
          continue;
        }
        if (c === "|" && src[i + 1] === "|") {
          i += 1;
          if (!pushSegment("or")) return null;
          continue;
        }
        if (c === "&" && src[i + 1] === "&") {
          i += 1;
          if (!pushSegment("and")) return null;
          continue;
        }
        if (c === "|") {
          if (!pushSegment("pipe")) return null;
          continue;
        }
        if (!pushSegment("seq")) return null;
        continue;
      }
      if (c === "(" || c === ")") {
        if (c === "(" && cur.endsWith("$")) {
          const sub = readCommandSub(i);
          if (!sub) return null;
          cur += `(${sub.inner})`;
          curSubs.push(sub.inner);
          i = sub.endIdx;
          continue;
        }
        if (!pushSegment("seq")) return null;
        continue;
      }
      if (c === ">" || c === "<") {
        const isFd = started && /^\d+$/.test(cur);
        if (isFd) {
          cur = "";
          started = false;
          allSingle = true;
          curSubs = [];
        } else {
          pushToken();
        }
        let op = c;
        if (c === ">" && (src[i + 1] === ">" || src[i + 1] === "|" || src[i + 1] === "&")) {
          op += src[++i]!;
        } else if (c === "<" && (src[i + 1] === "<" || src[i + 1] === ">" || src[i + 1] === "&")) {
          op += src[++i]!;
          if (op === "<<" && (src[i + 1] === "-" || src[i + 1] === "<")) op += src[++i]!;
        }
        if (op.endsWith("&")) {
          while (i + 1 < src.length && /[0-9-]/.test(src[i + 1]!)) i += 1;
          continue;
        }
        pendingRedir = true;
        continue;
      }
      cur += c;
      started = true;
      allSingle = false;
    }
    if (quote !== "") return null;
    if (!pushSegment("eof")) return null;
    return segments;
  };

  const WRAPPERS = new Map<string, [string[], string[]]>([
    ["env", [["-u", "--unset", "-C", "--chdir"], ["-i", "--ignore-environment", "-"]]],
    ["timeout", [["-s", "--signal", "-k", "--kill-after"], ["--foreground", "--preserve-status", "-v", "--verbose"]]],
    ["nohup", [[], []]],
    ["command", [[], ["-p"]]],
    ["nice", [["-n", "--adjustment"], []]],
    ["time", [["-f", "--format", "-o", "--output"], ["-p", "-v"]]],
  ]);

  const CONTROL_WORDS = new Set(["!", "then", "do", "else", "elif", "if", "while", "until"]);
  const commands: ExtractedShellCommand[] = [];

  const walk = (cmd: string, startCwd: string, depth: number, inheritedConditional: boolean): boolean => {
    if (depth > 4) return false;
    const stripped = stripHeredocs(cmd);
    const segments = tokenizeSegments(stripped);
    if (!segments) return false;
    let curCwd = startCwd;

    for (const segment of segments) {
      const seg = segment.tokens;
      let isCond = inheritedConditional || segment.conditional;
      if (seg.length === 0) continue;

      // Walk any command substitutions embedded in any token (e.g. `echo "$(ego-browser status)"`).
      for (const tok of seg) {
        collectPathCandidate(tok.text, curCwd);
        for (const inner of tok.substitutions) {
          if (!walk(inner, curCwd, depth + 1, true)) return false;
        }
      }

      let idx = 0;
      if (seg[0]!.text === "export") continue;
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]!.text)) idx += 1;
      while (idx < seg.length && CONTROL_WORDS.has(seg[idx]!.text)) {
        isCond = true;
        idx += 1;
      }
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]!.text)) idx += 1;
      if (idx >= seg.length) continue;

      let exeToken = seg[idx]!;
      idx += 1;

      while (WRAPPERS.has(baseName(exeToken.text))) {
        const wrapper = baseName(exeToken.text);
        // `command -v` / `command -V` inspects availability rather than executing the operand (H3).
        if (wrapper === "command") {
          let lookIdx = idx;
          let isQuery = false;
          while (lookIdx < seg.length && seg[lookIdx]!.text.startsWith("-")) {
            const fl = seg[lookIdx]!.text;
            if (fl === "--") break;
            if (fl === "-v" || fl === "-V" || /^-[p]*[vV][p]*$/.test(fl)) {
              isQuery = true;
              break;
            }
            lookIdx += 1;
          }
          if (isQuery) break;
        }
        const [valued, switches] = WRAPPERS.get(wrapper)!;
        while (idx < seg.length && seg[idx]!.text.startsWith("-")) {
          const fl = seg[idx]!.text;
          idx += 1;
          if (fl === "--") break;
          if (switches.includes(fl)) continue;
          if (valued.includes(fl)) idx += 1;
        }
        if (wrapper === "timeout" && idx < seg.length && /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(seg[idx]!.text)) {
          idx += 1;
        }
        while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]!.text)) idx += 1;
        if (idx >= seg.length) {
          exeToken = { text: "", singleQuoted: false, substitutions: [] };
          break;
        }
        exeToken = seg[idx]!;
        idx += 1;
      }

      if (!exeToken.text) continue;
      if (!exeToken.singleQuoted && (exeToken.text.includes("$") || exeToken.text.includes("`"))) {
        return false;
      }
      const exe = baseName(exeToken.text);
      const args = seg.slice(idx).map((t) => t.text);

      if (exe === "cd") {
        const dest = args.find((a) => !a.startsWith("-"));
        if (dest && !dest.includes("$")) curCwd = resolveSimple(curCwd, dest);
        continue;
      }

      if (/^(?:ba|da|z|k|fi|a|tc|c)?sh$/.test(exe)) {
        const cIdx = args.findIndex((w) => w === "-c" || /^-[a-zA-Z]*c$/.test(w));
        if (cIdx >= 0 && typeof args[cIdx + 1] === "string") {
          if (!walk(args[cIdx + 1]!, curCwd, depth + 1, isCond)) return false;
          continue;
        }
      }

      commands.push({
        exe,
        rawExe: exeToken.text,
        args,
        cwd: curCwd,
        commandLine: [exe, ...args].join(" ").trim(),
        conditional: isCond,
      });
    }
    return true;
  };

  if (!walk(rawCommand, baseCwd || "/", 0, false)) {
    return {
      ok: false,
      reason: "unparseable_shell_command",
      rawPathCandidates: Array.from(rawPathSet),
    };
  }
  return { ok: true, commands, rawPathCandidates: Array.from(rawPathSet) };
}

export function isHelpOrVersionArgs(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.includes("--help") || args.includes("-h")) return true;
  const first = args[0]!;
  if (first === "--version" || first === "-V" || first === "-v") {
    return true;
  }
  if ((first === "help" || first === "version") && args.length <= 2) {
    return true;
  }
  return args.length === 1 && (first === "-?" || first === "help");
}

/**
 * C3 default-deny structured command summarizer: retains ONLY safe executable verbs,
 * known engineering subcommands/boolean flags, and non-sensitive source basenames.
 * Arbitrary CLI argument values, env assignments, URLs, and paths are never emitted.
 */
export function summarizeShellCommandSafely(
  commands: readonly ExtractedShellCommand[] | null,
): string {
  if (!commands || commands.length === 0) return "shell <unparsed>";
  const SAFE_SUBCOMMANDS = new Set([
    "test", "run", "lint", "typecheck", "build", "check", "verify", "format", "fmt",
    "ci", "install", "add", "status", "diff", "log", "show", "branch", "commit",
    "push", "pull", "fetch", "rebase", "merge", "checkout", "rev-parse", "pr", "issue",
    "view", "list", "create", "ls", "ps", "plugin", "update", "logs", "usage",
    "unittest", "pytest", "vitest", "jest", "oxlint", "tsc", "eslint", "ruff", "mypy",
    "cargo", "go", "make", "skill", "open", "snapshot", "click", "eval", "reload",
    "restart", "start", "stop", "health", "ping", "version", "help", "all", "common", "scripts",
  ]);
  const SAFE_BOOL_FLAGS = new Set([
    "--check", "--dry-run", "--noEmit", "--json", "--yes", "--quiet", "--verbose",
    "--stat", "--oneline", "--cached", "--staged", "--offline", "--ignore-scripts",
    "-v", "-q", "-s", "-sb",
  ]);
  const VALUE_TAKING_FLAGS = new Set([
    "-e", "-c", "-m", "-H", "-d", "-u", "-p", "-b", "-F", "-o", "-f", "-i", "-C",
    "--header", "--data", "--user", "--password", "--token", "--key", "--api-key",
    "--secret", "--auth", "--cookie", "--env", "--host", "--url", "--file", "--config",
  ]);
  const SAFE_FILE_BASENAME_RE = /^[a-z0-9._-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|json|toml|yaml|yml|sh|sql|go|rs)$/i;
  const SENSITIVE_NAME_RE = /(?:secret|cred|token|key|pass|env|invest|position|holding|portfolio|bank|tax|med|health|private)/i;

  const formatted: string[] = [];
  for (const cmd of commands.slice(0, 12)) {
    const exe = cmd.exe.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 48) || "cmd";
    const tokens: string[] = [exe];
    let filesKept = 0;
    for (let i = 0; i < cmd.args.length && tokens.length < 7; i += 1) {
      const arg = cmd.args[i]!;
      if (arg === "-m" && i + 1 < cmd.args.length && SAFE_SUBCOMMANDS.has(cmd.args[i + 1]!.toLowerCase())) {
        tokens.push("-m", cmd.args[i + 1]!.toLowerCase());
        i += 1;
        continue;
      }
      if (VALUE_TAKING_FLAGS.has(arg)) {
        tokens.push(arg, "<arg>");
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        const eq = arg.indexOf("=");
        if (eq > 0) {
          const flagName = arg.slice(0, eq).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
          tokens.push(`${flagName}=<arg>`);
        } else if (SAFE_BOOL_FLAGS.has(arg)) {
          tokens.push(arg);
        } else {
          tokens.push(arg.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "<flag>");
        }
        continue;
      }
      const lower = arg.toLowerCase();
      if (SAFE_SUBCOMMANDS.has(lower)) {
        tokens.push(lower);
        continue;
      }
      if (/^[a-z]+:\/\//i.test(arg)) {
        tokens.push("<url>");
        continue;
      }
      const base = arg.includes("/") ? arg.slice(arg.lastIndexOf("/") + 1) : arg;
      if (
        filesKept < 2 &&
        SAFE_FILE_BASENAME_RE.test(base) &&
        !SENSITIVE_NAME_RE.test(arg)
      ) {
        tokens.push(base);
        filesKept += 1;
        continue;
      }
      tokens.push("<arg>");
    }
    formatted.push(tokens.join(" "));
  }
  return formatted.join(" ; ").slice(0, 280);
}
