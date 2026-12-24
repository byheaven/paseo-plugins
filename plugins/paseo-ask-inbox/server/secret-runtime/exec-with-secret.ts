import { spawn } from "node:child_process";
import type { BwsSecretProvider } from "./bws-provider";
import { SecretScrubber, isLikelyBinaryBuffer } from "./secret-scrubber";
import { zeroGrantFields, type StoredEphemeralGrant } from "./secret-store";

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 256 * 1024;

const SAFE_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NO_COLOR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
] as const;

const BLOCKED_EXTRA_ENV_RE =
  /^(?:PASEO_|BWS_|BW_|SUDO_ASKPASS|SSH_ASKPASS|GIT_ASKPASS|LD_PRELOAD|DYLD_)/i;

export interface RunWithSecretInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly envMap?: Readonly<Record<string, string>>;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly stdinField?: string;
  readonly timeoutMs?: number;
}

export interface RunWithSecretResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly outputWithheld: boolean;
  readonly withheldReason?: "short-secret" | "binary-output";
  readonly stdout: string;
  readonly stderr: string;
  readonly redactedMatches: number;
}

function buildMinimalChildEnv(
  extraEnv: Readonly<Record<string, string>> | undefined,
  secretEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string") {
      env[key] = value;
    }
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || BLOCKED_EXTRA_ENV_RE.test(key)) {
        continue;
      }
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(secretEnv)) {
    env[key] = value;
  }
  return env;
}

export async function executeWithEphemeralGrant(
  grant: StoredEphemeralGrant,
  input: RunWithSecretInput,
  bwsProvider: BwsSecretProvider,
): Promise<RunWithSecretResult> {
  const resolvedBuffers = new Map<string, Buffer>();
  const scrubber = new SecretScrubber();

  try {
    // Resolve every field in the grant (static buffers + live read-only bws entries).
    for (const [fieldName, spec] of grant.fields.entries()) {
      if (spec.kind === "buffer") {
        const copy = Buffer.from(spec.value);
        resolvedBuffers.set(fieldName, copy);
        scrubber.addBuffer(copy);
      } else {
        const fetched = await bwsProvider.fetchSecretValue(spec.secretId);
        resolvedBuffers.set(fieldName, fetched);
        scrubber.addBuffer(fetched);
      }
    }

    const secretEnv: Record<string, string> = {};
    if (input.envMap) {
      for (const [envVarName, fieldName] of Object.entries(input.envMap)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVarName)) {
          throw new Error(`Invalid target environment variable name: ${envVarName}`);
        }
        if (BLOCKED_EXTRA_ENV_RE.test(envVarName)) {
          throw new Error(`Refusing to bind secret to restricted environment variable: ${envVarName}`);
        }
        const buf = resolvedBuffers.get(fieldName);
        if (!buf) {
          throw new Error(`Granted secret does not contain field "${fieldName}".`);
        }
        secretEnv[envVarName] = buf.toString("utf8");
      }
    }

    let stdinBuf: Buffer | null = null;
    if (input.stdinField) {
      const buf = resolvedBuffers.get(input.stdinField);
      if (!buf) {
        throw new Error(`Granted secret does not contain stdinField "${input.stdinField}".`);
      }
      stdinBuf = Buffer.from(buf);
    }

    if (!input.envMap && !input.stdinField) {
      // Convenience default: bind each granted field under its own valid env variable name.
      for (const [fieldName, buf] of resolvedBuffers.entries()) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(fieldName) && !BLOCKED_EXTRA_ENV_RE.test(fieldName)) {
          secretEnv[fieldName] = buf.toString("utf8");
        }
      }
    }

    const env = buildMinimalChildEnv(input.extraEnv, secretEnv);
    const timeoutMs = Math.max(
      1_000,
      Math.min(MAX_EXEC_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
    );

    const raw = await new Promise<{
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean;
      truncated: boolean;
      stdoutBuf: Buffer;
      stderrBuf: Buffer;
    }>((resolve, reject) => {
      const child = spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env,
        shell: false,
        stdio: [stdinBuf ? "pipe" : "ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {}
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
        }, 1_500).unref?.();
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutLen >= MAX_CAPTURE_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - stdoutLen;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutLen += remaining;
          truncated = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen >= MAX_CAPTURE_BYTES) {
          truncated = true;
          return;
        }
        const remaining = MAX_CAPTURE_BYTES - stderrLen;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrLen += remaining;
          truncated = true;
        } else {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(scrubber.scrubError(err)));
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stdoutBuf = Buffer.concat(stdoutChunks);
        const stderrBuf = Buffer.concat(stderrChunks);
        for (const c of stdoutChunks) c.fill(0);
        for (const c of stderrChunks) c.fill(0);
        stdoutChunks.length = 0;
        stderrChunks.length = 0;
        resolve({
          exitCode: code,
          signal: signal ?? null,
          timedOut,
          truncated,
          stdoutBuf,
          stderrBuf,
        });
      });

      if (stdinBuf && child.stdin) {
        child.stdin.on("error", () => {});
        try {
          child.stdin.write(stdinBuf);
          child.stdin.end();
        } finally {
          stdinBuf.fill(0);
        }
      }
    });

    if (scrubber.hasShortSecret) {
      raw.stdoutBuf.fill(0);
      raw.stderrBuf.fill(0);
      return {
        exitCode: raw.exitCode,
        signal: raw.signal,
        timedOut: raw.timedOut,
        truncated: raw.truncated,
        outputWithheld: true,
        withheldReason: "short-secret",
        stdout: "",
        stderr: "",
        redactedMatches: 0,
      };
    }

    if (isLikelyBinaryBuffer(raw.stdoutBuf) || isLikelyBinaryBuffer(raw.stderrBuf)) {
      raw.stdoutBuf.fill(0);
      raw.stderrBuf.fill(0);
      return {
        exitCode: raw.exitCode,
        signal: raw.signal,
        timedOut: raw.timedOut,
        truncated: raw.truncated,
        outputWithheld: true,
        withheldReason: "binary-output",
        stdout: "",
        stderr: "",
        redactedMatches: 0,
      };
    }

    const outScrubbed = scrubber.scrubString(raw.stdoutBuf.toString("utf8"));
    const errScrubbed = scrubber.scrubString(raw.stderrBuf.toString("utf8"));
    raw.stdoutBuf.fill(0);
    raw.stderrBuf.fill(0);

    return {
      exitCode: raw.exitCode,
      signal: raw.signal,
      timedOut: raw.timedOut,
      truncated: raw.truncated,
      outputWithheld: false,
      stdout: outScrubbed.text,
      stderr: errScrubbed.text,
      redactedMatches: outScrubbed.matches + errScrubbed.matches,
    };
  } finally {
    scrubber.clear();
    for (const buf of resolvedBuffers.values()) {
      buf.fill(0);
    }
    resolvedBuffers.clear();
    zeroGrantFields(grant.fields);
  }
}
