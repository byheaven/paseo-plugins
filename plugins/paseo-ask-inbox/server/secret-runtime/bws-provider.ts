import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BWS_SECRET_UUID_RE,
  type BwsSecretMetadata,
} from "../../shared/secret-request";
import type { HostKeychainStore } from "./keychain";
import { SecretScrubber } from "./secret-scrubber";

const BWS_TIMEOUT_MS = 15_000;
const BWS_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const BWS_META_CACHE_TTL_MS = 30_000;

export interface BwsCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type BwsCommandRunner = (
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<BwsCommandResult>;

const DEFAULT_BWS_SERVER_BASE = "https://vault.bitwarden.com";

async function buildIsolatedBwsConfigToml(): Promise<string> {
  // Preserve non-secret server URL settings from the user's bws config if present, while
  // always forcing state_opt_out = "true" in an ephemeral 0600 config file.
  const lines = ["[profiles.default]", 'state_opt_out = "true"'];
  const envUrl = process.env.BWS_SERVER_URL?.trim();
  let hasServerEndpoint = false;
  if (envUrl && /^https?:\/\/[^\s"]+$/i.test(envUrl)) {
    lines.push(`server_base = ${JSON.stringify(envUrl)}`);
    hasServerEndpoint = true;
  } else {
    const userConfigPath = join(homedir(), ".config", "bws", "config");
    try {
      const raw = await readFile(userConfigPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const match = /^\s*(server_base|server_api|server_identity)\s*=\s*"([^"\r\n]+)"\s*$/.exec(
          line,
        );
        if (match && /^https?:\/\//i.test(match[2]!)) {
          lines.push(`${match[1]} = ${JSON.stringify(match[2])}`);
          hasServerEndpoint = true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("BWS_CONFIG_READ_FAILED: Check Bitwarden config permissions before retrying.");
      }
    }
  }
  if (!hasServerEndpoint) {
    lines.push(`server_base = ${JSON.stringify(DEFAULT_BWS_SERVER_BASE)}`);
  }
  return `${lines.join("\n")}\n`;
}

