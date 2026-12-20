import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

function parse(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// A native session already carries the original system prompt.
export function omitRepeatedPrompt(line) {
  const frame = parse(line);
  if (frame?.method !== "session/load") return line;
  const params = frame.params;
  if (typeof params?.sessionId !== "string" || !params.sessionId) return line;
  const vendor = params._meta?.antigravity;
  if (typeof vendor?.systemPrompt?.append !== "string") return line;
  delete vendor.systemPrompt.append;
  if (!Object.keys(vendor.systemPrompt).length) delete vendor.systemPrompt;
  if (!Object.keys(vendor).length) delete params._meta.antigravity;
  if (!Object.keys(params._meta).length) delete params._meta;
  return JSON.stringify(frame);
}

async function forwardRequests(destination) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!destination.write(omitRepeatedPrompt(line) + "\n")) await once(destination, "drain");
  }
  destination.end();
}

function run([command, ...args]) {
  if (!command) return process.exit(1);
  const child = spawn(command, args, {
    // Paseo needs the original tool intent to track commands beyond ACP end_turn.
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, PASEO_AGY_GUARD_ACTIVE: "1" },
  });
  const stop = () => child.kill("SIGTERM");
  const abort = () => { process.exitCode = 1; stop(); };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.once(signal, () => child.kill(signal));
  child.on("error", abort);
  child.stdin.on("error", abort);
  forwardRequests(child.stdin).catch(abort);
  child.once("close", code => {
    process.stdin.destroy();
    process.exitCode ??= code ?? 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) run(process.argv.slice(2));
