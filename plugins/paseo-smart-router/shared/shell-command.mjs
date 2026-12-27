const SAFE_CLI_VERBS = new Map([
  ...["wrangler", "fly", "flyctl", "vercel"].map(name => [name, new Set(["deploy"])]),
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

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const PKG_VALUE_FLAGS = new Set(["-C", "--cwd", "--prefix", "--dir"]);

const SIMPLE = new Set([
  "echo", "printf", "true", "false", "pwd", "cd", "ls", "cat", "head", "tail",
  "grep", "rg", "wc", "sort", "uniq", "diff", "sleep", "stat", "which", "date",
  "curl", "rm", "ssh", "scp", "rsync", "sendmail",
]);
// The scheduled hook embeds this function in a standalone Node process.
export function parseShellCommands(line, mode = "summary") {
  const WRAPPERS = new Map([
    ["env", [["-u", "--unset", "-C", "--chdir"], ["-i", "--ignore-environment", "-"]]],
    ["timeout", [["-s", "--signal", "-k", "--kill-after"], ["--foreground", "--preserve-status", "-v", "--verbose"]]],
    ["sudo", [["-u", "--user", "-g", "--group", "-C", "-p", "--prompt", "-D", "--chdir"], ["-n", "-E", "-H", "-S", "-k"]]],
    ["nohup", [[], []]],
    ["command", [[], ["-p"]]],
    ["nice", [["-n", "--adjustment"], []]],
    ["time", [["-f", "--format", "-o", "--output"], ["-p", "-v"]]],
  ]);

  const controlWords = new Set([
    "!", "{", "}", "if", "then", "elif", "else", "fi", "do", "done", "while",
    "until", "for", "case", "esac", "coproc", "select", "function", "[[", "]]",
  ]);

  const dispatch = mode === "dispatch";
  const assignment = /^[a-zA-Z_][a-zA-Z0-9_]*=/;
  const commands = [];

  function parseSource(src) {
    let i = 0;

    // A substitution starts its own quote context. Inspect its commands, never its output.
    function scan(end = "") {
      let words = [], word = "", quote = "", started = false, depth = 0, paramDepth = 0;
      let previous = "start", redirect = "", doc = null;
      const finishWord = () => {
        if (started && !redirect) words.push(word);
        if (started) redirect = "";
        word = "";
        started = false;
      };
      const finishCommand = () => {
        finishWord();
        if (!words.length) return;
        if (!dispatch || !words.every(w => assignment.test(w))) commands.push(unwrap(words));
        words = [];
        previous = "command";
      };
      for (; i < src.length; i++) {
        const c = src[i];
        if (end && c === ")" && !quote && !depth) break;
        if (previous === "closed" && !" \t;&|\n)".includes(c)) return "unexpected token after )";
        if (c === "\\" && quote !== "'") {
          const next = src[++i];
          if (!next) return "trailing \\";
          if (next === "\n") continue;
          if (quote && !'"\\$`'.includes(next)) word += "\\";
          word += next;
          started = true;
        } else if (quote !== "'" && c === "`") {
          if (!dispatch) return "command substitution";
          // Legacy backticks unescape before parsing the inner shell (POSIX 2.6.3),
          // and always end at the first unescaped closing backtick.
          const escaped = quote === '"' ? '`$"\\' : '`$\\';
          let inner = "";
          let closed = false;
          for (i++; i < src.length; i++) {
            if (src[i] === "`") { closed = true; break; }
            if (src[i] === "\\") {
              const next = src[++i];
              if (!next) return "trailing \\";
              if (next === "\n") continue;
              inner += escaped.includes(next) ? next : "\\" + next;
            } else {
              inner += src[i];
            }
          }
          if (!closed) return "unterminated `";
          const error = parseSource(inner);
          if (error) return error;
          word += "`";
          started = true;
        } else if (quote !== "'" && c === "$") {
          let next = i + 1;
          while (src[next] === "\\" && src[next + 1] === "\n") next += 2;
          if (src[next] === "(") {
            if (!dispatch) return "command substitution";
            i = next + 1;
            const error = scan(")");
            if (error) return error;
            word += "$()";
            started = true;
          } else if (!quote && src[next] === "'") {
            if (!dispatch) return "unsupported $'";
            for (i = next + 1; i < src.length && src[i] !== "'"; i++) {
              if (src[i] === "\\") i++;
            }
            if (i >= src.length) return "unterminated $'";
            word += "$''";
            started = true;
          } else if (quote === '"' && src[next] === "{") {
            paramDepth++;
            i = next;
            word += "${";
            started = true;
          } else {
            word += c;
            started = true;
          }
        } else if (quote) {
          if (c === quote) {
            if (paramDepth) return "unsupported quote in ${}";
            quote = "";
          } else {
            if (paramDepth && c === "}") paramDepth--;
            word += c;
          }
        } else if (c === "'" || c === '"') {
          quote = c;
          started = true;
        } else if (dispatch && c === "#" && !started) {
          while (i + 1 < src.length && src[i + 1] !== "\n") i++;
        } else if (c === " " || c === "\t") {
          finishWord();
        } else if (";&|\n()".includes(c)) {
          if (redirect && !started) return "missing target for " + redirect;
          finishCommand();
          const complete = previous === "command" || previous === "closed";
          if (c === "(") {
            if (complete) return "unexpected (";
            depth++;
            previous = "start";
          } else if (c === ")") {
            if (!depth || (!complete && previous !== "separator")) return "unexpected )";
            depth--;
            previous = "closed";
          } else if (c === "\n") {
            if (complete) previous = "separator";
            if (doc) {
              // Shell quoting inside an expanding here-document does not protect substitutions.
              const delimiter = new RegExp("^" + (doc[1] ? "\\t*" : "") + doc[3] + "$", "gm");
              delimiter.lastIndex = i + 1;
              const match = delimiter.exec(src);
              if (!match) return "unterminated <<";
              if (!doc[2]) {
                const body = src.slice(i + 1, match.index).replace(/\\([\s\S])/g, (m, ch) => (ch === "\n" ? "" : m));
                const token = body.match(/\$\(|`/);
                if (token) return "unsupported " + token[0] + " in unquoted <<";
              }
              i = delimiter.lastIndex - 1;
              doc = null;
            }
          } else {
            if (!complete) return "unexpected " + c;
            const paired = (c === "&" || c === "|") && src[i + 1] === c;
            if (paired) i++;
            previous = paired ? c + c : c === "|" ? "|" : "separator";
          }
        } else if ("<>".includes(c)) {
          if (!dispatch || (redirect && !started)) return "unexpected " + c;
          // Redirect targets are not positional arguments, even without surrounding spaces.
          if (!redirect && /^\d+$/.test(word)) started = false;
          finishWord();
          if (c === "<" && src[i + 1] === "<") {
            if (doc) return "multiple << redirects";
            doc = src.slice(i).match(/^<<(-?)[ \t]*(['"]?)(\w+)\2(?=[ \t\n]|$)/);
            if (!doc) return "unsupported << delimiter";
            i += doc[0].length - 1;
          } else {
            redirect = c;
            if (src[i + 1] === c || src[i + 1] === "&") redirect += src[++i];
          }
        } else {
          word += c;
          started = true;
        }
      }
      if (quote) return "unterminated " + quote;
      if (depth) return "unterminated (";
      if (doc) return "unterminated <<";
      if (redirect && !started) return "missing target for " + redirect;
      if (end && i === src.length) return "unterminated $(";
      finishCommand();
      if (["&&", "||", "|"].includes(previous)) return "trailing " + previous;
    }

    return scan();
  }

  function unwrap(words) {
    let index = 0, sudo = false, wrapper;
    while (index < words.length) {
      const token = words[index++];
      if (assignment.test(token)) continue;
      if (!token) return { error: "empty command name" };
      const dynamic = token.match(/\$\(\)|[$`]/);
      if (dynamic) return { error: "dynamic command name (" + dynamic[0] + ")" };
      if (controlWords.has(token)) return { error: "shell control word " + token };
      const exe = token.slice(token.lastIndexOf("/") + 1);
      const spec = WRAPPERS.get(exe);
      if (!spec) return {
        exe: token.replace(/^\/(?:usr\/(?:local\/)?)?bin\//, ""),
        args: words.slice(index), sudo,
      };
      wrapper = exe;
      if (exe === "sudo") sudo = true;
      const [valued, switches] = spec;
      while (words[index]?.startsWith("-")) {
        const flag = words[index++];
        if (flag === "--") break;
        if (switches.includes(flag)) continue;
        if (valued.includes(flag)) {
          if (index >= words.length) return { error: "missing value for " + exe + " " + flag };
          index++;
        } else if (!valued.some(k => k.startsWith("--") ? flag.startsWith(k + "=") : flag.startsWith(k))) {
          return { error: "unsupported " + exe + " option" };
        }
      }
      if (exe === "timeout" && !/^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/.test(words[index++] ?? "")) {
        return { error: "invalid timeout duration" };
      }
    }
    return { error: wrapper ? "missing command after " + wrapper : "assignment without a command" };
  }

  if (line.includes("\0")) return [{ error: "NUL" }];
  // Activity summaries and retry decisions must still treat all substitutions as opaque.
  if (!dispatch && (line.includes("$(") || line.includes("`"))) return [{ error: "command substitution" }];
  try {
    const error = parseSource(line);
    return error ? [{ error }] : commands;
  } catch (error) {
    if (error instanceof RangeError) return [{ error: "command substitution nesting exceeds the parser stack" }];
    throw error;
  }
}

const VALUE_FLAGS = new Map([
  ["git", GIT_VALUE_FLAGS],
  ["gh", GH_VALUE_FLAGS],
  ["kubectl", new Set(["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-f", "--filename"])],
  ["terraform", new Set(["-chdir"])],
  ["paseo", new Set(["--host", "-H", "--home"])],
  ["vercel", new Set(["--scope", "--cwd"])],
  ...["wrangler", "fly", "flyctl"].map(name => [name, new Set(["-c", "--config", "-e", "--env", "-a", "--app"])]),
  ...["npm", "pnpm", "yarn", "bun"].map(name => [name, PKG_VALUE_FLAGS]),
]);

function positionals(exe, args) {
  const result = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return result.concat(args.slice(i + 1));
    if (VALUE_FLAGS.get(exe)?.has(arg)) {
      if (++i >= args.length) return null;
    } else if (!arg.startsWith("-")) result.push(arg);
  }
  return result;
}

function highRisk(exe, args, [verb, sub]) {
  switch (exe) {
    case "ssh": case "scp": case "rsync": case "sendmail": return true;
    case "git": return verb === "push";
    case "gh": return (verb === "pr" && ["merge", "create", "close"].includes(sub)) ||
      (verb === "release" && sub === "create");
    case "npm": case "pnpm": case "yarn": case "bun": case "cargo": return verb === "publish";
    case "wrangler": case "fly": case "flyctl": return verb === "deploy";
    case "vercel": return args.includes("--prod") || verb === "deploy";
    case "kubectl": return verb === "apply" || verb === "delete";
    case "terraform": return verb === "apply" || verb === "destroy";
    case "paseo": return verb === "plugin" && ["update", "remove", "install"].includes(sub);
    case "docker": return verb === "push";
    case "rm": {
      const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
      return flags.some(a => a === "--recursive" || /^-[^-]*[rR]/.test(a)) &&
        flags.some(a => a === "--force" || /^-[^-]*f/.test(a));
    }
    case "curl":
      return args.some((a, i) => {
        if (/^--(?:data(?:-\w+)?|form(?:-string)?|json|upload-file|config)(?:=|$)/.test(a)) return true;
        const request = a.match(/^(?:--request(?:=|$)|-[a-zA-Z]*?X)(.*)$/);
        if (request) return !/^(?:GET|HEAD|OPTIONS)$/i.test(request[1] || args[i + 1] || "");
        return /^-[^-]*[dFTK]/.test(a);
      });
    default: return false;
  }
}

const OPAQUE = Object.freeze({ label: "shell", highRisk: true });

function summarize(command) {
  if ("error" in command) return OPAQUE;
  const { exe, args, sudo } = command;
  const verbs = SAFE_CLI_VERBS.get(exe);
  if (!verbs && !SIMPLE.has(exe)) return OPAQUE;
  const pos = positionals(exe, args);
  if (!pos) return OPAQUE;
  const [verb, sub] = pos;
  if (verbs && (verb?.includes("$") || (["gh", "paseo"].includes(exe) && sub?.includes("$")))) {
    return OPAQUE;
  }
  let label = sudo ? "sudo " + exe : exe;
  if (verbs?.has(verb)) {
    label += " " + verb;
    if (exe === "gh" && verb === "pr" && ["merge", "create", "close", "view", "checks"].includes(sub)) {
      label += " " + sub;
    }
  }
  return { label, highRisk: sudo || highRisk(exe, args, pos) };
}

export function summarizeShellCommand(line) {
  if (typeof line !== "string") return OPAQUE;
  const segments = parseShellCommands(line);
  if (!segments.length) return OPAQUE;
  let selected;
  for (const command of segments) {
    const result = summarize(command);
    if (result === OPAQUE) return result;
    if (!selected || (!selected.highRisk && result.highRisk)) selected = result;
  }
  return selected;
}
