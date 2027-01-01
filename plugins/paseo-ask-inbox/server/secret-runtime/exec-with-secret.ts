import { spawn } from "node:child_process";
import type { BwsSecretProvider } from "./bws-provider";
import { SecretScrubber, isLikelyBinaryBuffer } from "./secret-scrubber";
import { zeroGrantFields, type StoredEphemeralGrant } from "./secret-store";

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_LOOKAHEAD_BYTES = 256 * 1024;
const ANSI_OR_TRAILING_ESC_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B(?:\[[0-?]*[ -/]*)?$/g;

/**
 * Strips an incomplete trailing UTF-8 multibyte sequence caused strictly by byte-cap truncation,
 * leaving malformed lead/continuation bytes untouched so `isLikelyBinaryBuffer` still rejects them.
 */
function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  let contCount = 0;
  while (i >= 0 && contCount < 3 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1;
    contCount += 1;
  }
  if (i < 0) return buf;
  const lead = buf[i]!;
  let expectedLen = 0;
  if ((lead & 0x80) === 0) {
    expectedLen = 1;
  } else if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLen = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLen = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLen = 4;
  } else {
    return buf;
  }
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}

function findSafePrefixEnd(text: string, unsafeTailChars: number): number {
  if (unsafeTailChars <= 0) return text.length;
  if (!text.includes("\x1B")) {
    let end = Math.max(0, text.length - unsafeTailChars);
    if (end > 0 && end < text.length) {
      const prev = text.charCodeAt(end - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    }
    return end;
  }
  const ansiRanges: Array<{ start: number; end: number }> = [];
  const re = new RegExp(ANSI_OR_TRAILING_ESC_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    ansiRanges.push({ start: match.index, end: match.index + match[0].length });
  }
  let rangeIdx = ansiRanges.length - 1;
  let pos = text.length;
  let skipped = 0;
  while (pos > 0 && skipped < unsafeTailChars) {
    while (rangeIdx >= 0 && ansiRanges[rangeIdx]!.end > pos) {
      rangeIdx -= 1;
    }
    if (rangeIdx >= 0 && ansiRanges[rangeIdx]!.end === pos) {
      pos = ansiRanges[rangeIdx]!.start;
      rangeIdx -= 1;
      continue;
    }
    pos -= 1;
    skipped += 1;
  }
  if (skipped < unsafeTailChars) return 0;
  if (pos > 0 && pos < text.length) {
    const prev = text.charCodeAt(pos - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) pos -= 1;
  }
  return pos;
}

function truncateUtf8String(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += cp > 0xffff ? 2 : 1;
  }
  return { text: text.slice(0, end), truncated: true };
}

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
      const valid = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
      if (!valid || BLOCKED_EXTRA_ENV_RE.test(key) || Object.hasOwn(secretEnv, key)) {
        console.warn({ event: "extra_env_stripped", key: valid ? key : "<invalid>",
          reason: !valid ? "invalid_name" : Object.hasOwn(secretEnv, key) ? "secret_binding" : "reserved" });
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
  let stdinBuf: Buffer | null = null;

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
        if (buf.includes(0)) {
          throw new Error(
            `Refusing to bind secret field "${fieldName}" containing NUL bytes to environment variable "${envVarName}"; use stdinField instead.`,
          );
        }
        secretEnv[envVarName] = buf.toString("utf8");
      }
    }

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
          if (buf.includes(0)) {
            throw new Error(
              `Refusing to bind secret field "${fieldName}" containing NUL bytes to environment variable "${fieldName}"; use stdinField instead.`,
            );
          }
          secretEnv[fieldName] = buf.toString("utf8");
        }
      }
    }

    const env = buildMinimalChildEnv(input.extraEnv, secretEnv);
    const timeoutMs = Math.max(
      1_000,
      Math.min(MAX_EXEC_TIMEOUT_MS, input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS),
    );
    const lookaheadBytes =
      scrubber.maxVariantByteLength > 0
        ? Math.min(MAX_LOOKAHEAD_BYTES, scrubber.maxVariantByteLength * 2 + 1024)
        : 0;
    const captureLimitBytes = MAX_CAPTURE_BYTES + lookaheadBytes;

    const raw = await new Promise<{
      exitCode: number | null;
      signal: string | null;
      timedOut: boolean;
      stdoutHitCap: boolean;
      stderrHitCap: boolean;
      stdoutBuf: Buffer;
      stderrBuf: Buffer;
    }>((resolve, reject) => {
      let stdinZeroed = false;
      const zeroStdin = () => {
        if (stdinZeroed || !stdinBuf) return;
        stdinZeroed = true;
        stdinBuf.fill(0);
      };

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(input.command, [...input.args], {
          cwd: input.cwd,
          env,
          shell: false,
          stdio: [stdinBuf ? "pipe" : "ignore", "pipe", "pipe"],
        });
      } catch (err) {
        zeroStdin();
        reject(new Error(scrubber.scrubError(err)));
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      let stdoutHitCap = false;
      let stderrHitCap = false;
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
        if (stdoutLen >= captureLimitBytes) {
          stdoutHitCap = true;
          return;
        }
        const remaining = captureLimitBytes - stdoutLen;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutLen += remaining;
          stdoutHitCap = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen >= captureLimitBytes) {
          stderrHitCap = true;
          return;
        }
        const remaining = captureLimitBytes - stderrLen;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrLen += remaining;
          stderrHitCap = true;
        } else {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        zeroStdin();
        for (const c of stdoutChunks) c.fill(0);
        for (const c of stderrChunks) c.fill(0);
        stdoutChunks.length = 0;
        stderrChunks.length = 0;
        reject(new Error(scrubber.scrubError(err)));
      });

      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        zeroStdin();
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
          stdoutHitCap,
          stderrHitCap,
          stdoutBuf,
          stderrBuf,
        });
      });

      if (stdinBuf && child.stdin) {
        // Zero only after libuv finishes draining the buffer (or on error/close) so >64 KiB
        // writes queued behind the kernel pipe buffer are not overwritten with NULs mid-flight.
        child.stdin.on("error", zeroStdin);
        child.stdin.on("close", zeroStdin);
        try {
          child.stdin.write(stdinBuf, zeroStdin);
          child.stdin.end();
        } catch {
          zeroStdin();
        }
      }
    });

    try {
      // Timeout or signal termination can sever buffered stdio mid-secret or mid-UTF-8 codepoint
      // just like hitting the byte cap; treat both streams as truncated whenever output exists.
      const abnormalTermination = raw.timedOut || raw.signal !== null;
      const stdoutCut = raw.stdoutHitCap || (abnormalTermination && raw.stdoutBuf.length > 0);
      const stderrCut = raw.stderrHitCap || (abnormalTermination && raw.stderrBuf.length > 0);

      if (scrubber.hasShortSecret) {
        return {
          exitCode: raw.exitCode,
          signal: raw.signal,
          timedOut: raw.timedOut,
          truncated:
            stdoutCut ||
            stderrCut ||
            raw.stdoutBuf.length > MAX_CAPTURE_BYTES ||
            raw.stderrBuf.length > MAX_CAPTURE_BYTES,
          outputWithheld: true,
          withheldReason: "short-secret",
          stdout: "",
          stderr: "",
          redactedMatches: 0,
        };
      }

      const stdoutCheckBuf = stdoutCut
        ? trimIncompleteTrailingUtf8(raw.stdoutBuf)
        : raw.stdoutBuf;
      const stderrCheckBuf = stderrCut
        ? trimIncompleteTrailingUtf8(raw.stderrBuf)
        : raw.stderrBuf;

      if (isLikelyBinaryBuffer(stdoutCheckBuf) || isLikelyBinaryBuffer(stderrCheckBuf)) {
        return {
          exitCode: raw.exitCode,
          signal: raw.signal,
          timedOut: raw.timedOut,
          truncated:
            stdoutCut ||
            stderrCut ||
            raw.stdoutBuf.length > MAX_CAPTURE_BYTES ||
            raw.stderrBuf.length > MAX_CAPTURE_BYTES,
          outputWithheld: true,
          withheldReason: "binary-output",
          stdout: "",
          stderr: "",
          redactedMatches: 0,
        };
      }

      const unsafeTailChars = scrubber.maxVariantLength > 0 ? scrubber.maxVariantLength - 1 : 0;
      const scrubAndCap = (
        buf: Buffer,
        wasCut: boolean,
      ): { text: string; matches: number; truncated: boolean } => {
        const decoded = buf.toString("utf8");
        if (wasCut) {
          const safeEnd = findSafePrefixEnd(decoded, unsafeTailChars);
          const scrubbed = scrubber.scrubPrefix(decoded, safeEnd);
          const capped = truncateUtf8String(scrubbed.text, MAX_CAPTURE_BYTES);
          return { text: capped.text, matches: scrubbed.matches, truncated: true };
        }
        const scrubbed = scrubber.scrubString(decoded);
        const capped = truncateUtf8String(scrubbed.text, MAX_CAPTURE_BYTES);
        return { text: capped.text, matches: scrubbed.matches, truncated: capped.truncated };
      };

      const outResult = scrubAndCap(stdoutCheckBuf, stdoutCut);
      const errResult = scrubAndCap(stderrCheckBuf, stderrCut);

      return {
        exitCode: raw.exitCode,
        signal: raw.signal,
        timedOut: raw.timedOut,
        truncated: outResult.truncated || errResult.truncated,
        outputWithheld: false,
        stdout: outResult.text,
        stderr: errResult.text,
        redactedMatches: outResult.matches + errResult.matches,
      };
    } finally {
      raw.stdoutBuf.fill(0);
      raw.stderrBuf.fill(0);
    }
  } finally {
    stdinBuf?.fill(0);
    scrubber.clear();
    for (const buf of resolvedBuffers.values()) {
      buf.fill(0);
    }
    resolvedBuffers.clear();
    zeroGrantFields(grant.fields);
  }
}
