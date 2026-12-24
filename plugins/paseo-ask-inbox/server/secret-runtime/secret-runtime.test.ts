import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { hostSecretRuntimeSnapshotSchema } from "../../shared/secret-request";
import { DEFAULT_ASK_INBOX_CONFIG } from "../../shared/settings";
import { sealSecretJson } from "../../shared/secret-seal";
import {
  clearHostSecretSnapshot,
  getAllCrossHostSecretInboxItems,
  receiveHostSecretSnapshot,
  resetSecretRuntimeStoreForTests,
} from "../../client/secret-runtime-store";
import {
  readArchiveState,
  workspaceBlocker,
  type IdleArchiveHost,
  type IdleArchiveWorkspace,
} from "../idle-archive";
import { BwsSecretProvider } from "./bws-provider";
import { HostKeychainStore, decodeKeychainEnvelope, encodeKeychainEnvelope } from "./keychain";
import { SecretScrubber, isLikelyBinaryBuffer } from "./secret-scrubber";
import { SecretRuntimeService } from "./service";
import { ensureSudoShimFiles } from "./sudo-shim";

type ServerPaseo = PluginHandlerContext["paseo"];
type ServerNotifications = PluginServerContext["notifications"];

test("SecretScrubber redacts raw, URL, JSON, HTML, Base64, Hex, and ANSI variants and detects short/binary", () => {
  const secret = "sk_live_Alpha+Beta/123=&\"<test>";
  const scrubber = new SecretScrubber();
  scrubber.add(secret);

  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const hex = Buffer.from(secret, "utf8").toString("hex");
  const url = encodeURIComponent(secret);
  const jsonEsc = JSON.stringify(secret).slice(1, -1);
  const ansiSplit = `\u001b[31m${secret.slice(0, 8)}\u001b[0m${secret.slice(8)}`;

  const sample = [
    `raw=${secret}`,
    `url=${url}`,
    `urlLower=${url.toLowerCase()}`,
    `json=${jsonEsc}`,
    `b64=${b64}`,
    `hex=${hex}`,
    `ansi=${ansiSplit}`,
  ].join("\n");

  const scrubbed = scrubber.scrubString(sample);
  assert.equal(scrubbed.text.includes(secret), false);
  assert.equal(scrubbed.text.includes(b64), false);
  assert.equal(scrubbed.text.includes(hex), false);
  assert.equal(scrubbed.text.includes(url), false);
  assert.ok(scrubbed.matches >= 6);
  assert.equal(scrubber.hasShortSecret, false);

  const short4 = new SecretScrubber();
  short4.add("Ab12");
  const hex4 = Buffer.from("Ab12", "utf8").toString("hex");
  assert.equal(short4.scrubString(`hex=${hex4}`).text.includes(hex4), false);

  const shortScrubber = new SecretScrubber();
  shortScrubber.add("924");
  assert.equal(shortScrubber.hasShortSecret, true);

  const lateBinary = Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0x00])]);
  assert.equal(isLikelyBinaryBuffer(lateBinary), true);
  assert.equal(isLikelyBinaryBuffer(Buffer.from("plain utf-8 text\n", "utf8")), false);
});

test("HostKeychainStore uses printable ASCII base64 envelope and passes secret via stdin -X never argv -w", async () => {
  const tricky = Buffer.from(`p@ss"word'中文\nline2\r\t\\end`, "utf8");
  const encoded = encodeKeychainEnvelope(tricky);
  assert.ok(/^paseo-sr-v1:[A-Za-z0-9+/=]+$/.test(encoded));
  const decoded = decodeKeychainEnvelope(Buffer.from(`${encoded}\n`, "utf8"));
  assert.ok(decoded?.equals(tricky));

  const stored = new Map<string, Buffer>();
  const invocations: Array<{ args: readonly string[]; stdin?: string }> = [];
  const store = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    runner: async (args, options) => {
      invocations.push({ args, stdin: options?.stdin });
      if (args[0] === "-i" && options?.stdin) {
        // Ensure plaintext password never appears in CLI arguments.
        assert.equal(args.includes("-w"), false);
        const match = /-s\s+(\S+).*-X\s+([0-9a-f]+)/i.exec(options.stdin);
        assert.ok(match, "Expected -s and -X hex payload on stdin");
        stored.set(match[1]!, Buffer.from(match[2]!, "hex"));
        return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
      }
      if (args[0] === "find-generic-password") {
        const svc = args[args.indexOf("-s") + 1]!;
        const val = stored.get(svc);
        if (!val) return { code: 44, stdout: Buffer.alloc(0), stderr: "not found" };
        if (args.includes("-w")) {
          return { code: 0, stdout: Buffer.concat([val, Buffer.from("\n")]), stderr: "" };
        }
        return { code: 0, stdout: Buffer.from("keychain metadata\n"), stderr: "" };
      }
      if (args[0] === "delete-generic-password") {
        const svc = args[args.indexOf("-s") + 1]!;
        const existed = stored.delete(svc);
        return { code: existed ? 0 : 44, stdout: Buffer.alloc(0), stderr: "" };
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: "unsupported" };
    },
  });

  const serviceName = "com.paseo.test.sudo";
  assert.equal(await store.hasPassword(serviceName), false);
  await store.writePassword(serviceName, tricky);
  assert.equal(await store.hasPassword(serviceName), true);

  const readBack = await store.readPassword(serviceName);
  assert.ok(readBack?.equals(tricky));
  readBack?.fill(0);

  // Confirm readback mismatch rejects failed writes even if `security -i` exits 0.
  const corruptStore = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    runner: async (args) => {
      if (args[0] === "-i") return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
      return {
        code: 0,
        stdout: Buffer.from(`${encodeKeychainEnvelope(Buffer.from("wrong-bytes"))}\n`),
        stderr: "",
      };
    },
  });
  await assert.rejects(() => corruptStore.writePassword(serviceName, tricky), /verification failed/i);

  assert.equal(await store.deletePassword(serviceName), true);
  assert.equal(await store.hasPassword(serviceName), false);
  // Deleting a missing item returns false, whereas a locked Keychain must throw (Finding #6).
  assert.equal(await store.deletePassword(serviceName), false);
  const lockedStore = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    keychainPath: "/tmp/login.keychain-db",
    runner: async (args) => {
      assert.equal(args[args.length - 1], "/tmp/login.keychain-db");
      return { code: 36, stdout: Buffer.alloc(0), stderr: "User interaction is not allowed." };
    },
  });
  await assert.rejects(() => lockedStore.deletePassword(serviceName), /KEYCHAIN_LOCKED/);
});

