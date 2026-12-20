import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

export function createGuard() {
  const prompts = new Map();
  return {
    incoming(line) {
      const frame = parse(line);
      const params = frame?.params;
      if (typeof params?.sessionId !== "string" || !params.sessionId) return line;
      if (frame.method === "session/prompt" && frame.id != null) {
        prompts.set(frame.id, { sessionId: params.sessionId, commands: new Map() });
      }
      // Native conversations retain the original prefix, including the daemon's own instructions.
      if (frame.method !== "session/load") return line;
      const vendor = params._meta?.antigravity;
      if (typeof vendor?.systemPrompt?.append !== "string") return line;
      delete vendor.systemPrompt.append;
      if (!Object.keys(vendor.systemPrompt).length) delete vendor.systemPrompt;
      if (!Object.keys(vendor).length) delete params._meta.antigravity;
      if (!Object.keys(params._meta).length) delete params._meta;
      return JSON.stringify(frame);
    },
    outgoing(line) {
      if (!prompts.size) return [line];
      const frame = parse(line);
      if (frame?.method === "session/update") {
        const update = frame.params?.update;
        const id = update?.toolCallId;
        if (typeof id !== "string" || !["tool_call", "tool_call_update"].includes(update.sessionUpdate)) return [line];
        for (const { sessionId, commands } of prompts.values()) {
          if (sessionId !== frame.params.sessionId) continue;
          const previous = commands.get(id);
          if (update.name !== "run_command" && (update.name || !previous)) continue;
          const status = update.status ?? previous?.status;
          const input = update.rawInput ?? previous?.input;
          if (status === "completed" || status === "failed" || input?.IsDaemon === true) commands.delete(id);
          else if (typeof input?.CommandLine === "string") commands.set(id, { status, input });
        }
        return [line];
      }
      if (frame?.method || frame?.id == null || (!frame.result && !frame.error)) return [line];
      const prompt = prompts.get(frame.id);
      if (!prompt) return [line];
      prompts.delete(frame.id);
      if (frame.error || frame.result?.stopReason !== "end_turn") return [line];

      // agy reports the pre-hook arguments. Only a real end_turn proves it released the wire.
      // Correct the input before the SDK evaluates deferred tools. Never synthesize completion.
      const updates = [];
      for (const [toolCallId, { status, input }] of prompt.commands) {
        if (status !== "in_progress") continue;
        updates.push(JSON.stringify({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: prompt.sessionId, update: {
            sessionUpdate: "tool_call_update", toolCallId, rawInput: { ...input, IsDaemon: true },
          } },
        }));
      }
      return [...updates, line];
    },
  };
}

async function pump(source, destination, transform) {
  const input = createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of input) {
    for (const next of transform(line)) {
      if (!destination.write(next + "\n")) await once(destination, "drain");
    }
  }
}

function run([command, ...args]) {
  if (!command) return process.exit(1);
  const guard = createGuard();
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, PASEO_AGY_GUARD_ACTIVE: "1" },
  });
  const stop = () => child.kill("SIGTERM");
  const abort = () => { process.exitCode = 1; stop(); };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => child.kill(signal));
  child.on("error", abort);
  child.stdin.on("error", abort);
  process.stdout.on("error", abort);
  const output = pump(child.stdout, process.stdout, guard.outgoing);
  output.catch(abort);
  pump(process.stdin, child.stdin, line => [guard.incoming(line)]).then(() => child.stdin.end(), abort);
  child.once("close", async code => {
    process.stdin.destroy();
    await output.catch(() => { process.exitCode = 1; });
    process.exitCode ??= code ?? 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) run(process.argv.slice(2));
