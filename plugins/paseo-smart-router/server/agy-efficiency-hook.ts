export const AGY_EFFICIENCY_HOOK_KEY = "paseo-smart-router-efficiency";
export const AGY_EFFICIENCY_SENTINEL_DIRNAME = "agy-efficiency.d";

type HookEvent = "PreToolUse" | "PreInvocation";
type Call = { name?: string; args?: { Action?: string } };
type Step = {
  type: string;
  status?: string;
  created_at?: string;
  error?: string;
  content?: string;
  tool_calls?: Call[];
};

// Antigravity runs this function outside the plugin bundle. Keep its dependencies explicit.
function runEfficiencyHook(fs: typeof import("node:fs"), event: HookEvent, markerDir: string): void {
  const polling = event === "PreToolUse";

  function* recentSteps(path: string): Generator<Step> {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const file = fs.fstatSync(fd);
      if (!file.isFile()) return;
      // A poll can follow a large tool wave. Only the per-invocation advisory needs a short tail.
      const floor = polling ? 0 : Math.max(0, file.size - 512 * 1024);
      const fragments: Buffer[] = [];
      for (let end = file.size; end > floor;) {
        const length = Math.min(64 * 1024, end - floor);
        end -= length;
        const chunk = Buffer.allocUnsafe(length);
        if (fs.readSync(fd, chunk, 0, length, end) !== length) return;
        // Join fragments before decoding so a split UTF-8 sequence stays intact.
        const first = end === 0 ? 0 : chunk.indexOf(10) + 1;
        fragments.push(chunk.subarray(first));
        if (end > 0 && first === 0) continue;
        const bytes = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments.reverse());
        fragments.length = 0;
        if (first > 1) fragments.push(chunk.subarray(0, first - 1));
        const lines = bytes.toString("utf8").split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].trim()) continue;
          const step: Step = JSON.parse(lines[i]);
          if (typeof step?.type !== "string") return;
          if (step.type === "USER_INPUT") return;
          if (step.type === "PLANNER_RESPONSE" && step.tool_calls != null && !Array.isArray(step.tool_calls)) return;
          yield step;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  function batchAdvisory(steps: Iterable<Step>) {
    const tag = "[SR:BATCH_ADVISORY]";
    let streak = 0;
    for (const step of steps) {
      if (step.type === "CHECKPOINT" || (step.type === "SYSTEM_MESSAGE" && step.content?.includes(tag))) return;
      if (step.type !== "PLANNER_RESPONSE") continue;
      if (step.tool_calls?.length !== 1 || step.tool_calls[0].name !== "run_command") return;
      if (++streak < 3) continue;
      const message = tag + " Batch independent shell commands and read checks with `&&` or `;`, or use parallel tool calls. Keep dependent steps in order.";
      return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
    }
  }

  function pollDecision(steps: Iterable<Step>) {
    const results: Step[] = [];
    for (const step of steps) {
      // Planner status can already be DONE before the tools run. Match each
      // GENERIC to its call in that wave, never to a pending call in the next.
      if (step.type === "GENERIC") results.push(step);
      if (step.type !== "PLANNER_RESPONSE") continue;
      const calls = step.tool_calls ?? [];
      if (results.length > calls.length) return;
      results.reverse();
      for (let i = results.length - 1; i >= 0; i--) {
        const call = calls[i];
        const list = call.name === "manage_subagents" && call.args?.Action === "list";
        if (!list && call.name !== "invoke_subagent") continue;
        const result = results[i];
        if (result.status !== "DONE" && !(list && result.status === "ERROR" && result.error)) continue;
        if (result.error && /denied|\[SR:SUBAGENT_POLL_DEBOUNCE\]/i.test(result.error)) continue;
        const timestamp = result.created_at ?? step.created_at;
        if (typeof timestamp !== "string") return;
        const elapsed = Date.now() - Date.parse(timestamp);
        if (!(elapsed >= 0 && elapsed < 120_000)) return;
        const seconds = Math.ceil((120_000 - elapsed) / 1000);
        return {
          decision: "deny",
          reason: `[SR:SUBAGENT_POLL_DEBOUNCE] ${seconds} second${seconds === 1 ? "" : "s"} remaining. ` +
            "End your turn to receive subagent callbacks instead of polling.",
        };
      }
      results.length = 0;
    }
  }

  try {
    const input: { toolCall?: Call; transcriptPath?: string; invocationNum?: number } =
      JSON.parse(fs.readFileSync(0, "utf8"));
    if (polling) {
      if (input.toolCall?.name !== "manage_subagents" || input.toolCall.args?.Action !== "list") return;
    } else if (!Number.isInteger(input.invocationNum) || (input.invocationNum ?? 0) < 3) return;
    if (typeof input.transcriptPath !== "string" || !input.transcriptPath) return;

    // A crashed daemon can leave a marker behind until the next sync.
    const active = fs.readdirSync(markerDir, { withFileTypes: true }).some(entry => {
      const match = /^pid-([1-9]\d*)-[0-9a-f]+\.enabled$/.exec(entry.name);
      if (!match || !entry.isFile()) return false;
      try {
        return process.kill(Number(match[1]), 0);
      } catch {
        return false;
      }
    });
    if (!active) return;

    const steps = recentSteps(input.transcriptPath);
    const output = polling ? pollDecision(steps) : batchAdvisory(steps);
    if (output) process.stdout.write(JSON.stringify(output));
  } catch {
    // Partial transcripts, missing markers and malformed payloads must never block a tool or a turn.
  }
}

function handler(event: HookEvent) {
  const program = `(${runEfficiencyHook.toString()})(require("node:fs"),"${event}",process.argv[1])`;
  const command =
    'h="${PASEO_HOME:-${HOME:+${HOME}/.paseo}}"; ' +
    `d="$h/plugin-data/paseo-smart-router/${AGY_EFFICIENCY_SENTINEL_DIRNAME}"; ` +
    'if [ -n "${PASEO_AGENT_ID:-}" ] && [ -n "$h" ]; then ' +
    'for f in "$d"/pid-*.enabled; do [ -f "$f" ] || continue; ' +
    `exec node -e '${program.replaceAll("'", "'\\''")}' -- "$d"; done; fi; cat >/dev/null`;
  return { type: "command", command, timeout: 5 } as const;
}

export const AGY_EFFICIENCY_HOOK_ENTRY = {
  PreToolUse: [{ matcher: "^manage_subagents$", hooks: [handler("PreToolUse")] }],
  PreInvocation: [handler("PreInvocation")],
} as const;
