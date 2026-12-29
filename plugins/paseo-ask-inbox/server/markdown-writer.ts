import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants as fsConstants } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  findMarkdownSection,
  spliceMarkdownSectionBody,
} from "../shared/project-overview";
import { isSensitivePath } from "./file-reader";

export const MAX_MARKDOWN_BYTES = 512 * 1024;
const MAX_BACKUPS_PER_FILE = 20;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;

export function resolvePaseoHome(override?: string): string {
  return override?.trim() || process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

export function expandConfiguredPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : "";
}

export function isSensitiveConfigPath(candidatePath: string): boolean {
  return isSensitivePath(resolve(candidatePath));
}

/** Rejects symlinks on any directory component below OS root canonical symlinks (/var, /tmp, /etc). */
async function hasUserSymlinkComponent(targetPath: string): Promise<boolean> {
  const OS_ROOT_SYMLINKS = new Set(["/var", "/tmp", "/etc"]);
  let cur = resolve(targetPath);
  const chain: string[] = [];
  while (true) {
    chain.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const seg = chain[i]!;
    if (OS_ROOT_SYMLINKS.has(seg)) continue;
    try {
      const st = await lstat(seg);
      if (st.isSymbolicLink()) return true;
    } catch {
      // Non-existent leaf allowed when allowMissing=true; existing parents were already checked.
      break;
    }
  }
  return false;
}

export async function validateConfiguredMarkdownPath(
  rawPath: string,
  options: { readonly allowMissing?: boolean } = {},
): Promise<
  | {
      ok: true;
      realPath: string;
      exists: boolean;
      size: number;
      mtimeMs: number;
      mode?: number;
      dev?: number;
      ino?: number;
    }
  | { ok: false; error: string }
> {
  const expanded = expandConfiguredPath(rawPath);
  if (!expanded) {
    return { ok: false, error: "路径配置无效，仅支持绝对路径或 ~/ 路径" };
  }
  if (isSensitiveConfigPath(expanded)) {
    return { ok: false, error: "出于安全策略，拒绝访问敏感目录或凭据文件" };
  }
  if (!MARKDOWN_EXT_RE.test(expanded)) {
    return { ok: false, error: "出于安全策略，仅允许读写 .md 或 .markdown 文档" };
  }
  if (await hasUserSymlinkComponent(expanded)) {
    return { ok: false, error: "出于安全策略，拒绝读写包含符号链接的路径" };
  }

  let lstatInfo;
  try {
    lstatInfo = await lstat(expanded);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" && options.allowMissing) {
      const parentDir = dirname(expanded);
      let realParent: string;
      try {
        realParent = await realpath(parentDir);
      } catch {
        return { ok: false, error: "目标文件所在目录不存在" };
      }
      if (isSensitiveConfigPath(realParent)) {
        return { ok: false, error: "目标目录解析到受限敏感路径，已拒绝" };
      }
      const candidateReal = join(realParent, basename(expanded));
      if (isSensitiveConfigPath(candidateReal)) {
        return { ok: false, error: "目标文件解析到受限敏感路径，已拒绝" };
      }
      return {
        ok: true,
        realPath: candidateReal,
        exists: false,
        size: 0,
        mtimeMs: 0,
      };
    }
    return { ok: false, error: "目标 Markdown 文件不存在或不可访问" };
  }

  if (lstatInfo.isSymbolicLink()) {
    return { ok: false, error: "出于安全策略，拒绝读写符号链接目标" };
  }
  if (!lstatInfo.isFile()) {
    return { ok: false, error: "目标路径不是普通文件" };
  }
  if (lstatInfo.size > MAX_MARKDOWN_BYTES) {
    return { ok: false, error: `文件超过大小上限（${Math.round(MAX_MARKDOWN_BYTES / 1024)} KiB）` };
  }

  let resolvedReal: string;
  try {
    resolvedReal = await realpath(expanded);
  } catch {
    return { ok: false, error: "无法解析目标文件真实路径" };
  }
  if (isSensitiveConfigPath(resolvedReal) || !MARKDOWN_EXT_RE.test(resolvedReal)) {
    return { ok: false, error: "文件真实路径不符合安全白名单，已拒绝" };
  }

  return {
    ok: true,
    realPath: resolvedReal,
    exists: true,
    size: lstatInfo.size,
    mtimeMs: lstatInfo.mtimeMs,
    mode: lstatInfo.mode,
    dev: lstatInfo.dev,
    ino: lstatInfo.ino,
  };
}