function expandBinaryPath(raw: string): string {
  const trimmed = raw.trim() || "bws";
  if (trimmed.startsWith("~/")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (!trimmed.includes("/")) {
    const home = homedir();
    const candidates = [
      join(home, ".local", "bin", trimmed),
      `/opt/homebrew/bin/${trimmed}`,
      `/usr/local/bin/${trimmed}`,
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return trimmed;
}

function defaultBwsRunner(
  binary: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<BwsCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("Bitwarden Secrets Manager (`bws`) timed out."));
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length <= BWS_MAX_OUTPUT_BYTES) {
        stdout += chunk;
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 32_768) stderr += chunk;
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

class MissingBwsToken extends Error {}

export class BwsSecretProvider {
  private readonly keychain: HostKeychainStore;
  private readonly getBinary: () => string;
  private readonly getTokenService: () => string;
  private readonly runner: BwsCommandRunner;
  private readonly now: () => number;
  private cachedMeta: { fetchedAtMs: number; available: boolean; error?: string; items: BwsSecretMetadata[] } | null =
    null;

  constructor(options: {
    readonly keychain: HostKeychainStore;
    readonly getBinary: () => string;
    readonly getTokenService: () => string;
    readonly runner?: BwsCommandRunner;
    readonly now?: () => number;
  }) {
    this.keychain = options.keychain;
    this.getBinary = options.getBinary;
    this.getTokenService = options.getTokenService;
    this.runner = options.runner ?? defaultBwsRunner;
    this.now = options.now ?? Date.now;
  }

  invalidateCache(): void {
    this.cachedMeta = null;
  }

  peekStatus(): { error?: string; available: boolean; itemCount: number | null } {
    if (!this.cachedMeta) return { available: false, itemCount: null };
    return {
      available: this.cachedMeta.available,
      ...(this.cachedMeta.error ? { error: this.cachedMeta.error } : {}),
      itemCount: this.cachedMeta.available ? this.cachedMeta.items.length : null,
    };
  }

  private async runWithTempConfig<T>(
    work: (binary: string, env: Record<string, string>, scrubber: SecretScrubber) => Promise<T>,
  ): Promise<T> {
    const tokenBuf =
      typeof this.keychain.readGenericSecret === "function"
        ? await this.keychain.readGenericSecret(this.getTokenService())
        : await this.keychain.readPassword(this.getTokenService());
    if (!tokenBuf || tokenBuf.length === 0) {
      tokenBuf?.fill(0);
      throw new MissingBwsToken("BWS_TOKEN_MISSING: Bitwarden Secrets access token is not configured in Keychain.");
    }
    const tokenStr = tokenBuf.toString("utf8").trim();
    tokenBuf.fill(0);
    if (!tokenStr) {
      throw new MissingBwsToken("BWS_TOKEN_MISSING: Bitwarden Secrets access token is empty.");
    }

    const scrubber = new SecretScrubber();
    scrubber.add(tokenStr);
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-bws-cfg-"));
    const configPath = join(tempDir, "config");
    try {
      const configToml = await buildIsolatedBwsConfigToml();
      await writeFile(configPath, configToml, {
        mode: 0o600,
        encoding: "utf8",
      });
      const binary = expandBinaryPath(this.getBinary());
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        HOME: process.env.HOME ?? "",
        BWS_ACCESS_TOKEN: tokenStr,
        BWS_CONFIG_FILE: configPath,
      };
      if (process.env.HTTPS_PROXY) env.HTTPS_PROXY = process.env.HTTPS_PROXY;
      if (process.env.HTTP_PROXY) env.HTTP_PROXY = process.env.HTTP_PROXY;
      if (process.env.ALL_PROXY) env.ALL_PROXY = process.env.ALL_PROXY;
      if (process.env.NO_PROXY) env.NO_PROXY = process.env.NO_PROXY;
      if (process.env.SSL_CERT_FILE) env.SSL_CERT_FILE = process.env.SSL_CERT_FILE;
      return await work(binary, env, scrubber);
    } finally {
      scrubber.clear();
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async listSecrets(options?: { readonly forceRefresh?: boolean }): Promise<{
    readonly available: boolean;
    readonly items: BwsSecretMetadata[];
    readonly error?: string;
  }> {
    const nowMs = this.now();
    if (
      !options?.forceRefresh &&
      this.cachedMeta &&
      nowMs - this.cachedMeta.fetchedAtMs < BWS_META_CACHE_TTL_MS
    ) {
      return {
        available: this.cachedMeta.available,
        ...(this.cachedMeta.error ? { error: this.cachedMeta.error } : {}),
        items: [...this.cachedMeta.items],
      };
    }

    try {
      const items = await this.runWithTempConfig(async (binary, env, scrubber) => {
        const [secretsRes, projectsRes] = await Promise.all([
          this.runner(binary, ["secret", "list", "-o", "json", "-c", "no"], env, BWS_TIMEOUT_MS),
          this.runner(binary, ["project", "list", "-o", "json", "-c", "no"], env, BWS_TIMEOUT_MS).catch(
            () => null,
          ),
        ]);
        if (secretsRes.code !== 0) {
          throw new Error(scrubber.scrubString(secretsRes.stderr || "bws secret list failed").text);
        }
        const projectNameById = new Map<string, string>();
        if (projectsRes && projectsRes.code === 0) {
          try {
            const rawProjects = JSON.parse(projectsRes.stdout);
            if (Array.isArray(rawProjects)) {
              for (const proj of rawProjects) {
                if (
                  proj &&
                  typeof proj === "object" &&
                  typeof proj.id === "string" &&
                  typeof proj.name === "string" &&
                  proj.name.trim()
                ) {
                  projectNameById.set(proj.id, proj.name.trim());
                }
              }
            }
          } catch {
            // Optional project names; ignore malformed project list.
          }
        }
        const rawList = JSON.parse(secretsRes.stdout);
        if (!Array.isArray(rawList)) {
          throw new Error("Unexpected response format from bws secret list.");
        }
        // Strip `.value` and `.note` immediately so neither ever leaves server memory.
        const metadata: BwsSecretMetadata[] = [];
        for (const entry of rawList) {
          if (!entry || typeof entry !== "object") continue;
          const id = typeof entry.id === "string" ? entry.id.trim() : "";
          const key = typeof entry.key === "string" ? entry.key.trim() : "";
          if (!BWS_SECRET_UUID_RE.test(id) || !key) continue;
          const projectId =
            typeof entry.projectId === "string" && entry.projectId.trim()
              ? entry.projectId.trim()
              : null;
          const updatedAt =
            typeof entry.revisionDate === "string" && entry.revisionDate.trim()
              ? entry.revisionDate.trim()
              : null;
          metadata.push({
            id,
            key,
            projectId,
            ...(projectId && projectNameById.has(projectId)
              ? { projectName: projectNameById.get(projectId)! }
              : {}),
            ...(updatedAt ? { updatedAt } : {}),
          });
        }
        metadata.sort((a, b) => a.key.localeCompare(b.key));
        return metadata;
      });
      this.cachedMeta = { fetchedAtMs: nowMs, available: true, items };
      return { available: true, items: [...items] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const error = err instanceof MissingBwsToken ? undefined
        : msg.startsWith("KEYCHAIN_LOCKED:") ? "KEYCHAIN_LOCKED: Unlock Login Keychain and retry."
        : msg.startsWith("KEYCHAIN_READ_FAILED:") ? "KEYCHAIN_READ_FAILED: Check Login Keychain access and retry."
        : "BWS_READ_FAILED: Check Bitwarden access and retry.";
      this.cachedMeta = { fetchedAtMs: nowMs, available: false, items: [], error };
      return { available: false, items: [], error };
    }
  }

  async fetchSecretValue(secretId: string): Promise<Buffer> {
    const cleanId = secretId.trim();
    if (!BWS_SECRET_UUID_RE.test(cleanId)) {
      throw new Error("Invalid Bitwarden secret UUID.");
    }
    return this.runWithTempConfig(async (binary, env, scrubber) => {
      const res = await this.runner(
        binary,
        ["secret", "get", cleanId, "-o", "json", "-c", "no"],
        env,
        BWS_TIMEOUT_MS,
      );
      if (res.code !== 0) {
        throw new Error(scrubber.scrubString(res.stderr || "bws secret get failed").text);
      }
      const parsed = JSON.parse(res.stdout) as { value?: unknown };
      if (typeof parsed?.value !== "string" || parsed.value.length === 0) {
        throw new Error("Bitwarden secret entry contains no usable value.");
      }
      return Buffer.from(parsed.value, "utf8");
    });
  }
}