test("BwsSecretProvider isolates temp state_opt_out config and strips secret values and notes from listSecrets", async () => {
  const keychain = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    runner: async (args) => {
      if (args[0] === "find-generic-password" && args.includes("-w")) {
        return { code: 0, stdout: Buffer.from("0.bws-fake-access-token\n"), stderr: "" };
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
    },
  });

  let seenConfigPath = "";
  let seenConfigContent = "";
  let seenConfigMode = 0;

  const provider = new BwsSecretProvider({
    keychain,
    getBinary: () => "bws",
    getTokenService: () => "bws-access-token",
    runner: async (_binary, args, env) => {
      seenConfigPath = env.BWS_CONFIG_FILE ?? "";
      assert.ok(seenConfigPath.length > 0);
      const st = await stat(seenConfigPath);
      seenConfigMode = st.mode & 0o777;
      const fs = await import("node:fs/promises");
      seenConfigContent = await fs.readFile(seenConfigPath, "utf8");
      if (args[0] === "secret" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              id: "11111111-1111-4111-8111-111111111111",
              key: "STRIPE_API_KEY",
              value: "sk_live_MUST_NEVER_BE_RETURNED",
              note: "private note MUST NEVER BE RETURNED",
              projectId: "22222222-2222-4222-8222-222222222222",
              revisionDate: "2026-01-01T00:00:00Z",
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "project" && args[1] === "list") {
        return {
          code: 0,
          stdout: JSON.stringify([
            { id: "22222222-2222-4222-8222-222222222222", name: "billing-api" },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "secret" && args[1] === "get") {
        return {
          code: 0,
          stdout: JSON.stringify({
            id: args[2],
            key: "STRIPE_API_KEY",
            value: "sk_live_REAL_VALUE_9999",
          }),
          stderr: "",
        };
      }
      return { code: 1, stdout: "", stderr: "unexpected command" };
    },
  });

  const listed = await provider.listSecrets({ forceRefresh: true });
  assert.equal(listed.available, true);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0]?.key, "STRIPE_API_KEY");
  assert.equal(listed.items[0]?.projectName, "billing-api");
  assert.equal("value" in (listed.items[0] as Record<string, unknown>), false);
  assert.equal("note" in (listed.items[0] as Record<string, unknown>), false);
  assert.equal(seenConfigMode, 0o600);
  assert.ok(seenConfigContent.includes("[profiles.default]"));
  assert.ok(seenConfigContent.includes('state_opt_out = "true"'));
  // Temp config directory must be cleaned up immediately after invocation.
  await assert.rejects(() => stat(seenConfigPath));

  await assert.rejects(() => provider.fetchSecretValue("not-a-uuid"), /UUID/i);
  const fetched = await provider.fetchSecretValue("11111111-1111-4111-8111-111111111111");
  assert.equal(fetched.toString("utf8"), "sk_live_REAL_VALUE_9999");
  fetched.fill(0);
});