/** H3: Opens with O_NOFOLLOW and reads via the verified file descriptor so stat & read target the exact same inode. */
async function readNoFollowFile(
  realPath: string,
): Promise<{ content: string; mode: number; mtimeMs: number; dev: number; ino: number }> {
  const flags =
    fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  const fh = await open(realPath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error("目标路径不是普通文件");
    }
    if (st.size > MAX_MARKDOWN_BYTES) {
      throw new Error(`文件超过大小上限（${Math.round(MAX_MARKDOWN_BYTES / 1024)} KiB）`);
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const res = await fh.read(buf, offset, st.size - offset, offset);
      if (res.bytesRead === 0) break;
      offset += res.bytesRead;
    }
    const content = buf.subarray(0, offset).toString("utf8");
    if (!Buffer.from(content).equals(buf.subarray(0, offset))) throw new Error("Markdown 文件编码无效，请使用 UTF-8");
    return {
      content,
      mode: st.mode,
      mtimeMs: st.mtimeMs,
      dev: st.dev,
      ino: st.ino,
    };
  } finally {
    await fh.close();
  }
}

function slugForPath(realPath: string): string {
  const hash = createHash("sha256").update(realPath).digest("hex").slice(0, 12);
  const name = basename(realPath).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 32);
  return `${name}-${hash}`;
}

// Node rename discards the destination. Exchange keeps the exact displaced inode
// inspectable, including a replacement made after the last no-follow read.
const runHelper = promisify(execFile);
const EXCHANGE = `
import ctypes, os, sys
libc = ctypes.CDLL(None)
stage, live = map(os.fsencode, sys.argv[1:])
if sys.platform == "darwin":
    result = libc.renamex_np(stage, live, 2)  # RENAME_SWAP
elif sys.platform == "linux" and hasattr(libc, "renameat2"):
    result = libc.renameat2(-100, stage, -100, live, 2)  # AT_FDCWD, RENAME_EXCHANGE
else:
    os._exit(42)
os._exit(0 if result == 0 else 42)
`;

function exchangePath(realPath: string): string {
  return join(dirname(realPath), `.${slugForPath(realPath)}.paseo-swap`);
}

function exchangeConflict(path: string): string {
  return `检测到文件交换冲突或中断，请保留原文件与同目录的 ${basename(path)}，按插件说明核对事务日志后恢复`;
}

