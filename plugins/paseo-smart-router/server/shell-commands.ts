export interface ExtractedShellCommand {
  readonly exe: string;
  readonly rawExe: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly commandLine: string;
}

export type ShellCommandExtractionResult =
  | { readonly ok: true; readonly commands: readonly ExtractedShellCommand[] }
  | { readonly ok: false; readonly reason: string };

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
    return { ok: false, reason: "non_string_command" };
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
  }

  const tokenizeSegments = (src: string): Token[][] | null => {
    const segments: Token[][] = [];
    let tokens: Token[] = [];
    let cur = "";
    let started = false;
    let quote = "";
    let allSingle = true;
    let pendingRedir = false;

    const pushToken = () => {
      if (!started) return;
      if (pendingRedir) {
        pendingRedir = false;
      } else {
        tokens.push({ text: cur, singleQuoted: allSingle });
      }
      cur = "";
      started = false;
      allSingle = true;
    };

    const pushSegment = (): boolean => {
      pushToken();
      if (pendingRedir) return false;
      if (tokens.length > 0) {
        segments.push(tokens);
        tokens = [];
      }
      return true;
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
        } else if (c === '"') {
          quote = "";
        } else {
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
        if ((c === "|" && src[i + 1] === "|") || (c === "&" && src[i + 1] === "&")) {
          i += 1;
        }
        if (!pushSegment()) return null;
        continue;
      }
      if (c === "(" || c === ")") {
        if (c === "(" && cur.endsWith("$")) {
          cur += c;
          let depth = 1;
          let subQ = "";
          while (i + 1 < src.length && depth > 0) {
            const ch = src[++i]!;
            cur += ch;
            if (subQ === "'") {
              if (ch === "'") subQ = "";
            } else if (subQ === '"') {
              if (ch === "\\" && i + 1 < src.length) {
                cur += src[++i]!;
              } else if (ch === '"') {
                subQ = "";
              }
            } else if (ch === "'" || ch === '"') {
              subQ = ch;
            } else if (ch === "(") {
              depth += 1;
            } else if (ch === ")") {
              depth -= 1;
            }
          }
          if (depth !== 0) return null;
          continue;
        }
        if (!pushSegment()) return null;
        continue;
      }
      if (c === ">" || c === "<") {
        const isFd = started && /^\d+$/.test(cur);
        if (isFd) {
          cur = "";
          started = false;
          allSingle = true;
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
    if (!pushSegment()) return null;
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

  const walk = (cmd: string, startCwd: string, depth: number): boolean => {
    if (depth > 4) return false;
    const stripped = stripHeredocs(cmd);
    const segments = tokenizeSegments(stripped);
    if (!segments) return false;
    let curCwd = startCwd;

    for (const seg of segments) {
      let idx = 0;
      if (seg.length === 0) continue;
      if (seg[0]!.text === "export") continue;
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]!.text)) idx += 1;
      while (idx < seg.length && CONTROL_WORDS.has(seg[idx]!.text)) idx += 1;
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]!.text)) idx += 1;
      if (idx >= seg.length) continue;

      let exeToken = seg[idx]!;
      idx += 1;

      while (WRAPPERS.has(baseName(exeToken.text))) {
        const wrapper = baseName(exeToken.text);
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
          exeToken = { text: "", singleQuoted: false };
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
          if (!walk(args[cIdx + 1]!, curCwd, depth + 1)) return false;
          continue;
        }
      }

      commands.push({
        exe,
        rawExe: exeToken.text,
        args,
        cwd: curCwd,
        commandLine: [exe, ...args].join(" ").trim(),
      });
    }
    return true;
  };

  if (!walk(rawCommand, baseCwd || "/", 0)) {
    return { ok: false, reason: "unparseable_shell_command" };
  }
  return { ok: true, commands };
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
