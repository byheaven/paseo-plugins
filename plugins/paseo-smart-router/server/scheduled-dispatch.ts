import { parseShellCommands } from "../shared/shell-command.mjs";

type ToolCall = { name: string; args?: Record<string, unknown> | null };

// The provider runs hooks outside the plugin process. Keep the hook self-contained
// so a managed update never leaves an absolute path to a removed checkout.
function enforceDispatch(
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
  parse: typeof parseShellCommands,
): void {
  const deny = () => process.stdout.write(JSON.stringify({
    decision: "deny",
    reason: "This scheduled run handles reports and dispatch. Hand repository work and PR waits to the project owner in a separate workspace. End this turn after handoff. If unavailable, report the blocker here.",
  }));
  let input: { toolCall: ToolCall; cwd?: string };
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    deny();
    return;
  }
  if (typeof input?.toolCall?.name !== "string") {
    deny();
    return;
  }
  const { toolCall, cwd } = input;
  const { name } = toolCall;
  const args = toolCall.args ?? {};
  const inRepository = (file: string): boolean => {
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
          if (++hops > 40) return true;
          const link = fs.readlinkSync(next);
          if (path.isAbsolute(link)) dir = path.parse(link).root;
          parts.push(...link.split(path.sep).reverse());
        } else {
          dir = next;
        }
      }
      for (;;) {
        if (fs.existsSync(path.join(dir, ".git"))) return true;
        if (dir === path.dirname(dir)) return false;
        dir = path.dirname(dir);
      }
    } catch {
      return true;
    }
  };

  const deliveryCommand = (command: string): boolean => {
    // Quoted report bodies may contain literal examples of delivery commands.
    const lines = command.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const doc = lines[i].match(/(?:^|[ \t])<<(-?)[ \t]*(['"])(\w+)\2(?=[ \t]|$)/);
      if (!doc) continue;
      let end = i + 1;
      while (end < lines.length && (doc[1] ? lines[end].replace(/^\t+/, "") : lines[end]) !== doc[3]) end++;
      if (end < lines.length) {
        lines.fill("", i + 1, end + 1);
        i = end;
      }
    }
    const commands = parse(lines.join("\n"), true);
    if (!commands) return true;
    for (const command of commands) {
      if (!command) return true;
      const exe = path.basename(command.exe);
      const words = command.args;
      // Redelegating evaluation also accepts scripts via stdin, pipelines and here-documents.
      if (/^(?:ba|da|z|k|fi|a|tc|c)?sh$/.test(exe) ||
          ["eval", "exec", "source", ".", "builtin", "xargs"].includes(exe)) return true;
      if (exe !== "git" && exe !== "gh") continue;
      const positional = (index: number): number => {
        while (words[index]?.startsWith("-")) {
          index += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env|-R|--repo|--hostname)$/.test(words[index]) ? 2 : 1;
        }
        return index;
      };
      const actionIndex = positional(0);
      const action = words[actionIndex];
      const subIndex = positional(actionIndex + 1);
      const sub = words[subIndex];
      if (action?.includes("$") || (["worktree", "pr", "run"].includes(action) && sub?.includes("$"))) return true;
      if (exe === "git") {
        if (["add", "commit", "push", "merge", "rebase", "cherry-pick"].includes(action) ||
          (action === "worktree" && sub === "add")) return true;
      } else if (action === "run" && sub === "watch") return true;
      else if (action === "pr") {
        if (["create", "edit", "merge", "close", "ready", "reopen", "review"].includes(sub)) return true;
        if (sub === "checks") {
          for (let k = subIndex + 1; k < words.length; k++) {
            if (/^(?:--watch(?:=true)?|-w)$/.test(words[k])) return true;
          }
        }
      }
    }
    return false;
  };

  const target = args.TargetFile ?? args.Path ?? args.FilePath;
  const blocked =
    (name === "run_command" && typeof args.CommandLine === "string" && deliveryCommand(args.CommandLine)) ||
    ((name === "edit_file" || name === "write_file") && typeof target === "string" && inRepository(target)) ||
    name === "mcp_paseo_subscribe_change_request" || name === "paseo.subscribe_change_request" ||
    (name === "call_mcp_tool" && args.ServerName === "paseo" && args.ToolName === "subscribe_change_request");
  if (blocked) deny();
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
