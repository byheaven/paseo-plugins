import { parseShellCommands } from "../shared/shell-command.mjs";

type ToolCall = { name: string; args?: Record<string, unknown> | null };

// The provider runs hooks outside the plugin process. Keep the hook self-contained
// so a managed update never leaves an absolute path to a removed checkout.
function enforceDispatch(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  parse: typeof parseShellCommands,
): void {
  const deny = (rule: string): void => {
    process.stdout.write(JSON.stringify({
      decision: "deny",
      reason: `Scheduled dispatch blocked ${rule}. Hand repository work and PR waits to the project owner in a separate workspace.`,
    }));
  };
  let input: { toolCall: ToolCall; cwd?: string };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    return deny("invalid hook JSON");
  }
  if (typeof input?.toolCall?.name !== "string") {
    return deny("missing tool name");
  }
  const { toolCall, cwd } = input;
  const { name } = toolCall;
  const args = toolCall.args ?? {};
  const writeRule = (file: string): string | undefined => {
    try {
      // Resolve each link before processing ".." or a not-yet-created component.
      const full = path.isAbsolute(file) ? file : (cwd || process.cwd()) + path.sep + file;
      const parts = full.split(path.sep).reverse();
      let dir = path.parse(path.resolve(full)).root;
      let hops = 0;
      while (parts.length) {
        const part = parts.pop()!;
        if (!part || part === ".") continue;
        const next = path.resolve(dir, part);
        if (fs.lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
          if (++hops > 40) return "unresolved write target (too many symbolic links)";
          const link = fs.readlinkSync(next);
          if (path.isAbsolute(link)) dir = path.parse(link).root;
          parts.push(...link.split(path.sep).reverse());
        } else {
          dir = next;
        }
      }
      for (;;) {
        if (fs.existsSync(path.join(dir, ".git"))) return "write inside Git checkout";
        if (dir === path.dirname(dir)) return;
        dir = path.dirname(dir);
      }
    } catch {
      return "unresolved write target";
    }
  };

  const deliveryRule = (line: string): string | undefined => {
    for (const command of parse(line.replaceAll("\r\n", "\n"), "dispatch")) {
      if ("error" in command) return command.error;
      const exe = path.basename(command.exe);
      const words = command.args;
      // Redelegating evaluation also accepts scripts via stdin, pipelines and here-documents.
      if (/^(?:ba|da|z|k|fi|a|tc|c)?sh$/.test(exe) ||
          ["eval", "exec", "source", ".", "builtin", "xargs"].includes(exe)) return exe;
      if (exe !== "git" && exe !== "gh") continue;
      let flagError: string | undefined;
      const valueFlags = exe === "git"
        ? /^(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|--attr-source)$/
        : /^(?:-R|--repo|--hostname)$/;
      const shortValueFlags = exe === "git" ? /^-[Cc]/ : /^-R/;
      const dynamicOption = (word: string, shortValues: RegExp): string | undefined => {
        if (!word.startsWith("-") || word === "-" || word === "--") return;
        const opt = !word.startsWith("--") && shortValues.test(word) ? word.slice(0, 2) : word.split("=", 1)[0];
        const match = opt.match(/\$\(\)|[$`]/);
        if (match) return `dynamic ${exe} option (${match[0]})`;
      };
      const positional = (index: number): number => {
        while (words[index]?.startsWith("-")) {
          if (words[index] === "--") { index++; break; }
          flagError ??= dynamicOption(words[index], shortValueFlags);
          index += valueFlags.test(words[index]) ? 2 : 1;
        }
        return index;
      };
      const actionIndex = positional(0);
      if (flagError) return flagError;
      const action = words[actionIndex];
      const actionDynamic = action?.match(/\$\(\)|[$`]/);
      if (actionDynamic) return `dynamic ${exe} command (${actionDynamic[0]})`;
      if (exe === "git" && ["add", "commit", "push", "merge", "rebase", "cherry-pick"].includes(action)) {
        return `git ${action}`;
      }
      if (!(exe === "git" ? action === "worktree" : action === "pr" || action === "run")) continue;
      const subIndex = positional(actionIndex + 1);
      if (flagError) return flagError;
      const sub = words[subIndex];
      const subDynamic = sub?.match(/\$\(\)|[$`]/);
      if (subDynamic) return `dynamic ${exe} command (${subDynamic[0]})`;
      if (exe === "git") {
        if (sub === "add") return "git worktree add";
      } else if (action === "run" && sub === "watch") return "gh run watch";
      else if (action === "pr") {
        if (["create", "edit", "merge", "close", "ready", "reopen", "review"].includes(sub)) return `gh pr ${sub}`;
        if (sub === "checks") {
          for (let i = subIndex + 1; i < words.length; i++) {
            const w = words[i];
            if (w === "--") break;
            if (!w.startsWith("-")) continue;
            const dynamic = dynamicOption(w, /^-[Riqt]/);
            if (dynamic) return dynamic;
            if (/^(?:--watch|-w)(?:=(?!false$|0$).*)?$/.test(w)) return "gh pr checks --watch";
            if (/^(?:-R|--repo|-i|--interval|-q|--jq|--json|-t|--template)$/.test(w)) i++;
          }
        }
      }
    }
  };

  let rule: string | undefined;
  if (name === "run_command" && typeof args.CommandLine === "string") {
    rule = deliveryRule(args.CommandLine);
  } else if (name === "edit_file" || name === "write_file") {
    const target = args.TargetFile ?? args.Path ?? args.FilePath;
    if (typeof target === "string") rule = writeRule(target);
  } else if (name === "mcp_paseo_subscribe_change_request" || name === "paseo.subscribe_change_request" ||
    (name === "call_mcp_tool" && args.ServerName === "paseo" && args.ToolName === "subscribe_change_request")) {
    rule = "subscribe_change_request";
  }
  if (rule) deny(rule);
}

const program = "(" + enforceDispatch.toString() + ')(require("node:fs"),require("node:path"),' +
  parseShellCommands.toString() + ")";

export function dispatchToolHook(markerDirectory: string) {
  const command =
    'if [ -n "$PASEO_AGENT_ID" ] && [ "$PASEO_AGENT_ID" = "$SMART_ROUTER_DISPATCH_AGENT" ]; then ' +
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; ' +
    `for m in "$h/plugin-data/paseo-smart-router/${markerDirectory}/"*.enabled; do ` +
    `if [ -n "$h" ] && [ -f "$m" ]; then exec node -e '${program.replaceAll("'", "'\\''")}'; fi; done; fi; cat >/dev/null`;
  return {
    matcher: "^(run_command|edit_file|write_file|call_mcp_tool|mcp_paseo_subscribe_change_request|paseo[.]subscribe_change_request)$",
    hooks: [{ type: "command", command, timeout: 5 }],
  };
}