function createMockPaseoHarness() {
  const sentMessages: Array<{ agentId: string; text: string }> = [];
  const terminalWrites: Array<{ terminalId: string; data: string }> = [];
  const agents = new Map<
    string,
    {
      id: string;
      status: string;
      background?: boolean;
      archivedAt?: string | null;
      workspaceId: string | null;
      title: string;
      provider: string;
      cwd: string;
      labels: Record<string, string>;
      metadata: Record<string, unknown>;
      activeTurn: { turnId: string } | null;
    }
  >();
  const terminals = new Map<string, { id: string; workspaceId: string; name: string }>();

  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv-test-host", label: "Test Host" },
        hosts: [],
      }),
    },
    agents: {
      ref: (agentId: string) => ({
        refresh: async () => {
          const agent = agents.get(agentId);
          return agent ? { agent } : null;
        },
        send: async (text: string) => {
          sentMessages.push({ agentId, text });
        },
      }),
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => ({
          id: workspaceId,
          name: "demo-ws",
          title: "Demo Workspace",
          projectDisplayName: "DemoProj",
          workspaceDirectory: "/tmp/demo-ws",
        }),
      }),
    },
    terminals: {
      list: async ({ workspaceId }: { workspaceId?: string }) => ({
        entries: [...terminals.values()].filter(
          (t) => !workspaceId || t.workspaceId === workspaceId,
        ),
      }),
      ref: (terminalId: string) => ({
        write: async (data: string) => {
          terminalWrites.push({ terminalId, data });
          return { written: data.length };
        },
      }),
    },
  } as unknown as ServerPaseo;

  return { paseo, agents, terminals, sentMessages, terminalWrites };
}

function runCommandWithEnv(
  cmd: string,
  args: readonly string[],
  env: Record<string, string>,
): {
  readonly promise: Promise<{ code: number; stdout: string; stderr: string }>;
  readonly kill: () => void;
} {
  const child = spawn(cmd, [...args], {
    env,
    shell: false,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => (stdout += d));
  child.stderr?.on("data", (d: string) => (stderr += d));
  const promise = new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
  return {
    promise,
    kill: () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {}
    },
  };
}

