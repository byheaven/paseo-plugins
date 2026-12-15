import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import {
  AccountLoginManager,
  extractCodexDeviceCode,
  extractVerificationUrl,
  sanitizeSubmittedAuthCode,
  stripAnsiEscapes,
  validateOAuthUrl,
} from "./account-login";

class FakeChildProcess extends EventEmitter {
  pid = 99999;
  exitCode: number | null = null;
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
      this.emit("close", 143);
    }
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("close", code);
  }
}

describe("in-plugin login URL & code parsers", () => {
  it("strips ANSI escapes and enforces strict per-family OAuth origin allowlist", () => {
    const ansiCodex =
      "\u001b[36mhttps://auth.openai.com/codex/device\u001b[0m\n\n   \u001b[1m33DK-HOZ4P\u001b[0m\n";
    expect(stripAnsiEscapes(ansiCodex)).toContain("33DK-HOZ4P");
    expect(extractVerificationUrl("codex", ansiCodex)).toBe("https://auth.openai.com/codex/device");
    expect(extractCodexDeviceCode(ansiCodex)).toBe("33DK-HOZ4P");

    // Reject spoofed/evil domains & non-https URLs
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

    // Reject prose hyphenated words without digits
    expect(extractCodexDeviceCode("Enter this one-time code:\nSIGN-IN\n")).toBeNull();
  });

  it("strips newlines/control chars when sanitizing submitted auth codes", () => {
    expect(sanitizeSubmittedAuthCode("  abc123\r\nmalicious  ")).toBe("abc123malicious");
    expect(() => sanitizeSubmittedAuthCode("   \n\r  ")).toThrow("授权码为空");
  });
});

describe("AccountLoginManager lifecycle across Codex, Antigravity, and Claude", () => {
  it("runs Codex device-auth end-to-end and triggers onLoginSucceeded after post-exit verification", async () => {
    const fakeChild = new FakeChildProcess();
    let capturedCmd = "";
    let capturedArgs: string[] = [];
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
      spawnCli: (cmd, args, opts) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedEnv = opts.env;
        setTimeout(() => {
          fakeChild.stdout.write(
            "1. Open this link\n   https://auth.openai.com/codex/device\n\n2. Enter code\n   7AB9-KLM2Q\n",
          );
        }, 10);
        return fakeChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({ ok: true, accountLabel: "work@example.com" }),
    });

    const started = await mgr.start("codex-work");
    expect(capturedCmd).toBe("codex");
    expect(capturedArgs).toEqual(["login", "--device-auth"]);
    expect(capturedEnv.CODEX_HOME).toBe("/Users/example/.ai-accounts/codex/work");
    expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(started.status).toBe("awaiting_user");
    expect(started.flow).toBe("device_code");
    expect(started.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(started.userCode).toBe("7AB9-KLM2Q");

    // Device code flow rejects manual code submit
    expect(() => mgr.submit(started.sessionId, "1234")).toThrow("无需回传授权码");

    fakeChild.finish(0);
    await new Promise((r) => setTimeout(r, 20));

    const done = mgr.getStatus(started.sessionId);
    expect(done.status).toBe("succeeded");
    expect(done.accountLabel).toBe("work@example.com");
    expect(succeededProviders).toEqual(["codex-work"]);
    mgr.dispose();
  });

  it("runs Antigravity --no-browser with isolated env, pipes code to stdin, and fails closed if isolated token missing", async () => {
    const fakeChild = new FakeChildProcess();
    let capturedEnv: Record<string, string> = {};

    const mgr = new AccountLoginManager({
      startupTimeoutMs: 500,
      resolveTarget: async () => ({
        providerId: "better-paseo-antigravity-work",
        family: "better-paseo-antigravity",
        isolatedHome: "/Users/example/.ai-accounts/antigravity/work",
        label: "Antigravity · work",
      }),
      spawnCli: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        setTimeout(() => {
          fakeChild.stdout.write(
            "Open this URL:\n  https://accounts.google.com/o/oauth2/auth?state=xyz\nPaste code:\n",
          );
        }, 10);
        return fakeChild as unknown as ChildProcess;
      },
      verifyPostLogin: async () => ({
        ok: false,
        accountLabel: null,
        error: "未在隔离目录检测到 Antigravity 文件凭据",
      }),
    });

    const started = await mgr.start("better-paseo-antigravity-work");
    expect(capturedEnv.HOME).toBe("/Users/example/.ai-accounts/antigravity/work");
    expect(capturedEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    expect(capturedEnv.AGY_ADC_AUTH).toBeUndefined();
    expect(started.status).toBe("awaiting_user");
    expect(started.flow).toBe("url_and_code");
    expect(started.verificationUrl).toBe("https://accounts.google.com/o/oauth2/auth?state=xyz");

    const submitted = mgr.submit(started.sessionId, "4/0A-auth-code\n");
    expect(submitted.status).toBe("verifying");
    expect(fakeChild.writtenStdin).toBe("4/0A-auth-code\n");

    fakeChild.finish(0);
    await new Promise((r) => setTimeout(r, 20));
    const finalState = mgr.getStatus(started.sessionId);
    expect(finalState.status).toBe("failed");
    expect(finalState.message).toContain("未在隔离目录检测到");
    mgr.dispose();
  });

  it("fails startup cleanly when CLI emits only spoofed URL, and cancels child cleanly on cancel/dispose", async () => {
    const fakeChild = new FakeChildProcess();
    const mgr = new AccountLoginManager({
      startupTimeoutMs: 60,
      resolveTarget: async () => ({
        providerId: "claude-work",
        family: "claude",
        isolatedHome: "/Users/example/.ai-accounts/claude/work",
        label: "Claude · work",
      }),
      spawnCli: () => {
        setTimeout(() => {
          fakeChild.stdout.write("Visit https://evil.phishing.example/oauth\n");
        }, 5);
        return fakeChild as unknown as ChildProcess;
      },
    });

    const res = await mgr.start("claude-work");
    expect(res.status).toBe("failed");
    expect(res.verificationUrl).toBeNull();
    expect(fakeChild.killed).toBe(true);
    mgr.dispose();
  });
});
