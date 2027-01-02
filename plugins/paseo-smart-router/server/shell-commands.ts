export interface ExtractedShellCommand {
  readonly exe: string;
  readonly rawExe: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly commandLine: string;
  /** Resolved redirection target paths attached directly to this command segment. */
  readonly redirectPaths?: readonly string[];
  /** Heredoc bodies attached directly to this command segment (e.g. `python3 - <<'EOF'`). */
  readonly heredocBodies?: readonly string[];
  /** True if execution depended on a branch/pipe/substitution (`||`, `;`, `|`, `if`, `$(...)`, `<(...)`) so exit 0 of the outer shell does not prove this command ran and succeeded. */
  readonly conditional: boolean;
}

export type ShellCommandExtractionResult =
  | {
      readonly ok: true;
      readonly commands: readonly ExtractedShellCommand[];
      readonly rawPathCandidates: readonly string[];
      readonly redirectPaths?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly rawPathCandidates: readonly string[];
      readonly redirectPaths?: readonly string[];
    };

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
  const allRedirectPathSet = new Set<string>();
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

  // Tracks nested quotes, arithmetic `$((...))` / `((...))`, and `$(...)` command substitutions
  // so heredocs inside `"$(cat <<'EOF'\n...\nEOF\n)"` are stripped cleanly while bitwise `<<`
  // inside arithmetic is never mistaken for a heredoc. Preserves stripped heredoc bodies by token
  // placeholder so downstream interpreter/shell guards can inspect script heredocs.
  const heredocBodyMap = new Map<string, string>();
  let heredocSeq = 0;
  const stripHeredocs = (cmd: string): string | null => {
    const lines = cmd.split(/\r?\n/);
    type ScanState =
      | { kind: "sq" }
      | { kind: "dq" }
      | { kind: "cmdsub"; parenDepth: number }
      | { kind: "arith"; parenDepth: number };
    const stack: ScanState[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const docs: Array<{ stripTabs: boolean; delim: string; start: number; end: number }> = [];
      for (let j = 0; j < line.length; j += 1) {
        const ch = line[j]!;
        const top = stack[stack.length - 1];
        if (top?.kind === "sq") {
          if (ch === "'") stack.pop();
          continue;
        }
        if (top?.kind === "dq") {
          if (ch === "\\" && j + 1 < line.length) {
            j += 1;
            continue;
          }
          if (ch === "$" && line[j + 1] === "(") {
            if (line[j + 2] === "(") {
              stack.push({ kind: "arith", parenDepth: 2 });
              j += 2;
            } else {
              stack.push({ kind: "cmdsub", parenDepth: 1 });
              j += 1;
            }
            continue;
          }
          if (ch === '"') stack.pop();
          continue;
        }
        if (ch === "\\" && j + 1 < line.length) {
          j += 1;
          continue;
        }
        if (top?.kind !== "arith" && ch === "#" && (j === 0 || /[\s;&|()]/.test(line[j - 1]!))) break;
        if (ch === "'") {
          stack.push({ kind: "sq" });
          continue;
        }
        if (ch === '"') {
          stack.push({ kind: "dq" });
          continue;
        }
        if (ch === "$" && line[j + 1] === "(") {
          if (line[j + 2] === "(") {
            stack.push({ kind: "arith", parenDepth: 2 });
            j += 2;
          } else {
            stack.push({ kind: "cmdsub", parenDepth: 1 });
            j += 1;
          }
          continue;
        }
        if (
          top?.kind !== "arith" &&
          ch === "(" &&
          line[j + 1] === "(" &&
          (j === 0 || /[\s;&|()]/.test(line[j - 1]!))
        ) {
          stack.push({ kind: "arith", parenDepth: 2 });
          j += 1;
          continue;
        }
        if (ch === "(") {
          if (top?.kind === "cmdsub" || top?.kind === "arith") top.parenDepth += 1;
          continue;
        }
        if (ch === ")") {
          if (top?.kind === "cmdsub" || top?.kind === "arith") {
            top.parenDepth -= 1;
            if (top.parenDepth === 0) stack.pop();
          }
          continue;
        }
        if (top?.kind !== "arith" && ch === "<" && line[j + 1] === "<" && line[j + 2] !== "<") {
          const rest = line.slice(j + 2);
          const m =
            /^(-?)[ \t]*(?:(['"])([A-Za-z0-9_.-]+)\2|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))(?=$|[\s;&|()#])/.exec(
              rest,
            );
          if (m) {
            docs.push({
              stripTabs: m[1] === "-",
              delim: (m[3] ?? m[4] ?? m[5])!,
              start: j,
              end: j + 2 + m[0].length,
            });
            j += 1 + m[0].length;
          }
        }
      }
      if (docs.length === 0) continue;
      let cursor = i + 1;
      const bodyPlaceholders: Array<{ start: number; end: number; key: string }> = [];
      for (const doc of docs) {
        let closed = false;
        const bodyLines: string[] = [];
        while (cursor < lines.length) {
          const rawLine = lines[cursor]!;
          const check = doc.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
          lines[cursor] = "";
          cursor += 1;
          if (check === doc.delim) {
            closed = true;
            break;
          }
          bodyLines.push(rawLine);
        }
        if (!closed) return null;
        const key = `__SR_HDOC_${heredocSeq++}__`;
        heredocBodyMap.set(key, bodyLines.join("\n"));
        bodyPlaceholders.push({ start: doc.start, end: doc.end, key });
      }
      // Replace consumed `<<DELIM` specs with opaque placeholders so recursive walks of `$(...)`
      // do not re-parse stripped heredocs while segments retain access to their exact heredoc body.
      let cleanedLine = line;
      for (let d = bodyPlaceholders.length - 1; d >= 0; d -= 1) {
        const ph = bodyPlaceholders[d]!;
        cleanedLine = `${cleanedLine.slice(0, ph.start)} ${ph.key} ${cleanedLine.slice(ph.end)}`;
      }
      lines[i] = cleanedLine;
      i = cursor - 1;
    }
    return lines.join("\n");
  };

  interface Token {
    text: string;
    singleQuoted: boolean;
    wasQuoted: boolean;
    rhsSingleQuoted?: boolean;
    substitutions: string[];
    arrayInner?: string;
  }
  interface Segment {
    tokens: Token[];
    redirs: string[];
    redirSubs: string[];
    heredocBodies: string[];
    conditional: boolean;
  }

  const readBalancedParens = (src: string, startIdx: number): { endIdx: number; inner: string } | null => {
    // startIdx points at '('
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
        } else if (ch === "$" && src[i + 1] === "(") {
          const nested = readBalancedParens(src, i + 1);
          if (!nested) return null;
          inner += `$(${nested.inner})`;
          i = nested.endIdx;
        } else {
          if (ch === '"') subQ = "";
          inner += ch;
        }
      } else if (ch === "\\" && i + 1 < src.length) {
        inner += ch + src[++i]!;
      } else if (ch === "#" && (inner.length === 0 || /[\s;&|()]/.test(inner[inner.length - 1]!))) {
        inner += ch;
        while (i + 1 < src.length && src[i + 1] !== "\n") {
          inner += src[++i]!;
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
    if (depth !== 0 || subQ !== "") return null;
    return { endIdx: i, inner };
  };

  // Extracts `$(...)`, backtick, and `<(...)`/`>(...)` substitutions from array or arithmetic bodies.
  const extractEmbeddedSubstitutions = (body: string): string[] | null => {
    const subs: string[] = [];
    let q = "";
    for (let i = 0; i < body.length; i += 1) {
      const ch = body[i]!;
      if (q === "'") {
        if (ch === "'") q = "";
        continue;
      }
      if (q === '"') {
        if (ch === "\\" && i + 1 < body.length) {
          i += 1;
        } else if (ch === "$" && body[i + 1] === "(") {
          const sub = readBalancedParens(body, i + 1);
          if (!sub) return null;
          if (body[i + 2] === "(") {
            const innerSubs = extractEmbeddedSubstitutions(sub.inner);
            if (!innerSubs) return null;
            subs.push(...innerSubs);
          } else {
            subs.push(sub.inner);
          }
          i = sub.endIdx;
        } else if (ch === "`") {
          let inner = "";
          let closed = false;
          while (i + 1 < body.length) {
            const c2 = body[++i]!;
            if (c2 === "`") {
              closed = true;
              break;
            }
            inner += c2;
          }
          if (!closed) return null;
          subs.push(inner);
        } else if (ch === '"') {
          q = "";
        }
        continue;
      }
      if (ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === "#" && (i === 0 || /\s/.test(body[i - 1]!))) {
        while (i < body.length && body[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch === "$" && body[i + 1] === "(") {
        const sub = readBalancedParens(body, i + 1);
        if (!sub) return null;
        if (body[i + 2] === "(") {
          const innerSubs = extractEmbeddedSubstitutions(sub.inner);
          if (!innerSubs) return null;
          subs.push(...innerSubs);
        } else {
          subs.push(sub.inner);
        }
        i = sub.endIdx;
      } else if ((ch === "<" || ch === ">") && body[i + 1] === "(") {
        const sub = readBalancedParens(body, i + 1);
        if (!sub) return null;
        subs.push(sub.inner);
        i = sub.endIdx;
      } else if (ch === "`") {
        let inner = "";
        let closed = false;
        while (i + 1 < body.length) {
          const c2 = body[++i]!;
          if (c2 === "`") {
            closed = true;
            break;
          }
          inner += c2;
        }
        if (!closed) return null;
        subs.push(inner);
      }
    }
    return subs;
  };

  const tokenizeSegments = (src: string): Segment[] | null => {
    const segments: Segment[] = [];
    let tokens: Token[] = [];
    let segRedirs: string[] = [];
    let segRedirSubs: string[] = [];
    let segHeredocs: string[] = [];
    let cur = "";
    let started = false;
    let quote = "";
    let allSingle = true;
    let wasQuoted = false;
    let rhsSingle = false;
    let sawAssignEq = false;
    let curSubs: string[] = [];
    let curArrayInner: string | undefined;
    let pendingRedir = false;
    let segConditional = false;
    let nextConditional = false;

    const pushToken = () => {
      if (!started) return;
      if (!wasQuoted && heredocBodyMap.has(cur)) {
        segHeredocs.push(heredocBodyMap.get(cur)!);
      } else if (pendingRedir) {
        segRedirs.push(cur);
        for (const s of curSubs) segRedirSubs.push(s);
        collectPathCandidate(cur, baseCwd);
        pendingRedir = false;
      } else {
        tokens.push({
          text: cur,
          singleQuoted: allSingle,
          wasQuoted,
          ...(sawAssignEq && rhsSingle ? { rhsSingleQuoted: true } : {}),
          substitutions: curSubs,
          ...(curArrayInner !== undefined ? { arrayInner: curArrayInner } : {}),
        });
      }
      cur = "";
      started = false;
      allSingle = true;
      wasQuoted = false;
      rhsSingle = false;
      sawAssignEq = false;
      curSubs = [];
      curArrayInner = undefined;
    };

    const pushSegment = (sepKind: "and" | "or" | "pipe" | "seq" | "eof"): boolean => {
      pushToken();
      if (pendingRedir) return false;
      if (tokens.length > 0 || segRedirs.length > 0 || segRedirSubs.length > 0 || segHeredocs.length > 0) {
        const isCond = segConditional || sepKind === "or" || sepKind === "pipe" || sepKind === "seq";
        segments.push({
          tokens,
          redirs: segRedirs,
          redirSubs: segRedirSubs,
          heredocBodies: segHeredocs,
          conditional: isCond,
        });
        tokens = [];
        segRedirs = [];
        segRedirSubs = [];
        segHeredocs = [];
      }
      if (sepKind === "or" || sepKind === "pipe" || sepKind === "seq") {
        nextConditional = true;
      }
      segConditional = nextConditional;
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
        } else if (c === "$" && src[i + 1] === "(") {
          const isArith = src[i + 2] === "(";
          const sub = readBalancedParens(src, i + 1);
          if (!sub) return null;
          cur += `$(${sub.inner})`;
          if (isArith) {
            const arithSubs = extractEmbeddedSubstitutions(sub.inner);
            if (!arithSubs) return null;
            for (const s of arithSubs) curSubs.push(s);
          } else {
            curSubs.push(sub.inner);
          }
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
        if (sawAssignEq) rhsSingle = false;
        continue;
      }
      if (c === "'") {
        quote = "'";
        started = true;
        wasQuoted = true;
        continue;
      }
      if (c === '"') {
        quote = '"';
        started = true;
        wasQuoted = true;
        allSingle = false;
        if (sawAssignEq) rhsSingle = false;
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
        if (sawAssignEq) rhsSingle = false;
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
          const isArith = src[i + 1] === "(";
          const sub = readBalancedParens(src, i);
          if (!sub) return null;
          cur += `(${sub.inner})`;
          if (isArith) {
            const arithSubs = extractEmbeddedSubstitutions(sub.inner);
            if (!arithSubs) return null;
            for (const s of arithSubs) curSubs.push(s);
          } else {
            curSubs.push(sub.inner);
          }
          i = sub.endIdx;
          continue;
        }
        if (c === "(" && started && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(cur)) {
          const sub = readBalancedParens(src, i);
          if (!sub) return null;
          cur += `(${sub.inner})`;
          curArrayInner = sub.inner;
          const arrSubs = extractEmbeddedSubstitutions(sub.inner);
          if (!arrSubs) return null;
          for (const innerSub of arrSubs) curSubs.push(innerSub);
          allSingle = false;
          i = sub.endIdx;
          continue;
        }
        if (!pushSegment("seq")) return null;
        continue;
      }
      if ((c === "<" || c === ">") && src[i + 1] === "(") {
        const sub = readBalancedParens(src, i + 1);
        if (!sub) return null;
        cur += `${c}(${sub.inner})`;
        curSubs.push(sub.inner);
        started = true;
        allSingle = false;
        i = sub.endIdx;
        continue;
      }
      if (c === ">" || c === "<") {
        const isFd = started && /^\d+$/.test(cur);
        if (isFd) {
          cur = "";
          started = false;
          allSingle = true;
          wasQuoted = false;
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
      if (c === "=" && !sawAssignEq && /^[A-Za-z_][A-Za-z0-9_]*\+?$/.test(cur)) {
        sawAssignEq = true;
        rhsSingle = true;
      } else if (sawAssignEq) {
        rhsSingle = false;
      }
      cur += c;
      started = true;
      allSingle = false;
    }
    if (quote !== "") return null;
    if (!pushSegment("eof")) return null;
    return segments;
  };

  interface VarBinding {
    literal?: string;
    candidateExes?: string[];
    /** Multiple static values (e.g. `for d in train held_out`). */
    multiLiterals?: string[];
  }

  const expandKnownVars = (
    text: string,
    vars: Map<string, VarBinding>,
    singleQuoted: boolean,
  ): { value: string; fullyResolved: boolean } => {
    if (singleQuoted) return { value: text, fullyResolved: true };
    if (text.includes("$(") || text.includes("`")) return { value: text, fullyResolved: false };
    if (!text.includes("$")) return { value: text, fullyResolved: true };
    let fullyResolved = true;
    const value = text.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, bare) => {
      const name = (braced ?? bare) as string;
      const binding = vars.get(name);
      if (binding && typeof binding.literal === "string") return binding.literal;
      fullyResolved = false;
      return match;
    });
    if (value.includes("$")) fullyResolved = false;
    return { value, fullyResolved };
  };

  // Expands a token across `for VAR in v1 v2` bindings (bounded to 32 combinations).
  const expandTokenVariants = (
    text: string,
    vars: Map<string, VarBinding>,
    singleQuoted: boolean,
  ): string[] => {
    if (singleQuoted || !text.includes("$")) return [text];
    let variants = [expandKnownVars(text, vars, false).value];
    const rx = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
    const multiNames = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = rx.exec(variants[0]!)) !== null) {
      const name = (m[1] ?? m[2])!;
      if (vars.get(name)?.multiLiterals?.length) multiNames.add(name);
    }
    for (const name of multiNames) {
      const values = vars.get(name)?.multiLiterals ?? [];
      const next: string[] = [];
      const nameRx = new RegExp(`\\$(?:\\{${name}\\}|${name})(?![A-Za-z0-9_])`, "g");
      for (const base of variants) {
        for (const val of values) {
          if (next.length >= 32) break;
          next.push(base.replace(nameRx, val));
        }
      }
      if (next.length > 0) variants = next;
    }
    return variants;
  };

  const extractDiscoveryExes = (innerCmd: string, vars: Map<string, VarBinding>): string[] | null => {
    const innerStripped = stripHeredocs(innerCmd);
    if (innerStripped === null) return null;
    const innerSegs = tokenizeSegments(innerStripped);
    if (!innerSegs || innerSegs.length === 0) return null;
    const found = new Set<string>();
    for (const s of innerSegs) {
      if (s.tokens.length === 0) continue;
      const cmdName = baseName(s.tokens[0]!.text);
      const rest = s.tokens.slice(1);
      if (cmdName === "command") {
        let sawLookup = false;
        let targetTok: Token | undefined;
        for (const t of rest) {
          if (t.text.startsWith("-")) {
            if (t.text === "-v" || t.text === "-V" || /^-[p]*[vV][p]*$/.test(t.text)) sawLookup = true;
            continue;
          }
          targetTok = t;
          break;
        }
        if (!sawLookup || !targetTok) return null;
        const exp = expandKnownVars(targetTok.text, vars, targetTok.singleQuoted);
        if (!exp.fullyResolved || !exp.value.trim() || /\s/.test(exp.value)) return null;
        found.add(baseName(exp.value));
      } else if (cmdName === "which" || cmdName === "type") {
        let targetTok: Token | undefined;
        for (const t of rest) {
          if (t.text.startsWith("-")) continue;
          targetTok = t;
          break;
        }
        if (!targetTok) return null;
        const exp = expandKnownVars(targetTok.text, vars, targetTok.singleQuoted);
        if (!exp.fullyResolved || !exp.value.trim() || /\s/.test(exp.value)) return null;
        found.add(baseName(exp.value));
      } else if (cmdName === "echo" || cmdName === "printf") {
        const valueToks = rest.filter((t, i) => !(cmdName === "echo" && i === 0 && t.text === "-n"));
        const targetTok =
          cmdName === "printf" && valueToks.length === 2 && valueToks[0]!.text === "%s"
            ? valueToks[1]
            : valueToks.length === 1
              ? valueToks[0]
              : undefined;
        if (!targetTok) return null;
        const exp = expandKnownVars(targetTok.text, vars, targetTok.singleQuoted);
        if (!exp.fullyResolved || !exp.value.trim() || /\s/.test(exp.value)) return null;
        found.add(baseName(exp.value));
      } else {
        return null;
      }
    }
    return found.size > 0 ? Array.from(found) : null;
  };

  const applyAssignmentToken = (tok: Token, vars: Map<string, VarBinding>, curCwd: string): boolean => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=(.*)$/s.exec(tok.text);
    if (!m) return false;
    const varName = m[1]!;
    const isAppend = m[2] === "+";
    const rhs = m[3]!;
    if (tok.arrayInner !== undefined) {
      const innerSegs = tokenizeSegments(tok.arrayInner);
      if (innerSegs) {
        for (const innerSeg of innerSegs) {
          for (const item of innerSeg.tokens) {
            const exp = expandKnownVars(item.text, vars, item.singleQuoted);
            collectPathCandidate(exp.value, curCwd);
          }
        }
      }
      vars.delete(varName);
      return true;
    }
    if (isAppend) {
      vars.delete(varName);
      return true;
    }
    if (tok.substitutions.length === 1 && rhs === `$(${tok.substitutions[0]})`) {
      const candidates = extractDiscoveryExes(tok.substitutions[0]!, vars);
      if (candidates) {
        vars.set(varName, { candidateExes: candidates });
      } else {
        vars.delete(varName);
      }
      return true;
    }
    const exp = expandKnownVars(rhs, vars, Boolean(tok.singleQuoted || tok.rhsSingleQuoted));
    if (exp.fullyResolved) {
      vars.set(varName, { literal: exp.value });
      collectPathCandidate(exp.value, curCwd);
    } else {
      vars.delete(varName);
    }
    return true;
  };

  const WRAPPERS = new Map<string, [string[], string[]]>([
    ["env", [["-u", "--unset", "-C", "--chdir"], ["-i", "--ignore-environment", "-"]]],
    ["timeout", [["-s", "--signal", "-k", "--kill-after"], ["--foreground", "--preserve-status", "-v", "--verbose"]]],
    ["nohup", [[], []]],
    ["command", [[], ["-p"]]],
    ["nice", [["-n", "--adjustment"], []]],
    ["time", [["-f", "--format", "-o", "--output"], ["-p", "-v"]]],
  ]);

  const CONTROL_WORDS = new Set(["!", "then", "do", "else", "elif", "if", "while", "until", "{"]);
  const CLOSING_WORDS = new Set(["}", "fi", "done", "esac"]);
  const commands: ExtractedShellCommand[] = [];

  const walk = (
    cmd: string,
    startCwd: string,
    depth: number,
    inheritedConditional: boolean,
    parentVars: Map<string, VarBinding>,
  ): boolean => {
    if (depth > 4) return false;
    const stripped = stripHeredocs(cmd);
    if (stripped === null) return false;
    const segments = tokenizeSegments(stripped);
    if (!segments) return false;
    let curCwd = startCwd;
    const vars = new Map<string, VarBinding>(parentVars);

    for (const segment of segments) {
      const seg = segment.tokens;
      let isCond = inheritedConditional || segment.conditional;

      const resolvedRedirs: string[] = [];
      for (const rawRedir of segment.redirs) {
        for (const variant of expandTokenVariants(rawRedir, vars, false)) {
          const resolved = resolveSimple(curCwd || "/", variant);
          resolvedRedirs.push(resolved);
          allRedirectPathSet.add(resolved);
          rawPathSet.add(resolved);
        }
      }
      for (const inner of segment.redirSubs) {
        if (!walk(inner, curCwd, depth + 1, true, vars)) return false;
      }

      if (seg.length === 0) continue;

      // Walk any command or process substitutions embedded in any token (e.g. `echo "$(ego-browser status)"`, `diff <(cmd1) <(cmd2)`).
      for (const tok of seg) {
        for (const variant of expandTokenVariants(tok.text, vars, tok.singleQuoted)) {
          collectPathCandidate(variant, curCwd);
        }
        for (const inner of tok.substitutions) {
          if (!walk(inner, curCwd, depth + 1, true, vars)) return false;
        }
      }

      let idx = 0;
      if (seg[0]!.text === "export") {
        for (let k = 1; k < seg.length; k += 1) {
          applyAssignmentToken(seg[k]!, vars, curCwd);
        }
        continue;
      }
      // Capture static `for VAR in val1 val2 ...` lists so loop-body path arguments expand cleanly.
      if (
        seg[0]!.text === "for" &&
        seg.length >= 3 &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg[1]!.text) &&
        seg[2]!.text === "in"
      ) {
        const vals: string[] = [];
        for (let k = 3; k < seg.length; k += 1) {
          const exp = expandKnownVars(seg[k]!.text, vars, seg[k]!.singleQuoted);
          if (exp.fullyResolved && exp.value) vals.push(exp.value);
        }
        if (vals.length > 0) vars.set(seg[1]!.text, { multiLiterals: vals.slice(0, 32) });
        else vars.delete(seg[1]!.text);
        continue;
      }
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(seg[idx]!.text)) {
        applyAssignmentToken(seg[idx]!, vars, curCwd);
        idx += 1;
      }
      while (idx < seg.length) {
        const w = seg[idx]!.text;
        if (w === "function" && idx + 1 < seg.length && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(seg[idx + 1]!.text)) {
          isCond = true;
          idx += 2;
          continue;
        }
        if (CONTROL_WORDS.has(w)) {
          isCond = true;
          idx += 1;
          continue;
        }
        break;
      }
      while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(seg[idx]!.text)) {
        applyAssignmentToken(seg[idx]!, vars, curCwd);
        idx += 1;
      }
      if (idx >= seg.length) continue;
      if (CLOSING_WORDS.has(seg[idx]!.text) && idx === seg.length - 1) continue;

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
        while (idx < seg.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(seg[idx]!.text)) idx += 1;
        if (idx >= seg.length) {
          exeToken = { text: "", singleQuoted: false, wasQuoted: false, substitutions: [] };
          break;
        }
        exeToken = seg[idx]!;
        idx += 1;
      }

      if (!exeToken.text) continue;

      let resolvedExes: string[];
      let prependedArgs: string[] = [];
      if (!exeToken.singleQuoted && (exeToken.text.includes("$") || exeToken.text.includes("`"))) {
        const simpleVarMatch = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(exeToken.text);
        if (simpleVarMatch) {
          const varName = (simpleVarMatch[1] ?? simpleVarMatch[2])!;
          const binding = vars.get(varName);
          if (binding && typeof binding.literal === "string" && binding.literal.trim()) {
            // Unquoted `$CMD` undergoes word-splitting in POSIX/bash; quoted `"$CMD"` stays one executable path.
            if (!exeToken.wasQuoted && /\s/.test(binding.literal.trim())) {
              const parts = binding.literal.trim().split(/\s+/);
              resolvedExes = [parts[0]!];
              prependedArgs = parts.slice(1);
            } else {
              resolvedExes = [binding.literal];
            }
          } else if (binding?.candidateExes && binding.candidateExes.length > 0) {
            resolvedExes = binding.candidateExes;
          } else {
            return false;
          }
        } else {
          const expExe = expandKnownVars(exeToken.text, vars, false);
          if (expExe.fullyResolved && expExe.value.trim()) {
            resolvedExes = [expExe.value];
          } else {
            return false;
          }
        }
      } else {
        resolvedExes = [exeToken.text];
      }

      const argTokens = seg.slice(idx);
      const args: string[] = [...prependedArgs];
      for (const t of argTokens) {
        const variants = expandTokenVariants(t.text, vars, t.singleQuoted);
        for (const v of variants) args.push(v);
      }

      for (const candidateRawExe of resolvedExes) {
        const exe = baseName(candidateRawExe);
        if (exe === "cd") {
          const dest = args.find((a) => !a.startsWith("-"));
          if (dest && !dest.includes("$")) curCwd = resolveSimple(curCwd, dest);
          // Emit `cd` when its destination contains unresolved syntax (e.g. `$(pwd)/...`) so
          // downstream path-deny guards still inspect its argument per command rather than globally.
          if (dest && dest.includes("$")) {
            commands.push({
              exe,
              rawExe: candidateRawExe,
              args,
              cwd: curCwd,
              commandLine: [exe, ...args].join(" ").trim(),
              conditional: isCond,
            });
          }
          continue;
        }

        if (/^(?:ba|da|z|k|fi|a|tc|c)?sh$/.test(exe)) {
          const cIdx = args.findIndex((w) => w === "-c" || /^-[a-zA-Z]*c$/.test(w));
          if (cIdx >= 0 && typeof args[cIdx + 1] === "string") {
            if (!walk(args[cIdx + 1]!, curCwd, depth + 1, isCond, vars)) return false;
            continue;
          }
          if (segment.heredocBodies.length > 0) {
            for (const body of segment.heredocBodies) {
              if (!walk(body, curCwd, depth + 1, isCond, vars)) return false;
            }
            continue;
          }
        }

        commands.push({
          exe,
          rawExe: candidateRawExe,
          args,
          cwd: curCwd,
          commandLine: [exe, ...args].join(" ").trim(),
          ...(resolvedRedirs.length > 0 ? { redirectPaths: resolvedRedirs } : {}),
          ...(segment.heredocBodies.length > 0 ? { heredocBodies: segment.heredocBodies } : {}),
          conditional: isCond || resolvedExes.length > 1,
        });
      }
    }
    return true;
  };

  const initialVars = new Map<string, VarBinding>();
  if (homeDir) initialVars.set("HOME", { literal: homeDir });

  if (!walk(rawCommand, baseCwd || "/", 0, false, initialVars)) {
    return {
      ok: false,
      reason: "unparseable_shell_command",
      rawPathCandidates: Array.from(rawPathSet),
      ...(allRedirectPathSet.size > 0 ? { redirectPaths: Array.from(allRedirectPathSet) } : {}),
    };
  }
  return {
    ok: true,
    commands,
    rawPathCandidates: Array.from(rawPathSet),
    ...(allRedirectPathSet.size > 0 ? { redirectPaths: Array.from(allRedirectPathSet) } : {}),
  };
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
