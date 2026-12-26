import { describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  AccountLoginManager,
  buildFallbackCommand,
  classifySanitizedLoginFailure,
  extractCodexDeviceCode,
  extractVerificationUrl,
  sanitizeSubmittedAuthCode,
  stripAnsiEscapes,
  validateOAuthUrl,
} from "./account-login";
import {
  inspectClaudeIsolatedHome,
  inspectCodexIsolatedHome,
} from "./engine-profile-probes";
import { verifyExistingPrivateDirNoSymlink } from "./isolated-home-guard";

class FakeChildProcess extends EventEmitter {
  pid = 99999;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  writtenStdin = "";
  killSignals: string[] = [];

  constructor() {
    super();
    this.stdin.on("data", (chunk) => {
      this.writtenStdin += chunk.toString("utf8");
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.exitCode === null) {
      this.exitCode = 143;
      this.signalCode = signal;
      this.emit("exit", 143, signal);
      this.emit("close", 143, signal);
    }
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

describe("in-plugin login URL, code, failure, and fallback helpers (M1/M2/M3)", () => {
  it("strips ANSI escapes, enforces OAuth origin allowlist, and waits for complete lines (M2)", () => {
    // Half-chunk URL without trailing newline is NOT cached prematurely.
    expect(extractVerificationUrl("codex", "https://auth.openai.com/codex/dev")).toBeNull();
    expect(extractCodexDeviceCode("33DK-HOZ")).toBeNull();

    const ansiCodex =
      "\u001b[36mhttps://auth.openai.com/codex/device\u001b[0m\n\n   \u001b[1m33DK-HOZ4P\u001b[0m\n";
    expect(stripAnsiEscapes(ansiCodex)).toContain("33DK-HOZ4P");
    expect(extractVerificationUrl("codex", ansiCodex)).toBe("https://auth.openai.com/codex/device");
    expect(extractCodexDeviceCode(ansiCodex)).toBe("33DK-HOZ4P");

    expect(validateOAuthUrl("codex", "https://evil.example/codex/device")).toBeNull();
    expect(validateOAuthUrl("codex", "http://auth.openai.com/codex/device")).toBeNull();
    expect(validateOAuthUrl("better-paseo-antigravity", "https://auth.openai.com/x")).toBeNull();
    expect(
      validateOAuthUrl(
        "better-paseo-antigravity",
        "https://accounts.google.com/o/oauth2/auth?client_id=abc",
      ),
    ).toBe("https://accounts.google.com/o/oauth2/auth?client_id=abc");
    expect(validateOAuthUrl("claude", "https://claude.ai/oauth/authorize?code=1")).toBe(
      "https://claude.ai/oauth/authorize?code=1",
    );
    expect(extractCodexDeviceCode("Enter this one-time code:\nSIGN-IN\n")).toBeNull();
  });

  it("formats fallback commands with double-quoted $HOME instead of single-quoted ~ (M1)", () => {
    const cmd = buildFallbackCommand("codex", "/Users/alice/.ai-accounts/codex/work", "/Users/alice");
    expect(cmd).toBe('CODEX_HOME="$HOME/.ai-accounts/codex/work" codex login --device-auth');
    expect(cmd).not.toContain("'~");
  });

  it("does not misclassify Codex prompt 'cancel' prose as user cancellation on network error (M3)", () => {
    const codexStdout =
      "1. Open https://auth.openai.com/codex/device\nContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\n";
    const msg = classifySanitizedLoginFailure("Error: ECONNREFUSED", codexStdout, 1);
    expect(msg).toContain("网络");
    expect(msg).not.toContain("取消");
  });

  it("strips newlines/control chars when sanitizing submitted auth codes", () => {
    expect(sanitizeSubmittedAuthCode("  abc123\r\nmalicious  ")).toBe("abc123malicious");
    expect(() => sanitizeSubmittedAuthCode("   \n\r  ")).toThrow("授权码为空");
  });
});

describe("H4 & H7 credential file boundaries and Claude .claude.json safety", () => {
  it("rejects 0755 private dirs, credential symlinks, and stray .claude.json files", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-login-h4-"));
    const outside = await mkdtemp(join(tmpdir(), "sr-login-outside-"));
    try {
      const looseDir = join(fakeHome, ".ai-accounts", "codex", "loose");
      await mkdir(looseDir, { recursive: true });
      await chmod(looseDir, 0o755);
      if (process.platform !== "win32") {
        expect(await verifyExistingPrivateDirNoSymlink(looseDir, fakeHome)).toBe(false);
      }

      const tightCodex = join(fakeHome, ".ai-accounts", "codex", "tight");
      await mkdir(tightCodex, { recursive: true, mode: 0o700 });
      await chmod(tightCodex, 0o700);
      expect(await verifyExistingPrivateDirNoSymlink(tightCodex, fakeHome)).toBe(true);

      // Symlinked auth.json pointing outside must be rejected (H4).
      const outsideAuth = join(outside, "auth.json");
      await writeFile(outsideAuth, JSON.stringify({ tokens: { access: "x" } }), "utf8");
      await symlink(outsideAuth, join(tightCodex, "auth.json"));
      expect(
        (await inspectCodexIsolatedHome(tightCodex, { homeOverride: fakeHome })).authStatus,
      ).toBe("unauthenticated");

      // Stray `.claude.json` created by a failed Claude login must NOT mark slot authenticated (H7).
      const tightClaude = join(fakeHome, ".ai-accounts", "claude", "tight");
      await mkdir(tightClaude, { recursive: true, mode: 0o700 });
      await chmod(tightClaude, 0o700);
      await writeFile(join(tightClaude, ".claude.json"), '{"installMethod":"native"}', "utf8");
      const strayClaude = await inspectClaudeIsolatedHome(tightClaude, { homeOverride: fakeHome });
      expect(strayClaude.authStatus).not.toBe("authenticated");
      expect(strayClaude.authStatus).toBe(process.platform === "darwin" ? "unknown" : "unauthenticated");

      // Symlinked .credentials.json must also be rejected (H4).
      const outsideCreds = join(outside, ".credentials.json");
      await writeFile(outsideCreds, '{"claudeAiOauth":{"accessToken":"tok"}}', "utf8");
      await symlink(outsideCreds, join(tightClaude, ".credentials.json"));
      const linkedClaude = await inspectClaudeIsolatedHome(tightClaude, { homeOverride: fakeHome });
      expect(linkedClaude.authStatus).toBe("unauthenticated");
      expect(linkedClaude.unsafePath).toBe(true);
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("AccountLoginManager lifecycle, races, reaping, and error paths (H2/H3/H5/H6/H7/M4/M6)", () => {
  it("runs Codex device-auth with chunked output, strips conflicting env (H6), and refreshes on verified success", async () => {
    const fakeChild = new FakeChildProcess();
    let capturedEnv: Record<string, string> = {};
    const succeededProviders: string[] = [];

    const mgr = new AccountLoginManager({
      startupTimeoutMs: 500,
      onLoginSucceeded: (id) => succeededProviders.push(id),
      resolveTarget: async () => ({
        providerId: "codex-work",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/work",
        label: "Codex · work",
      }),
      spawnCli: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        // Split URL and code across multiple chunks (M2)
        setTimeout(() => {
          fakeChild.stdout.write("1. Open https://auth.openai.com/codex/dev");
        }, 5);
        setTimeout(() => {
          fakeChild.stdout.write("ice\n\n2. Enter code\n   7AB9-");
        }, 12);
        setTimeout(() => {
          fakeChild.stdout.write("KLM2Q\n");
        }, 20);
        return fakeChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "work@example.com" }),
    });

    const started = await mgr.start("codex-work");
    expect(capturedEnv.CODEX_HOME).toBe("/Users/example/.ai-accounts/codex/work");
    expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(started.status).toBe("awaiting_user");
    expect(started.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(started.userCode).toBe("7AB9-KLM2Q");

    await expect(mgr.submit(started.sessionId, "1234")).rejects.toThrow("无需回传授权码");

    fakeChild.finish(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(mgr.getStatus(started.sessionId).status).toBe("succeeded");
    expect(succeededProviders).toEqual(["codex-work"]);
    mgr.dispose();
  });

  it("blocks dispose-during-resolve and out-of-order start races (H2)", async () => {
    let spawned = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });

    let call = 0;
    const mgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      resolveTarget: async () => {
        const myCall = ++call;
        if (myCall === 1) await firstGate;
        else await secondGate;
        return {
          providerId: "claude-work",
          family: "claude",
          isolatedHome: "/Users/example/.ai-accounts/claude/work",
          label: "Claude · work",
        };
      },
      spawnCli: (_cmd, _args, opts) => {
        expect(opts.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
        expect(opts.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN).toBeUndefined();
        spawned += 1;
        const c = new FakeChildProcess();
        setTimeout(() => c.stdout.write("https://claude.ai/oauth/authorize?s=ok\n"), 5);
        return c as unknown as ChildProcess;
      },
    });

    const p1 = mgr.start("claude-work");
    const p2 = mgr.start("claude-work");
    // Second finishes BEFORE first; first must be rejected without spawning or clobbering second!
    releaseSecond();
    const s2 = await p2;
    expect(s2.status).toBe("awaiting_user");
    releaseFirst();
    await expect(p1).rejects.toThrow("取代");
    expect(spawned).toBe(1);
    expect(mgr.getStatus(s2.sessionId).status).toBe("awaiting_user");
    mgr.dispose();
  });

  it("escalates SIGKILL on a real SIGTERM-ignoring subprocess on cancel & aborts verification (H3)", async () => {
    let realChild: ChildProcess | null = null;
    const mgr = new AccountLoginManager({
      startupTimeoutMs: 1_500,
      killGraceMs: 120,
      resolveTarget: async () => ({
        providerId: "codex-stubborn",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/stubborn",
        label: "Codex · stubborn",
      }),
      spawnCli: (_cmd, _args, opts) => {
        realChild = spawn(
          process.execPath,
          [
            "-e",
            `process.on("SIGTERM", () => {}); console.log("https://auth.openai.com/codex/device\\n33DK-HOZ4P"); setInterval(() => {}, 1000);`,
          ],
          { detached: opts.detached, stdio: ["pipe", "pipe", "pipe"] },
        );
        return realChild;
      },
    });

    const started = await mgr.start("codex-stubborn");
    expect(started.status).toBe("awaiting_user");
    expect(realChild).not.toBeNull();
    const exitPromise = new Promise<NodeJS.Signals | null>((resolve) => {
      realChild!.once("exit", (_code, signal) => resolve(signal));
    });

    mgr.cancel(started.sessionId);
    expect(mgr.getStatus(started.sessionId).status).toBe("canceled");
    const exitSignal = await exitPromise;
    expect(exitSignal).toBe("SIGKILL");
    mgr.dispose();
  });

  it("passes AbortSignal to verifyPostLogin and refuses submit on closed stdin (H3/M4/M6)", async () => {
    let signalAborted = false;
    let releaseVerify!: () => void;
    const fakeChild = new FakeChildProcess();

    const mgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      resolveTarget: async (id) => ({
        providerId: id,
        family: "better-paseo-antigravity",
        isolatedHome: `/Users/example/.ai-accounts/antigravity/${id}`,
        label: id,
      }),
      spawnCli: (cmd) => {
        if (cmd === "agy") {
          setTimeout(() => {
            fakeChild.stdout.write("https://accounts.google.com/o/oauth2/auth?state=1\n");
          }, 5);
          return fakeChild as unknown as ChildProcess;
        }
        throw new Error("unexpected");
      },
      verifyPostLogin: async (_target, signal) => {
        signal.addEventListener("abort", () => {
          signalAborted = true;
        });
        await new Promise<void>((r) => {
          releaseVerify = r;
        });
        return { ok: true, accountLabel: "late@example.com" };
      },
    });

    const started = await mgr.start("slot-a");
    // Destroy stdin to simulate broken pipe (M4)
    fakeChild.stdin.end();
    await expect(mgr.submit(started.sessionId, "code123")).rejects.toThrow(/无法提交|未在等待|已结束/);

    // Start verification, then cancel mid-verify -> signal MUST abort (H3)
    fakeChild.finish(0);
    await new Promise((r) => setTimeout(r, 15));
    expect(mgr.getStatus(started.sessionId).status).toBe("verifying");
    mgr.cancel(started.sessionId);
    expect(signalAborted).toBe(true);
    releaseVerify();
    await new Promise((r) => setTimeout(r, 15));
    expect(mgr.getStatus(started.sessionId).status).toBe("canceled");
    mgr.dispose();

    // Synchronous spawn throw must NOT leak concurrency slots (M6)
    const errMgr = new AccountLoginManager({
      startupTimeoutMs: 100,
      resolveTarget: async (id) => ({
        providerId: id,
        family: "codex",
        isolatedHome: `/Users/example/.ai-accounts/codex/${id}`,
        label: id,
      }),
      spawnCli: () => {
        const err = new Error("spawn ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    for (let i = 1; i <= 5; i += 1) {
      const res = await errMgr.start(`broken-${i}`);
      expect(res.status).toBe("failed");
    }
    errMgr.dispose();
  });

  it("awaits async onLoginSucceeded cache refresh before transitioning to succeeded (bounded by timeout)", async () => {
    let cacheRefreshed = false;
    let releaseRefresh!: () => void;
    const fakeChild = new FakeChildProcess();

    const mgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 500,
      resolveTarget: async () => ({
        providerId: "codex-work",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/work",
        label: "Codex · work",
      }),
      spawnCli: () => {
        setTimeout(() => {
          fakeChild.stdout.write("https://auth.openai.com/codex/device\nABCD-12345\n");
        }, 5);
        return fakeChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "alice@example.com" }),
      onLoginSucceeded: async () => {
        await new Promise<void>((r) => {
          releaseRefresh = r;
        });
        cacheRefreshed = true;
      },
    });

    const started = await mgr.start("codex-work");
    expect(started.status).toBe("awaiting_user");
    fakeChild.finish(0);
    await new Promise((r) => setTimeout(r, 20));
    // Still verifying while post-login cache/quota refresh is running.
    expect(mgr.getStatus(started.sessionId).status).toBe("verifying");
    expect(cacheRefreshed).toBe(false);

    releaseRefresh();
    await new Promise((r) => setTimeout(r, 20));
    const done = mgr.getStatus(started.sessionId);
    expect(done.status).toBe("succeeded");
    expect(cacheRefreshed).toBe(true);
    expect(done.accountLabel).toBe("alice@example.com");
    mgr.dispose();

    // Even if post-login refresh stalls beyond the wait cap, login still completes cleanly.
    const slowChild = new FakeChildProcess();
    const slowMgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 40,
      resolveTarget: async () => ({
        providerId: "codex-slow",
        family: "codex",
        isolatedHome: "/Users/example/.ai-accounts/codex/slow",
        label: "Codex · slow",
      }),
      spawnCli: () => {
        setTimeout(() => {
          slowChild.stdout.write("https://auth.openai.com/codex/device\nEFGH-67890\n");
        }, 5);
        return slowChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "slow@example.com" }),
      onLoginSucceeded: () => new Promise<void>(() => {}),
    });
    const slowStarted = await slowMgr.start("codex-slow");
    slowChild.finish(0);
    await new Promise((r) => setTimeout(r, 90));
    expect(slowMgr.getStatus(slowStarted.sessionId).status).toBe("succeeded");
    slowMgr.dispose();
  });