async function hasPendingExchange(realPath: string): Promise<boolean> {
  try {
    await lstat(exchangePath(realPath));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

const LOCK_STALE_MS = 15_000;
const LOCK_TIMEOUT_MS = 5_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export async function withCrossProcessLock<T>(
  lockKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const uidTag = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const lockDir = join(tmpdir(), `paseo-ask-inbox-locks-${uidTag}`);
  await mkdir(lockDir, { recursive: true, mode: 0o700 });
  const lockPath = join(lockDir, `${slugForPath(lockKey)}.lock`);
  const token = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const fh = await open(
        lockPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }), "utf8");
      } finally {
        await fh.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;

      try {
        const raw = await readFile(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number; at?: number };
        const ageMs = typeof parsed.at === "number" ? Date.now() - parsed.at : Number.POSITIVE_INFINITY;
        const ownerDead = typeof parsed.pid === "number" && !isProcessAlive(parsed.pid);
        if (ageMs > LOCK_STALE_MS || ownerDead) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        const st = await stat(lockPath).catch(() => null);
        if (!st || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      }

      if (Date.now() >= deadline) {
        throw new Error("文件正被其他写入操作占用，请稍后重试");
      }
      attempt += 1;
      const delayMs = Math.min(40, 4 * attempt) + Math.floor(Math.random() * 6);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  try {
    return await task();
  } finally {
    try {
      const current = await readFile(lockPath, "utf8");
      if (current.includes(token)) {
        await unlink(lockPath).catch(() => {});
      }
    } catch {
      // Already removed.
    }
  }
}

export class SerializedMarkdownWriter {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly paseoHome?: string;

  constructor(options?: { readonly paseoHome?: string }) {
    this.paseoHome = options?.paseoHome;
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(
      () => withCrossProcessLock(key, task),
      () => withCrossProcessLock(key, task),
    );
    const tail = next.then(
      () => {
        if (this.queues.get(key) === tail) this.queues.delete(key);
      },
      () => {
        if (this.queues.get(key) === tail) this.queues.delete(key);
      },
    );
    this.queues.set(key, tail);
    return next;
  }

  private async saveBackup(realPath: string, content: string): Promise<string | null> {
    try {
      const backupDir = join(
        resolvePaseoHome(this.paseoHome),
        "plugin-data",
        "paseo-ask-inbox",
        "backups",
        slugForPath(realPath),
      );
      await mkdir(backupDir, { recursive: true, mode: 0o700 });
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const digest = sha256Text(content).slice(0, 10);
      const backupPath = join(backupDir, `${ts}-${digest}.md`);
      await writeFile(backupPath, content, { encoding: "utf8", mode: 0o600 });

      const entries = (await readdir(backupDir)).sort();
      if (entries.length > MAX_BACKUPS_PER_FILE) {
        const toRemove = entries.slice(0, entries.length - MAX_BACKUPS_PER_FILE);
        await Promise.all(
          toRemove.map((name) => rm(join(backupDir, name), { force: true }).catch(() => {})),
        );
      }
      return backupPath;
    } catch {
      return null;
    }
  }

  private async atomicCreateExclusive(
    realPath: string,
    content: string,
    preserveMode?: number,
    guardBeforeCommit?: () => string | null,
  ): Promise<
    | { ok: true }
    | { ok: false; kind: "conflict"; currentContent: string; currentFullRevision: string }
    | { ok: false; kind: "error"; error: string }
  > {
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > MAX_MARKDOWN_BYTES) {
      return {
        ok: false,
        kind: "error",
        error: `写入内容超过大小上限（${Math.round(MAX_MARKDOWN_BYTES / 1024)} KiB）`,
      };
    }
    const lateGuard = guardBeforeCommit?.();
    if (lateGuard) return { ok: false, kind: "error", error: lateGuard };

    const mode = typeof preserveMode === "number" ? preserveMode & 0o777 : 0o644;
    try {
      await writeFile(realPath, content, { encoding: "utf8", flag: "wx", mode });
      return { ok: true };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        const latest = await readNoFollowFile(realPath);
        return {
          ok: false,
          kind: "conflict",
          currentContent: latest.content,
          currentFullRevision: sha256Text(latest.content),
        };
      }
      throw err;
    }
  }

  private async atomicReplaceChecked(params: {
    readonly realPath: string;
    readonly content: string;
    readonly preserveMode?: number;
    readonly expectedFullRevision: string;
    readonly expectedDev?: number;
    readonly expectedIno?: number;
    readonly guardBeforeCommit?: () => string | null;
  }): Promise<
    | { ok: true }
    | { ok: false; kind: "conflict"; currentContent: string; currentFullRevision: string }
    | { ok: false; kind: "error"; error: string }
  > {
    const byteLen = Buffer.byteLength(params.content, "utf8");
    if (byteLen > MAX_MARKDOWN_BYTES) {
      return {
        ok: false,
        kind: "error",
        error: `写入内容超过大小上限（${Math.round(MAX_MARKDOWN_BYTES / 1024)} KiB）`,
      };
    }
    const tmpPath = exchangePath(params.realPath);
    const mode = typeof params.preserveMode === "number" ? params.preserveMode & 0o777 : 0o644;
    let stage;
    try {
      stage = await open(tmpPath, "wx", mode);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        return { ok: false, kind: "error", error: exchangeConflict(tmpPath) };
      }
      throw err;
    }
    const matches = (file: Awaited<ReturnType<typeof readNoFollowFile>>) =>
      (params.expectedDev === undefined || file.dev === params.expectedDev) &&
      (params.expectedIno === undefined || file.ino === params.expectedIno) &&
      sha256Text(file.content) === params.expectedFullRevision;

    let safeToRemove = true;
    try {
      try {
        await stage.writeFile(params.content, "utf8");
        if (params.preserveMode !== undefined) await stage.chmod(mode);
      } finally {
        await stage.close();
      }
      const latest = await readNoFollowFile(params.realPath);
      if (!matches(latest)) {
        return {
          ok: false,
          kind: "conflict",
          currentContent: latest.content,
          currentFullRevision: sha256Text(latest.content),
        };
      }
      const lateGuard = params.guardBeforeCommit?.();
      if (lateGuard) return { ok: false, kind: "error", error: lateGuard };

      // A killed helper may already have exchanged the paths. Never unlink on ambiguity.
      safeToRemove = false;
      try {
        await runHelper("python3", ["-I", "-S", "-c", EXCHANGE, tmpPath, params.realPath], {
          timeout: 4_000,
        });
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code === "ENOENT" || code === "EACCES" || code === 42) {
          safeToRemove = true;
          return { ok: false, kind: "error", error: "无法原子交换文件，请检查 Python 3 和文件系统的交换支持" };
        }
        return { ok: false, kind: "error", error: exchangeConflict(tmpPath) };
      }
      const displaced = await readNoFollowFile(tmpPath).catch(() => null);
      if (!displaced || !matches(displaced)) {
        return { ok: false, kind: "error", error: exchangeConflict(tmpPath) };
      }
      safeToRemove = true;
      const installed = await readNoFollowFile(params.realPath).catch(() => null);
      if (!installed || installed.content !== params.content) {
        return { ok: false, kind: "error", error: "写入时文件被其他进程更新，请重新核对" };
      }
      return { ok: true };
    } finally {
      if (safeToRemove) await unlink(tmpPath);
    }
  }

  async readFileChecked(
    rawPath: string,
    options?: { readonly allowMissing?: boolean; readonly waitForExchange?: boolean },
  ): Promise<
    | {
        ok: true;
        realPath: string;
        exists: boolean;
        content: string;
        fullRevision: string;
        mtimeMs: number;
        mode?: number;
        dev?: number;
        ino?: number;
      }
    | { ok: false; error: string }
  > {
    const valid = await validateConfiguredMarkdownPath(rawPath, options);
    if (!valid.ok) return valid;
    if (!valid.exists) {
      return {
        ok: true,
        realPath: valid.realPath,
        exists: false,
        content: "",
        fullRevision: sha256Text(""),
        mtimeMs: 0,
      };
    }
    try {
      const loaded = await readNoFollowFile(valid.realPath);
      // Wait out an active save. Never publish its unverified post-image as confirmed.
      if (options?.waitForExchange && await hasPendingExchange(valid.realPath)) {
        const settled = await this.runLockedTransaction({
          rawPath,
          allowCreate: options.allowMissing,
          run: ({ readCurrent }) => readCurrent(),
        });
        return settled.ok ? settled.value : settled;
      }
      if (
        valid.dev !== undefined &&
        valid.ino !== undefined &&
        (loaded.dev !== valid.dev || loaded.ino !== valid.ino)
      ) {
        return { ok: false, error: "读取期间检测到目标文件身份变化，请重试" };
      }
      return {
        ok: true,
        realPath: valid.realPath,
        exists: true,
        content: loaded.content,
        fullRevision: sha256Text(loaded.content),
        mtimeMs: loaded.mtimeMs,
        mode: loaded.mode,
        dev: loaded.dev,
        ino: loaded.ino,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "读取 Markdown 文件失败" };
    }
  }

  async writeFull(params: {
    readonly rawPath: string;
    readonly nextContent: string;
    readonly expectedFullRevision: string;
    readonly allowCreate?: boolean;
    readonly guardBeforeCommit?: () => string | null;
  }): Promise<
    | { status: "saved"; fullRevision: string; backupPath: string | null }
    | { status: "conflict"; currentContent: string; currentFullRevision: string; error: string }
    | { status: "error"; error: string }
  > {
    const pre = await validateConfiguredMarkdownPath(params.rawPath, {
      allowMissing: params.allowCreate,
    });
    if (!pre.ok) return { status: "error", error: pre.error };

    return this.enqueue(pre.realPath, async () => {
      const guardErr = params.guardBeforeCommit?.();
      if (guardErr) return { status: "error", error: guardErr };

      const checked = await this.readFileChecked(params.rawPath, {
        allowMissing: params.allowCreate,
      });
      if (!checked.ok) return { status: "error", error: checked.error };

      if (checked.fullRevision !== params.expectedFullRevision) {
        return {
          status: "conflict",
          currentContent: checked.content,
          currentFullRevision: checked.fullRevision,
          error: "文件已被外部（如 Obsidian 同步）修改，请先核对最新内容后再保存",
        };
      }

      const backupPath = checked.exists
        ? await this.saveBackup(checked.realPath, checked.content)
        : null;

      const writeOutcome = checked.exists
        ? await this.atomicReplaceChecked({
            realPath: checked.realPath,
            content: params.nextContent,
            preserveMode: checked.mode,
            expectedFullRevision: params.expectedFullRevision,
            expectedDev: checked.dev,
            expectedIno: checked.ino,
            guardBeforeCommit: params.guardBeforeCommit,
          })
        : await this.atomicCreateExclusive(
            checked.realPath,
            params.nextContent,
            checked.mode,
            params.guardBeforeCommit,
          );
      if (!writeOutcome.ok) {
        if (writeOutcome.kind === "conflict") {
          return {
            status: "conflict",
            currentContent: writeOutcome.currentContent,
            currentFullRevision: writeOutcome.currentFullRevision,
            error: "写入前检测到文件刚被外部修改，已中止覆盖",
          };
        }
        return { status: "error", error: writeOutcome.error };
      }
      return {
        status: "saved",
        fullRevision: sha256Text(params.nextContent),
        backupPath,
      };
    });
  }

  async writeSection(params: {
    readonly rawPath: string;
    readonly sectionHeading: string;
    readonly nextBody: string;
    readonly expectedFullRevision: string;
    readonly expectedSectionRevision?: string;
    readonly guardBeforeCommit?: () => string | null;
  }): Promise<
    | { status: "saved"; fullRevision: string; sectionRevision: string; backupPath: string | null }
    | {
        status: "conflict";
        currentContent: string;
        currentFullRevision: string;
        currentSectionRevision: string;
        error: string;
      }
    | { status: "error"; error: string }
  > {
    const pre = await validateConfiguredMarkdownPath(params.rawPath);
    if (!pre.ok) return { status: "error", error: pre.error };

    return this.enqueue(pre.realPath, async () => {
      const guardErr = params.guardBeforeCommit?.();
      if (guardErr) return { status: "error", error: guardErr };

      const checked = await this.readFileChecked(params.rawPath);
      if (!checked.ok) return { status: "error", error: checked.error };

      const currentSec = findMarkdownSection(checked.content, params.sectionHeading);
      if (currentSec.status !== "found") {
        return { status: "error", error: currentSec.reason };
      }
      const currentSectionRevision = sha256Text(currentSec.sectionText);

      const fullMatches = checked.fullRevision === params.expectedFullRevision;
      const sectionMatches =
        Boolean(params.expectedSectionRevision) &&
        currentSectionRevision === params.expectedSectionRevision;

      if (!fullMatches && !sectionMatches) {
        return {
          status: "conflict",
          currentContent: currentSec.body,
          currentFullRevision: checked.fullRevision,
          currentSectionRevision,
          error: "目标章节已被外部修改，请先核对最新内容后再保存",
        };
      }

      const spliced = spliceMarkdownSectionBody(
        checked.content,
        params.sectionHeading,
        params.nextBody,
      );
      if (!spliced.ok) {
        return { status: "error", error: spliced.error };
      }

      const backupPath = await this.saveBackup(checked.realPath, checked.content);

      const writeOutcome = await this.atomicReplaceChecked({
        realPath: checked.realPath,
        content: spliced.content,
        preserveMode: checked.mode,
        expectedFullRevision: checked.fullRevision,
        expectedDev: checked.dev,
        expectedIno: checked.ino,
        guardBeforeCommit: params.guardBeforeCommit,
      });
      if (!writeOutcome.ok) {
        if (writeOutcome.kind === "conflict") {
          const latestSec = findMarkdownSection(writeOutcome.currentContent, params.sectionHeading);
          return {
            status: "conflict",
            currentContent: latestSec.status === "found" ? latestSec.body : "",
            currentFullRevision: writeOutcome.currentFullRevision,
            currentSectionRevision:
              latestSec.status === "found" ? sha256Text(latestSec.sectionText) : "",
            error: "写入前检测到文件刚被外部修改，已中止覆盖",
          };
        }
        return { status: "error", error: writeOutcome.error };
      }

      const savedSec = findMarkdownSection(spliced.content, params.sectionHeading);
      return {
        status: "saved",
        fullRevision: sha256Text(spliced.content),
        sectionRevision: savedSec.status === "found" ? sha256Text(savedSec.sectionText) : "",
        backupPath,
      };
    });
  }

  async updateWithTransform<TExtra = undefined>(params: {
    readonly rawPath: string;
    readonly expectedFullRevision?: string;
    readonly allowCreate?: boolean;
    readonly guardBeforeCommit?: () => string | null;
    readonly transform: (
      currentContent: string,
      exists: boolean,
    ) => { ok: true; nextContent: string; extra?: TExtra } | { ok: false; error: string };
  }): Promise<
    | { status: "saved"; fullRevision: string; content: string; backupPath: string | null; extra?: TExtra }
    | { status: "conflict"; currentContent: string; currentFullRevision: string; error: string }
    | { status: "error"; error: string }
  > {
    const pre = await validateConfiguredMarkdownPath(params.rawPath, {
      allowMissing: params.allowCreate,
    });
    if (!pre.ok) return { status: "error", error: pre.error };

    return this.enqueue(pre.realPath, async () => {
      const guardErr = params.guardBeforeCommit?.();
      if (guardErr) return { status: "error", error: guardErr };

      const checked = await this.readFileChecked(params.rawPath, {
        allowMissing: params.allowCreate,
      });
      if (!checked.ok) return { status: "error", error: checked.error };

      if (params.expectedFullRevision && checked.fullRevision !== params.expectedFullRevision) {
        return {
          status: "conflict",
          currentContent: checked.content,
          currentFullRevision: checked.fullRevision,
          error: "总览文件刚刚有更新，请刷新后再试",
        };
      }

      const res = params.transform(checked.content, checked.exists);
      if (!res.ok) return { status: "error", error: res.error };

      if (res.nextContent === checked.content && checked.exists) {
        return {
          status: "saved",
          fullRevision: checked.fullRevision,
          content: checked.content,
          backupPath: null,
          extra: res.extra,
        };
      }

      const backupPath = checked.exists
        ? await this.saveBackup(checked.realPath, checked.content)
        : null;

      const writeOutcome = checked.exists
        ? await this.atomicReplaceChecked({
            realPath: checked.realPath,
            content: res.nextContent,
            preserveMode: checked.mode,
            expectedFullRevision: checked.fullRevision,
            expectedDev: checked.dev,
            expectedIno: checked.ino,
            guardBeforeCommit: params.guardBeforeCommit,
          })
        : await this.atomicCreateExclusive(
            checked.realPath,
            res.nextContent,
            checked.mode,
            params.guardBeforeCommit,
          );
      if (!writeOutcome.ok) {
        if (writeOutcome.kind === "conflict") {
          return {
            status: "conflict",
            currentContent: writeOutcome.currentContent,
            currentFullRevision: writeOutcome.currentFullRevision,
            error: checked.exists
              ? "写入前检测到文件刚被外部修改，已中止覆盖"
              : "文件在写入前已被创建，请重试",
          };
        }
        return { status: "error", error: writeOutcome.error };
      }

      return {
        status: "saved",
        fullRevision: sha256Text(res.nextContent),
        content: res.nextContent,
        backupPath,
        extra: res.extra,
      };
    });
  }

  /**
   * Runs a multi-artifact transaction (e.g., WAL journal + Markdown atomic replace + ledger/baseline finalize)
   * strictly inside the single per-file in-process + cross-process lock.
   */
  async runLockedTransaction<T>(params: {
    readonly rawPath: string;
    readonly allowCreate?: boolean;
    readonly guardBeforeCommit?: () => string | null;
    readonly run: (ctx: {
      readonly realPath: string;
      readonly readCurrent: () => ReturnType<SerializedMarkdownWriter["readFileChecked"]>;
      readonly writeChecked: (args: {
        readonly current: {
          readonly exists: boolean;
          readonly realPath: string;
          readonly fullRevision: string;
          readonly mode?: number;
          readonly dev?: number;
          readonly ino?: number;
          readonly content: string;
        };
        readonly nextContent: string;
      }) => Promise<
        | { status: "saved"; fullRevision: string; backupPath: string | null }
        | { status: "conflict"; currentContent: string; currentFullRevision: string; error: string }
        | { status: "error"; error: string }
      >;
    }) => Promise<T>;
  }): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    const pre = await validateConfiguredMarkdownPath(params.rawPath, {
      allowMissing: params.allowCreate,
    });
    if (!pre.ok) return { ok: false, error: pre.error };

    return this.enqueue(pre.realPath, async () => {
      const guardErr = params.guardBeforeCommit?.();
      if (guardErr) return { ok: false, error: guardErr };

      // A leftover exchange must be reconciled before a matching post-image can finalize a WAL.
      if (await hasPendingExchange(pre.realPath)) {
        return { ok: false, error: exchangeConflict(exchangePath(pre.realPath)) };
      }

      const value = await params.run({
        realPath: pre.realPath,
        readCurrent: () =>
          this.readFileChecked(params.rawPath, { allowMissing: params.allowCreate }),
        writeChecked: async ({ current, nextContent }) => {
          if (nextContent === current.content && current.exists) {
            return { status: "saved", fullRevision: current.fullRevision, backupPath: null };
          }
          const backupPath = current.exists
            ? await this.saveBackup(current.realPath, current.content)
            : null;
          const writeOutcome = current.exists
            ? await this.atomicReplaceChecked({
                realPath: current.realPath,
                content: nextContent,
                preserveMode: current.mode,
                expectedFullRevision: current.fullRevision,
                expectedDev: current.dev,
                expectedIno: current.ino,
                guardBeforeCommit: params.guardBeforeCommit,
              })
            : await this.atomicCreateExclusive(
                current.realPath,
                nextContent,
                current.mode,
                params.guardBeforeCommit,
              );
          if (!writeOutcome.ok) {
            if (writeOutcome.kind === "conflict") {
              return {
                status: "conflict",
                currentContent: writeOutcome.currentContent,
                currentFullRevision: writeOutcome.currentFullRevision,
                error: current.exists
                  ? "写入前检测到文件刚被外部修改，已中止覆盖"
                  : "文件在写入前已被创建，请重试",
              };
            }
            return { status: "error", error: writeOutcome.error };
          }
          return { status: "saved", fullRevision: sha256Text(nextContent), backupPath };
        },
      });
      return { ok: true, value };
    });
  }
}
