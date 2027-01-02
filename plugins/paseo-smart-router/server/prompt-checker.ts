import { spawn, type ChildProcessByStdio } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { RoutingPolicyConfig } from "../shared/settings";
import { resolvePaseoHome } from "./paths";

// A settings RPC can enable a locally installed checker, never select a program or its arguments.
const absolutePath = z.string().refine(isAbsolute);
const localConfig = z.object({
  command: z.tuple([absolutePath]).rest(z.string()),
  allowedRoots: z.array(absolutePath).min(1),
  skipPaths: z.array(absolutePath).min(1),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type CheckerConfig = z.infer<typeof localConfig>;

const reply = z.object({
  id: z.string(),
  status: z.enum(["ok", "invalid", "timeout", "network_error", "skipped_budget", "skipped_sensitive_workspace",
    "blocked_free_tier", "unverified_usage", "http_error", "parse_error", "skipped", "error"]),
  probs: z.record(z.string(), z.number().min(0).max(1)).optional(),
});
type Answer = Pick<z.infer<typeof reply>, "status" | "probs">;
type Process = ChildProcessByStdio<Writable, Readable, null>;

// A configured exclusion may not exist yet under a symlinked workspace root.
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
    return join(await canonical(parent), basename(path));
  }
}

async function privateConfig(home: string) {
  const path = join(home, "plugin-settings", "paseo-smart-router", "prompt-guard.json");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
    const config = localConfig.parse(JSON.parse(await file.readFile("utf8")));
    const allowedRoots = await Promise.all(config.allowedRoots.map(canonical));
    const skipPaths = [...config.skipPaths, ...await Promise.all(config.skipPaths.map(canonical))];
    return { ...config, allowedRoots, skipPaths };
  } finally {
    await file.close();
  }
}

export interface PromptCheckRequest {
  signal?: AbortSignal;
  id: string;
  deadline: number;
  predicates: string[];
  kind?: string;
  target_text?: string;
  parent_text?: string;
  workspace_path?: string;
  raw_paths?: string[];
  title?: string;
  tags?: string[];
}

export class PromptChecker {
  private process?: Process;
  private pending = new Map<string, (r: Answer) => void>();
  private stateListeners = new Set<() => void>();
  private expiry?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private stalled?: ReturnType<typeof setTimeout>;
  private until = 0;
  private generation = 0;
  private ready = false;
  private config?: CheckerConfig;

  constructor(private readonly home = resolvePaseoHome()) {}

  get active() { return this.until > Date.now(); }
  get local() { return this.active && this.ready ? this.config : undefined; }
  get pendingCount() { return this.pending.size; }
  get configGeneration() { return this.generation; }

  subscribeStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private emitStateChange(): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors from checker lifecycle.
      }
    }
  }

  async sync(policy?: RoutingPolicyConfig["promptGuard"]) {
    const until = policy?.enabled ? Date.parse(policy.expiresAt) : 0;
    if (this.process && this.until === until && this.active) return;
    this.stop();
    if (!(until > Date.now())) return;
    const generation = this.generation;
    const config = await privateConfig(this.home).catch(() => undefined);
    if (!config || generation !== this.generation || Date.parse(config.expiresAt) < until) return;
    const ttl = until - Date.now();
    if (ttl <= 0 || ttl > 2_147_483_647) return;
    this.config = config;
    this.until = until;
    const [file, ...args] = config.command;
    const child = spawn(file, args, {
      stdio: ["pipe", "pipe", "ignore"], cwd: homedir(), shell: false,
      env: { HOME: homedir(), PATH: "/usr/bin:/bin", TMPDIR: process.env.TMPDIR },
    });
    this.process = child;
    const stop = () => {
      if (this.process !== child) return;
      this.stop();
      if (until > Date.now() + 30_000) {
        this.watchdog = setTimeout(() => { void this.sync(policy).catch(() => this.stop()); }, 30_000);
        this.watchdog.unref?.();
      }
    };
    this.watchdog = setTimeout(stop, 20_000);
    this.watchdog.unref?.();
    this.expiry = setTimeout(stop, ttl);
    this.expiry.unref?.();
    child.once("exit", stop);
    child.on("error", stop);
    child.stdin.on("error", stop);
    child.stdout.on("error", stop);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      if (this.process !== child) return;
      try {
        const value = JSON.parse(line);
        if (!this.ready && value?.status === "ready") {
          clearTimeout(this.watchdog);
          this.ready = true;
          this.emitStateChange();
          return;
        }
        const parsed = reply.parse(value);
        clearTimeout(this.stalled);
        this.stalled = undefined;
        this.pending.get(parsed.id)?.(parsed);
      } catch {
        stop();
      }
    });
  }

  check(input: PromptCheckRequest): Promise<Answer> {
    const child = this.process;
    if (!child || !this.local) return Promise.resolve({ status: "skipped" });
    const ms = Math.min(this.until, input.deadline * 1000) - Date.now();
    if (ms <= 0) return Promise.resolve({ status: "timeout" });
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        finish({ status: "timeout" });
        // Give a late ledger settlement a chance to finish, but bound a wedged worker.
        if (this.process === child && !this.stalled) {
          this.stalled = setTimeout(() => child.kill(), 5000);
          this.stalled.unref?.();
        }
      }, ms);
      const { signal, ...payload } = input;
      // Drop a cancelled dispatch from the broker's busy count without stopping the shared adapter.
      const cancel = () => finish({ status: "skipped" });
      const finish = (answer: Answer) => {
        signal?.removeEventListener("abort", cancel);
        clearTimeout(timer);
        this.pending.delete(input.id);
        resolve(answer);
      };
      if (signal?.aborted) return cancel();
      this.pending.set(input.id, finish);
      signal?.addEventListener("abort", cancel, { once: true });
      child.stdin.write(JSON.stringify(payload) + "\n", err => {
        if (err) finish({ status: "error" });
      });
    });
  }

  stop() {
    clearTimeout(this.stalled);
    this.stalled = undefined;
    clearTimeout(this.watchdog);
    this.generation++;
    clearTimeout(this.expiry);
    const wasReady = this.ready || Boolean(this.process);
    this.until = 0;
    this.ready = false;
    const child = this.process;
    this.process = undefined;
    child?.kill();
    for (const finish of this.pending.values()) finish({ status: "skipped" });
    if (wasReady) this.emitStateChange();
  }
}