  it("CL-13: isolates late timed-out post-login refresh across sessions and awaits replaced child reaping before spawning", async () => {
    let releaseFirstRefresh!: () => void;
    let firstRefreshIsCurrent: (() => boolean) | undefined;
    const lateEvents: string[] = [];
    const spawnOrder: string[] = [];
    let firstChildExited = false;

    let sessionNum = 0;
    const fake1 = new FakeChildProcess();
    const fake2 = new FakeChildProcess();

    const mgr = new AccountLoginManager({
      startupTimeoutMs: 300,
      postLoginRefreshWaitMs: 15,
      onLifecycleEvent: (ev) => lateEvents.push(ev),
      resolveTarget: async () => ({
        providerId: "codex-work",
        family: "codex",
        isolatedHome: "/tmp/example-home/.ai-accounts/codex/work",
        label: "Codex · work",
      }),
      spawnCli: () => {
        sessionNum += 1;
        const c = sessionNum === 1 ? fake1 : fake2;
        setTimeout(() => {
          c.stdout.write(`https://auth.openai.com/codex/device\nAAAA-1111${sessionNum}\n`);
        }, 5);
        return c as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: `user${sessionNum}@example.com` }),
      onLoginSucceeded: async (_id, _verified, ctx) => {
        if (sessionNum === 1) {
          firstRefreshIsCurrent = ctx?.isCurrent;
          await new Promise<void>((r) => {
            releaseFirstRefresh = r;
          });
          return { ok: false, refreshedUsage: false, error: "late_fail" };
        }
        return { ok: true, refreshedUsage: true };
      },
    });

    const s1 = await mgr.start("codex-work");
    fake1.finish(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(mgr.getStatus(s1.sessionId).status).toBe("succeeded");
    expect(mgr.getStatus(s1.sessionId).refreshState).toBe("timed_out");

    // Start session 2 while session 1's background refresh is still pending.
    const s2 = await mgr.start("codex-work");
    expect(s2.status).toBe("awaiting_user");
    lateEvents.length = 0;

    // Now release session 1's late failing refresh: must NOT emit login_refresh_degraded or pollute session 2.
    expect(firstRefreshIsCurrent?.()).toBe(false);
    releaseFirstRefresh();
    await new Promise((r) => setTimeout(r, 30));
    expect(lateEvents).toEqual([]);
    expect(mgr.getLatestRefreshState("codex-work")).toBeNull();
    mgr.dispose();

    // Replacing an active stubborn child must await its exit before spawning the replacement child.
    let spawnCount = 0;
    const replaceMgr = new AccountLoginManager({
      startupTimeoutMs: 1_500,
      killGraceMs: 120,
      resolveTarget: async () => ({
        providerId: "codex-reap",
        family: "codex",
        isolatedHome: "/tmp/example-home/.ai-accounts/codex/reap",
        label: "Codex · reap",
      }),
      spawnCli: (_cmd, _args, opts) => {
        spawnCount += 1;
        if (spawnCount === 1) {
          spawnOrder.push("spawn-1");
          const c = spawn(
            process.execPath,
            [
              "-e",
              `process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 60); }); console.log("https://auth.openai.com/codex/device\\n1111-AAAAA"); setInterval(() => {}, 1000);`,
            ],
            { detached: opts.detached, stdio: ["pipe", "pipe", "pipe"] },
          );
          c.once("exit", () => {
            firstChildExited = true;
            spawnOrder.push("exit-1");
          });
          return c;
        }
        spawnOrder.push(firstChildExited ? "spawn-2-after-exit-1" : "spawn-2-BEFORE-exit-1");
        const c2 = new FakeChildProcess();
        setTimeout(() => c2.stdout.write("https://auth.openai.com/codex/device\n2222-BBBBB\n"), 5);
        return c2 as unknown as ChildProcess;
      },
    });
    await replaceMgr.start("codex-reap");
    await replaceMgr.start("codex-reap");
    expect(spawnOrder).toEqual(["spawn-1", "exit-1", "spawn-2-after-exit-1"]);
    replaceMgr.dispose();

    // A child that survives past reap timeout (including startup timeout) must stay tracked and keep
    // blocking subsequent starts and provider mutations until it actually exits.
    const stuckChild = new FakeChildProcess();
    stuckChild.kill = () => true;
    let stuckSpawns = 0;
    const stuckMgr = new AccountLoginManager({
      startupTimeoutMs: 25,
      killGraceMs: 25,
      resolveTarget: async () => ({
        providerId: "codex-stuck",
        family: "codex",
        isolatedHome: "/tmp/example-home/.ai-accounts/codex/stuck",
        label: "Codex · stuck",
      }),
      spawnCli: () => {
        stuckSpawns += 1;
        return stuckSpawns === 1
          ? (stuckChild as unknown as ChildProcess)
          : (new FakeChildProcess() as unknown as ChildProcess);
      },
    });
    const timedOut = await stuckMgr.start("codex-stuck");
    expect(timedOut.status).toBe("failed");
    await expect(stuckMgr.start("codex-stuck")).rejects.toThrow(/未能及时退出/);
    await expect(stuckMgr.cancelAndWaitForProvider("codex-stuck")).rejects.toThrow(/未能及时退出/);
    expect(stuckSpawns).toBe(1);
    stuckChild.finish(1);
    await stuckMgr.cancelAndWaitForProvider("codex-stuck");
    stuckMgr.dispose();
  });
});