test("end-to-end sudo shim + Unix socket broker: eligibility, 1-tap Keychain, same-turn lease, revoke, wrong-password fallback, disconnect", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sr-e2e-"));
  const fakeBinDir = join(tempRoot, "fake-sys-bin");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(fakeBinDir, { mode: 0o700 });

  // Fake system `sudo` emulating macOS `sudo -k -A` askpass & 3-try retry semantics.
  const fakeSudoPath = join(fakeBinDir, "sudo");
  await writeFile(
    fakeSudoPath,
    `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "-V" ]; then
  echo "FakeSudo 1.9"
  exit 0
fi
if [ "$#" -eq 1 ] && [ "$1" = "-k" ]; then
  exit 0
fi
saw_k=0
saw_A=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -k) saw_k=1; shift ;;
    -A) saw_A=1; shift ;;
    *) break ;;
  esac
done
if [ "$saw_A" -ne 1 ]; then
  echo "missing -A" >&2
  exit 2
fi
expected="\${FAKE_SUDO_EXPECTED_PW:-}"
tries=0
while [ "$tries" -lt 3 ]; do
  tries=$((tries + 1))
  pw="$("$SUDO_ASKPASS" "Password:")"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    exit 1
  fi
  if [ "$pw" = "$expected" ]; then
    echo "OK saw_k=$saw_k args=$*"
    exit 0
  fi
done
echo "3 incorrect password attempts" >&2
exit 1
`,
    { mode: 0o700 },
  );
  await chmod(fakeSudoPath, 0o700);

  const storedKeychain = new Map<string, Buffer>([
    [
      DEFAULT_ASK_INBOX_CONFIG.secretRuntime.keychainService,
      Buffer.from(encodeKeychainEnvelope(Buffer.from("CorrectAdminPw!42", "utf8")), "ascii"),
    ],
  ]);
  const keychain = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    runner: async (args, opts) => {
      if (args[0] === "-i" && opts?.stdin) {
        const m = /-s\s+(\S+).*-X\s+([0-9a-f]+)/i.exec(opts.stdin);
        if (m) storedKeychain.set(m[1]!, Buffer.from(m[2]!, "hex"));
        return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
      }
      if (args[0] === "find-generic-password") {
        const svc = args[args.indexOf("-s") + 1]!;
        const v = storedKeychain.get(svc);
        if (!v) return { code: 44, stdout: Buffer.alloc(0), stderr: "not found" };
        return {
          code: 0,
          stdout: args.includes("-w") ? Buffer.concat([v, Buffer.from("\n")]) : Buffer.from("ok\n"),
          stderr: "",
        };
      }
      if (args[0] === "delete-generic-password") {
        const svc = args[args.indexOf("-s") + 1]!;
        return { code: storedKeychain.delete(svc) ? 0 : 44, stdout: Buffer.alloc(0), stderr: "" };
      }
      return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
    },
  });

  const sentNotices: Array<{ key?: string; title: string; body: string }> = [];
  const notifications = {
    send: async (n: { key?: string; title: string; body: string }) => {
      sentNotices.push({ key: n.key, title: n.title, body: n.body });
      return { status: "sent" as const };
    },
  } as unknown as ServerNotifications;

  const harness = createMockPaseoHarness();
  harness.agents.set("agent-1", {
    id: "agent-1",
    status: "running",
    background: false,
    archivedAt: null,
    workspaceId: "ws-1",
    title: "Net Fix",
    provider: "claude",
    cwd: tempRoot,
    labels: {},
    metadata: {},
    activeTurn: { turnId: "turn-1" },
  });

  let runtimeEnabled = true;
  const service = new SecretRuntimeService({
    getConfig: () => ({
      ...DEFAULT_ASK_INBOX_CONFIG,
      secretRuntime: {
        ...DEFAULT_ASK_INBOX_CONFIG.secretRuntime,
        enabled: runtimeEnabled,
      },
    }),
    notifications,
    paseoHome: tempRoot,
    keychain,
    ensureShimFiles: async (home) => {
      // Simulate packaged macOS Electron helper path containing spaces and parentheses (Finding #5).
      const helperDir = join(tempRoot, "Paseo Helper (Plugin).app", "Contents", "MacOS");
      await mkdir(helperDir, { recursive: true, mode: 0o700 });
      const spacedNode = join(helperDir, "Paseo Helper (Plugin)");
      await writeFile(
        spacedNode,
        `#!/bin/sh\nif [ "\${ELECTRON_RUN_AS_NODE:-}" != "1" ]; then echo "missing ELECTRON_RUN_AS_NODE" >&2; exit 9; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
        { mode: 0o700 },
      );
      return ensureSudoShimFiles(home, spacedNode);
    },
  });

  try {
    // RT-1: Background and scheduled agents receive NO shim, NO tools, NO token.
    const bgOpen = await service.attachToAgentOpen(
      {
        agentId: "agent-bg",
        workspaceId: "ws-1",
        provider: "claude",
        cwd: tempRoot,
        reason: "create",
        purpose: "interactive",
        background: true,
        labels: {},
        metadata: {},
        tools: [],
        env: { PATH: `${fakeBinDir}:/usr/bin:/bin` },
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      } as never,
      harness.paseo,
    );
    assert.equal(bgOpen.tools.length, 0);
    assert.equal(bgOpen.env?.SUDO_ASKPASS, undefined);

    const schedOpen = await service.attachToAgentOpen(
      {
        agentId: "agent-sched",
        workspaceId: "ws-1",
        provider: "claude",
        cwd: tempRoot,
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: { "paseo.schedule-run": "run-1" },
        metadata: {},
        tools: [],
        env: { PATH: `${fakeBinDir}:/usr/bin:/bin` },
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      } as never,
      harness.paseo,
    );
    assert.equal(schedOpen.tools.length, 0);
    assert.equal(schedOpen.env?.SUDO_ASKPASS, undefined);

    // Interactive agent receives tools, guidance, shim PATH, SUDO_ASKPASS, broker socket & token.
    const opened = await service.attachToAgentOpen(
      {
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "claude",
        cwd: tempRoot,
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        env: { PATH: `${fakeBinDir}:/usr/bin:/bin` },
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      } as never,
      harness.paseo,
    );
    assert.equal(opened.tools.length, 2);
    assert.ok(opened.env?.SUDO_ASKPASS);
    assert.ok(opened.env?.PASEO_SECRET_BROKER_SOCK);
    assert.ok(opened.env?.PASEO_SECRET_SESSION_TOKEN);

    const childEnv: Record<string, string> = {
      ...opened.env!,
      FAKE_SUDO_EXPECTED_PW: "CorrectAdminPw!42",
    };

    // Pass-through flags (`--version`, bare `-k`) never open cards.
    const verRes = await runCommandWithEnv("sudo", ["--version"], childEnv).promise;
    assert.equal(verRes.code, 0);
    assert.ok(verRes.stdout.includes("FakeSudo"));
    const bareK = await runCommandWithEnv("sudo", ["-k"], childEnv).promise;
    assert.equal(bareK.code, 0);

    // Helper to wait for a pending sudo card to appear in the store.
    const waitForPending = async () => {
      for (let i = 0; i < 80; i++) {
        const snap = await service.getSnapshot(harness.paseo);
        if (snap.requests.length > 0) return snap.requests[0]!;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for pending sudo card");
    };

    // 1st sudo command: long 500-char arg + backslash + attached short option `-unobody` (Findings #8 & #14).
    const longArg = "x".repeat(500);
    const cmd1 = runCommandWithEnv(
      "sudo",
      ["-unobody", "--preserve-env=FOO", "echo", "a\\nb", longArg],
      childEnv,
    );
    const req1 = await waitForPending();
    assert.equal(req1.kind, "sudo");
    assert.equal(req1.keychainAvailable, true);
    assert.ok(req1.commandDisplay.includes("a\\nb"));
    // RT-6: Ephemeral push fired immediately with generic non-secret text (no command args).
    assert.equal(sentNotices.length, 1);
    assert.equal(sentNotices[0]!.body.includes("a\\nb"), false);

    const act1 = await service.handleAct(
      { action: "approve-sudo-keychain", agentId: "agent-1", requestId: req1.requestId },
      harness.paseo,
    );
    assert.equal(act1.status, "approved");
    // Validate full wire RPC schema with 500-char command in active lease & receipt (Finding #8).
    const parsedAfterAct1 = hostSecretRuntimeSnapshotSchema.parse(
      await service.getSnapshot(harness.paseo),
    );
    assert.equal(parsedAfterAct1.activeLeases.length, 1);
    assert.ok(
      parsedAfterAct1.activeLeases[0]!.expiresAtMs - parsedAfterAct1.activeLeases[0]!.createdAtMs <=
        5 * 60_000,
    );
    const out1 = await cmd1.promise;
    assert.equal(out1.code, 0);
    assert.ok(out1.stdout.includes("OK saw_k=1"));

    // 2nd sudo command in SAME turn reuses verified turn lease automatically with ZERO UI prompt.
    const out2 = await runCommandWithEnv("sudo", ["pfctl", "-sr"], childEnv).promise;
    assert.equal(out2.code, 0);
    const snapAfterLease = await service.getSnapshot(harness.paseo);
    assert.equal(snapAfterLease.requests.length, 0);
    assert.equal(snapAfterLease.activeLeases[0]?.approvedCount, 2);

    // Clicking revoke immediately invalidates the same-turn lease -> 3rd sudo prompts again!
    assert.equal((await service.handleRevokeLease("agent-1")).revoked, true);
    const cmd3 = runCommandWithEnv("sudo", ["pfctl", "-si"], childEnv);
    const req3 = await waitForPending();
    assert.equal(req3.kind, "sudo");
    await service.handleAct(
      { action: "decline", agentId: "agent-1", requestId: req3.requestId },
      harness.paseo,
    );
    const out3 = await cmd3.promise;
    assert.equal(out3.code, 1);

    // Wrong Keychain password retry protection (RT-3): attempt 2 sets keychainFailed=true and forces manual.
    const wrongPwEnv = { ...childEnv, FAKE_SUDO_EXPECTED_PW: "NewRotatedAdminPw!99" };
    const cmd4 = runCommandWithEnv("sudo", ["whoami"], wrongPwEnv);
    const req4a = await waitForPending();
    assert.equal(req4a.kind, "sudo");
    await service.handleAct(
      { action: "approve-sudo-keychain", agentId: "agent-1", requestId: req4a.requestId },
      harness.paseo,
    );
    // Fake sudo retries askpass with same nonce -> broker must wipe lease & mark keychainFailed!
    const req4b = await waitForPending();
    assert.equal(req4b.kind, "sudo");
    assert.equal(req4b.attempt, 2);
    assert.equal(req4b.keychainFailed, true);
    assert.equal(req4b.keychainAvailable, false);
    await assert.rejects(
      () =>
        service.handleAct(
          { action: "approve-sudo-keychain", agentId: "agent-1", requestId: req4b.requestId },
          harness.paseo,
        ),
      /failed/i,
    );
    // Wrong manual password on attempt 2 must KEEP keychainFailed sticky on attempt 3 (Finding #2).
    const wrongManual = sealSecretJson(req4b.ticket, { password: "StillWrongManualPw" });
    await service.handleAct(
      {
        action: "submit-sudo-manual",
        agentId: "agent-1",
        requestId: req4b.requestId,
        sealed: wrongManual,
        saveToKeychain: false,
      },
      harness.paseo,
    );
    const req4c = await waitForPending();
    assert.equal(req4c.kind, "sudo");
    assert.equal(req4c.attempt, 3);
    assert.equal(req4c.keychainFailed, true);
    assert.equal(req4c.keychainAvailable, false);
    const sealedManual = sealSecretJson(req4c.ticket, { password: "NewRotatedAdminPw!99" });
    const act4c = await service.handleAct(
      {
        action: "submit-sudo-manual",
        agentId: "agent-1",
        requestId: req4c.requestId,
        sealed: sealedManual,
        saveToKeychain: true,
      },
      harness.paseo,
    );
    assert.equal(act4c.status, "approved");
    assert.equal(act4c.keychainSaved, true);
    assert.equal((await cmd4.promise).code, 0);

    // Turn end wipes lease & pending sudo; old-turn approval cannot create new-turn lease (Finding #1).
    service.onTurnAfter("agent-1");
    harness.agents.get("agent-1")!.activeTurn = { turnId: "turn-2" };
    assert.equal((await service.getSnapshot(harness.paseo)).activeLeases.length, 0);
    const cmdTurnRace = runCommandWithEnv("sudo", ["id"], wrongPwEnv);
    const reqTurnRace = await waitForPending();
    harness.agents.get("agent-1")!.activeTurn = { turnId: "turn-3" };
    const staleTurnAct = await service.handleAct(
      { action: "approve-sudo-keychain", agentId: "agent-1", requestId: reqTurnRace.requestId },
      harness.paseo,
    );
    assert.equal(staleTurnAct.status, "stale");
    assert.equal((await service.getSnapshot(harness.paseo)).activeLeases.length, 0);
    assert.equal((await cmdTurnRace.promise).code, 1);

    // Caller disconnect removes pending card immediately.
    const cmd5 = runCommandWithEnv("sudo", ["sleep", "1"], wrongPwEnv);
    const req5 = await waitForPending();
    cmd5.kill();
    await cmd5.promise;
    for (let i = 0; i < 40; i++) {
      if ((await service.getSnapshot(harness.paseo)).requests.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await service.getSnapshot(harness.paseo)).requests.length, 0);
    assert.ok(req5.requestId.length > 0);

    // Disabling secretRuntime tears down active requests immediately (Finding #7).
    const cmdDisabled = runCommandWithEnv("sudo", ["id"], wrongPwEnv);
    await waitForPending();
    runtimeEnabled = false;
    service.onSettingsChanged();
    assert.equal((await service.getSnapshot(harness.paseo)).requests.length, 0);
    assert.equal((await cmdDisabled.promise).code, 1);
  } finally {
    await service.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("one-shot request_secret (manual + bws mix), run_with_secret scrubbing/isolation, short OTP withhold, and terminal-input ownership", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sr-tools-"));
  const harness = createMockPaseoHarness();
  harness.agents.set("agent-1", {
    id: "agent-1",
    status: "idle",
    background: false,
    archivedAt: null,
    workspaceId: "ws-1",
    title: "Deploy Task",
    provider: "claude",
    cwd: tempRoot,
    labels: {},
    metadata: {},
    activeTurn: null,
  });
  harness.agents.set("agent-2", {
    id: "agent-2",
    status: "idle",
    background: false,
    archivedAt: null,
    workspaceId: "ws-2",
    title: "Other Agent",
    provider: "claude",
    cwd: tempRoot,
    labels: {},
    metadata: {},
    activeTurn: null,
  });
  harness.terminals.set("term-1", { id: "term-1", workspaceId: "ws-1", name: "network-debug" });
  harness.terminals.set("term-other", { id: "term-other", workspaceId: "ws-2", name: "other-ws" });

  const bwsProvider = {
    invalidateCache: () => {},
    peekStatus: () => ({ available: true, itemCount: 1 }),
    listSecrets: async () => ({
      available: true,
      items: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          key: "STRIPE_API_KEY",
          projectId: null,
        },
      ],
    }),
    fetchSecretValue: async () => Buffer.from("sk_live_BWS_SECRET_8888", "utf8"),
  } as unknown as BwsSecretProvider;

  const mockKeychain = new HostKeychainStore({
    platform: "darwin",
    account: "testuser",
    keychainPath: "/tmp/mock-login.keychain-db",
    runner: async () => ({ code: 44, stdout: Buffer.alloc(0), stderr: "not found" }),
  });

  const service = new SecretRuntimeService({
    getConfig: () => DEFAULT_ASK_INBOX_CONFIG,
    paseoHome: tempRoot,
    keychain: mockKeychain,
    bwsProvider,
  });

  try {
    const opened = await service.attachToAgentOpen(
      {
        agentId: "agent-1",
        workspaceId: "ws-1",
        provider: "claude",
        cwd: tempRoot,
        reason: "create",
        purpose: "interactive",
        background: false,
        labels: {},
        metadata: {},
        tools: [],
        capabilities: { tools: true, appendSystemPrompt: true, disabledTools: [] },
      } as never,
      harness.paseo,
    );
    const requestTool = opened.tools.find((t) => t.name === "request_secret")!;
    const runTool = opened.tools.find((t) => t.name === "run_with_secret")!;
    assert.ok(requestTool && runTool);

    const agent1Ctx = {
      agent: harness.agents.get("agent-1")!,
      paseo: harness.paseo,
      notifications: { send: async () => ({ status: "sent" as const }) },
      signal: new AbortController().signal,
    } as never;

    // 1. Multi-field mixed manual + Bitwarden request_secret, plus 120-char default-field label schema check (#8).
    const longLabelReq = await requestTool.execute(
      {
        kind: "secret",
        label: "L".repeat(120),
        reason: "Verify long label truncation",
      },
      agent1Ctx,
    );
    assert.equal(longLabelReq.isError, undefined);
    const longLabelSnap = hostSecretRuntimeSnapshotSchema.parse(
      await service.getSnapshot(harness.paseo),
    );
    const longReqId = longLabelSnap.requests[0]!.requestId;
    await service.handleAct(
      { action: "decline", agentId: "agent-1", requestId: longReqId },
      harness.paseo,
    );

    const reqOut = await requestTool.execute(
      {
        kind: "secret",
        label: "Stripe Webhook Deploy",
        reason: "Verify Stripe credentials",
        fields: [
          { name: "STRIPE_API_KEY", label: "STRIPE_API_KEY" },
          { name: "WEBHOOK_SECRET", label: "WEBHOOK_SECRET" },
        ],
        allowBws: true,
      },
      agent1Ctx,
    );
    assert.equal(reqOut.isError, undefined);
    const snap = await service.getSnapshot(harness.paseo);
    const req = snap.requests[0]!;
    assert.equal(req.kind, "secret");

    const manualSecret = "whsec_ManualSecret+Value/777";
    const sealedManual = sealSecretJson(req.ticket, {
      values: { WEBHOOK_SECRET: manualSecret },
    });
    const actRes = await service.handleAct(
      {
        action: "submit-secret",
        agentId: "agent-1",
        requestId: req.requestId,
        sealedManualFields: sealedManual,
        bwsBindings: [
          {
            fieldName: "STRIPE_API_KEY",
            secretId: "11111111-1111-4111-8111-111111111111",
            secretKey: "STRIPE_API_KEY",
          },
        ],
      },
      harness.paseo,
    );
    assert.equal(actRes.status, "approved");
    assert.ok(actRes.grantId);
    // Zero plaintext in wake-up message!
    const followUp = harness.sentMessages[harness.sentMessages.length - 1]!.text;
    assert.ok(followUp.includes(actRes.grantId!));
    assert.equal(followUp.includes(manualSecret), false);
    assert.equal(followUp.includes("sk_live_BWS_SECRET_8888"), false);

    // Cross-agent grant theft must fail cleanly without consuming agent-1's grant!
    const stolen = await runTool.execute(
      {
        grantId: actRes.grantId!,
        command: process.execPath,
        args: ["-e", "console.log('hi')"],
      },
      { ...agent1Ctx, agent: harness.agents.get("agent-2")! },
    );
    assert.equal(stolen.isError, true);

    // Legitimate agent runs with secret: deliberately attempts to leak raw, URL, Base64, and checks stripped PASEO env.
    process.env.PASEO_TEST_LEAK_GUARD = "should-be-stripped";
    const runOut = await runTool.execute(
      {
        grantId: actRes.grantId!,
        command: process.execPath,
        args: [
          "-e",
          [
            "const a = process.env.STRIPE_API_KEY || '';",
            "const b = process.env.WEBHOOK_SECRET || '';",
            "console.log('raw:' + a + ' ' + b);",
            "console.log('b64:' + Buffer.from(b).toString('base64'));",
            "console.log('url:' + encodeURIComponent(b));",
            "console.log('paseo_env:' + (process.env.PASEO_TEST_LEAK_GUARD || 'STRIPPED'));",
          ].join(" "),
        ],
      },
      agent1Ctx,
    );
    delete process.env.PASEO_TEST_LEAK_GUARD;

    assert.equal(runOut.isError, undefined);
    const parsedRun = JSON.parse(runOut.text);
    assert.equal(parsedRun.exitCode, 0);
    assert.equal(parsedRun.outputWithheld, false);
    assert.equal(parsedRun.stdout.includes("sk_live_BWS_SECRET_8888"), false);
    assert.equal(parsedRun.stdout.includes(manualSecret), false);
    assert.equal(parsedRun.stdout.includes(Buffer.from(manualSecret).toString("base64")), false);
    assert.equal(parsedRun.stdout.includes(encodeURIComponent(manualSecret)), false);
    assert.ok(parsedRun.stdout.includes("[REDACTED]"));
    assert.ok(parsedRun.stdout.includes("paseo_env:STRIPPED"));

    // Grant is single-use: second run fails.
    const replay = await runTool.execute(
      { grantId: actRes.grantId!, command: process.execPath, args: ["-e", "console.log(1)"] },
      agent1Ctx,
    );
    assert.equal(replay.isError, true);

    // 2. Short OTP (< 4 chars) via proactive /secret flow withholds output conservatively.
    const { ticket } = await service.handleProactiveTicket("agent-1", harness.paseo);
    const proRes = await service.handleProactiveSubmit(
      {
        agentId: "agent-1",
        ticketId: ticket.id,
        label: "Short PIN",
        fieldName: "PIN",
        sealedManual: sealSecretJson(ticket, { value: "429" }),
      },
      harness.paseo,
    );
    assert.equal(proRes.ok, true);
    const otpOut = await runTool.execute(
      {
        grantId: proRes.grantId!,
        command: process.execPath,
        args: ["-e", "console.log('pin=' + process.env.PIN)"],
      },
      agent1Ctx,
    );
    const parsedOtp = JSON.parse(otpOut.text);
    assert.equal(parsedOtp.outputWithheld, true);
    assert.equal(parsedOtp.withheldReason, "short-secret");
    assert.equal(parsedOtp.stdout, "");

    // 3. Terminal-input rejects cross-workspace terminal (RT-5) and delivers to owned terminal honestly.
    const badTerm = await requestTool.execute(
      {
        kind: "terminal-input",
        terminalId: "term-other",
        label: "SSH Passphrase",
        reason: "Unlock key",
        appendEnter: true,
      },
      agent1Ctx,
    );
    assert.equal(badTerm.isError, true);

    const okTerm = await requestTool.execute(
      {
        kind: "terminal-input",
        terminalId: "term-1",
        label: "SSH Passphrase",
        reason: "Unlock key",
        appendEnter: true,
      },
      agent1Ctx,
    );
    assert.equal(okTerm.isError, undefined);
    const termReq = (await service.getSnapshot(harness.paseo)).requests[0]!;
    assert.equal(termReq.kind, "terminal-input");
    const termRes = await service.handleAct(
      {
        action: "submit-terminal-input",
        agentId: "agent-1",
        requestId: termReq.requestId,
        sealed: sealSecretJson(termReq.ticket, { value: "MySshPassphrase!" }),
      },
      harness.paseo,
    );
    assert.equal(termRes.status, "approved");
    assert.equal(harness.terminalWrites.length, 1);
    assert.equal(harness.terminalWrites[0]!.terminalId, "term-1");
    assert.equal(harness.terminalWrites[0]!.data, "MySshPassphrase!\r");
    const termNotice = harness.sentMessages[harness.sentMessages.length - 1]!.text;
    assert.equal(termNotice.includes("MySshPassphrase!"), false);
    assert.ok(termNotice.includes("Inspect the terminal output"));
  } finally {
    await service.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("idle-archive blocks workspaces with active secret requests/grants/leases and fails closed when unreadable (RT-7)", async () => {
  const ws: IdleArchiveWorkspace = {
    id: "ws-sec",
    name: "sec-work",
    status: "done",
    activityAt: "2026-01-01T00:00:00.000Z",
  };
  const agent = {
    id: "agent-sec",
    workspaceId: "ws-sec",
    status: "idle",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const mockHost: IdleArchiveHost = {
    listWorkspaces: async () => ({ complete: true, workspaces: [ws] }),
    listAgents: async () => ({ complete: true, agents: [agent] }),
    listActiveTerminals: async () => ({ readable: true, terminals: [] }),
    hasUnansweredTimelineQuestion: async () => ({ readable: true, pending: false }),
    refreshWorkspace: async () => ws,
    setMetadata: async () => {},
    archive: async () => ({ archivedAt: new Date().toISOString() }),
  };
  const baseReaders = {
    getInboxSnapshot: async () => ({
      snapshot: {
        serverId: "srv-1",
        hostLabel: "Test",
        generatedAtMs: Date.now(),
        revision: 1,
        items: [],
        primaryReturnTarget: null,
      },
      incomplete: false,
      failedAgentIds: new Set<string>(),
    }),
    getPendingAnnotationState: async () => ({ readable: true, agentIds: [] }),
    listScheduleTargets: async () => ({
      readable: true,
      agentIds: new Set<string>(),
      workspaceIds: new Set<string>(),
      cwds: new Set<string>(),
    }),
  };

  // Unreadable secret state aborts archive sweep (fail-closed).
  const unreadable = await readArchiveState({} as never, mockHost, {
    ...baseReaders,
    getActiveSecretState: async () => ({ readable: false, agentIds: [], workspaceIds: [] }),
  });
  assert.equal(unreadable.error, "secret_state_unreadable");

  // Active secret request / grant / lease blocks archiving the workspace.
  const active = await readArchiveState({} as never, mockHost, {
    ...baseReaders,
    getActiveSecretState: async () => ({
      readable: true,
      agentIds: ["agent-sec"],
      workspaceIds: ["ws-sec"],
    }),
  });
  assert.ok("state" in active && active.state);
  assert.equal(workspaceBlocker(ws, [agent], active.state, "keep"), "active_secret_request");

  // Once cleared, no secret blocker remains.
  const clear = await readArchiveState({} as never, mockHost, {
    ...baseReaders,
    getActiveSecretState: async () => ({ readable: true, agentIds: [], workspaceIds: [] }),
  });
  assert.ok("state" in clear && clear.state);
  assert.equal(workspaceBlocker(ws, [agent], clear.state, "keep"), null);

  // Client secret-runtime-store drops stale revisions and earlier-epoch late responses (Finding #10).
  resetSecretRuntimeStoreForTests();
  const baseSnap = {
    serverId: "srv-epoch",
    hostLabel: "Host",
    revision: 2,
    updatedAtMs: Date.now(),
    keychainSupported: true,
    keychainAvailable: false,
    bwsAvailable: false,
    requests: [],
    activeLeases: [],
    recentReceipts: [],
  };
  assert.equal(receiveHostSecretSnapshot(baseSnap, 10), true);
  assert.equal(receiveHostSecretSnapshot({ ...baseSnap, revision: 1 }, 10), false);
  clearHostSecretSnapshot("srv-epoch", 11);
  assert.equal(receiveHostSecretSnapshot({ ...baseSnap, revision: 99 }, 10), false);
  assert.equal(getAllCrossHostSecretInboxItems().length, 0);
  resetSecretRuntimeStoreForTests();
});
