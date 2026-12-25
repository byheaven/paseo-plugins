import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { resolvePaseoHome, resolvePluginDataDir } from "./paths";

const KEY_FILE_NAME = ".identity-hmac-key";
const KEY_BYTES = 32;

const cachedKeys = new Map<string, Promise<Buffer | null>>();

async function loadOrCreateLocalHmacKey(pluginDataDir: string): Promise<Buffer | null> {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  try {
    await mkdir(pluginDataDir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(pluginDataDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    if (uid !== null && dirStat.uid !== uid) return null;

    const keyPath = join(pluginDataDir, KEY_FILE_NAME);
    const readExisting = async (): Promise<Buffer | null> => {
      const flags =
        constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      let fh: Awaited<ReturnType<typeof open>> | null = null;
      try {
        fh = await open(keyPath, flags);
        const st = await fh.stat();
        if (!st.isFile() || (uid !== null && st.uid !== uid)) return null;
        if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
          await chmod(keyPath, 0o600).catch(() => {});
        }
        const hex = (await fh.readFile("utf8")).trim();
        if (!/^[0-9a-f]{64}$/i.test(hex)) return null;
        return Buffer.from(hex, "hex");
      } catch {
        return null;
      } finally {
        await fh?.close().catch(() => {});
      }
    };

    const existing = await readExisting();
    if (existing) return existing;

    const existingStat = await lstat(keyPath).catch(() => null);
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      return null;
    }

    const secret = randomBytes(KEY_BYTES);
    const tmp = join(pluginDataDir, `.${KEY_FILE_NAME}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(tmp, "wx", 0o600);
      await fh.writeFile(`${secret.toString("hex")}\n`, "utf8");
      if (process.platform !== "win32") {
        await fh.chmod(0o600).catch(() => {});
      }
      await fh.close();
      fh = null;
      // Only install if nobody raced us; if someone won the race, read their persisted key.
      try {
        const raced = await readExisting();
        if (raced) {
          await rm(tmp, { force: true }).catch(() => {});
          return raced;
        }
        await rename(tmp, keyPath);
      } catch {
        await rm(tmp, { force: true }).catch(() => {});
        return await readExisting();
      }
      return (await readExisting()) ?? secret;
    } catch {
      if (fh) await fh.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
      return await readExisting();
    }
  } catch {
    return null;
  }
}

export function getLocalIdentityHmacKey(pluginDataDir = resolvePluginDataDir()): Promise<Buffer | null> {
  const cached = cachedKeys.get(pluginDataDir);
  if (cached) return cached;
  const run = loadOrCreateLocalHmacKey(pluginDataDir).then((key) => {
    if (!key) cachedKeys.delete(pluginDataDir);
    return key;
  });
  cachedKeys.set(pluginDataDir, run);
  return run;
}

export function hashAnonymousAccountId(prefix: "acct" | "omp", rawId: string): string {
  const normalized = rawId.trim().toLowerCase();
  const digest = createHash("sha256").update(`${prefix}:${normalized}`).digest("hex").slice(0, 16);
  return `${prefix}:${digest}`;
}

export async function derivePersistentAntigravityIdentity(
  loginEmail: string,
  pluginDataDir?: string,
): Promise<{ identity: string; persistent: boolean } | null> {
  const clean = loginEmail.trim().toLowerCase();
  if (!clean) return null;
  const key = await getLocalIdentityHmacKey(pluginDataDir);
  if (!key) return null;
  const digest = createHmac("sha256", key).update(clean).digest("hex").slice(0, 32);
  return { identity: `agy:${digest}`, persistent: true };
}

export function isEphemeralAntigravityIdentity(identity: string | null | undefined): boolean {
  return typeof identity === "string" && identity.startsWith("ephemeral:");
}

export function isPersistentAntigravityIdentity(identity: string | null | undefined): boolean {
  return typeof identity === "string" && identity.length > 0 && !isEphemeralAntigravityIdentity(identity);
}

const agySettingsStrictSchema = z.object({ useG1Credits: z.literal(false) }).strict();

/**
 * Verifies in `<PASEO_HOME>/config.json` that the given Antigravity provider's launch command
 * explicitly enforces a single unambiguous `--settings '{"useG1Credits":false}'` flag (M3) so
 * waking or resuming work on it can never silently burn G1 paid credits (C2).
 * Rejects missing, duplicate, or ambiguous `--settings` arguments and fails closed on read errors.
 */
export async function hasAntigravityNoCreditsLaunch(
  providerId: string,
  paseoHome = resolvePaseoHome(),
): Promise<boolean> {
  try {
    const raw = await readFile(join(paseoHome, "config.json"), "utf8");
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
      agents?: { providers?: Record<string, { enabled?: unknown; command?: unknown }> };
    };
    const entry = parsed.agents?.providers?.[providerId];
    if (!entry || typeof entry !== "object" || entry.enabled === false) return false;
    if (!Array.isArray(entry.command) || entry.command.length < 2) return false;
    const cmd = entry.command;
    if (cmd[0] !== "agy") return false;

    const settingsValues: string[] = [];
    for (let i = 1; i < cmd.length; i += 1) {
      const arg = cmd[i];
      if (typeof arg !== "string") return false;
      if (arg === "--settings") {
        if (i + 1 >= cmd.length || typeof cmd[i + 1] !== "string") return false;
        settingsValues.push(cmd[i + 1] as string);
        i += 1;
      } else if (arg.startsWith("--settings=")) {
        settingsValues.push(arg.slice("--settings=".length));
      }
    }
    if (settingsValues.length !== 1) return false;
    const parsedSettings = agySettingsStrictSchema.safeParse(JSON.parse(settingsValues[0]!));
    return parsedSettings.success;
  } catch {
    return false;
  }
}
