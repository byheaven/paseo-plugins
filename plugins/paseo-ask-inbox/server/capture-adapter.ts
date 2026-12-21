import { spawn } from "node:child_process";
import { z } from "zod";
import { quickCaptureItemSchema, type QuickCaptureItem } from "../shared/project-overview";
import { expandConfiguredPath } from "./markdown-writer";

const ADAPTER_TIMEOUT_MS = 30_000;
const ADAPTER_MAX_STDOUT_BYTES = 1024 * 1024;
const ADAPTER_UNSAFE_CMD_RE = /[\s;|&$`<>\\*?[\]{}()'"!\0]/;

export type CaptureAdapterRunner = (
  executablePath: string,
  args: readonly string[],
  stdinJson: string,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const adapterAddResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    deduplicated: z.boolean().default(false),
    item: quickCaptureItemSchema,
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
  }),
]);

const adapterListResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    recentCaptures: z.array(quickCaptureItemSchema),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
  }),
]);

const adapterUndoResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    removed: z.boolean(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
  }),
]);

function resolveAdapterExecutable(rawCommand: string): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = rawCommand.trim();
  if (!trimmed) return { ok: false, error: "未配置速记适配器命令" };
  if (ADAPTER_UNSAFE_CMD_RE.test(trimmed) || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed)) {
    return { ok: false, error: "速记适配器路径包含不安全字符" };
  }
  const expanded = expandConfiguredPath(trimmed);
  if (!expanded.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(expanded)) {
    return { ok: false, error: "速记适配器必须为绝对路径或 ~/ 路径" };
  }
  return { ok: true, path: expanded };
}

function defaultAdapterRunner(
  executablePath: string,
  args: readonly string[],
  stdinJson: string,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, [...args], {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error("速记适配器执行超时"));
    }, ADAPTER_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > ADAPTER_MAX_STDOUT_BYTES) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(new Error("速记适配器返回数据超出大小上限"));
        }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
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
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        reject(new Error(stderr || `速记适配器退出码 ${code ?? "unknown"}`));
        return;
      }
      resolve({ stdout, stderr });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(stdinJson, "utf8");
  });
}

async function invokeAdapterJson(
  rawCommand: string,
  flag: "--adapter-add" | "--adapter-list" | "--adapter-undo",
  payload: Record<string, unknown>,
  runner?: CaptureAdapterRunner,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const resolved = resolveAdapterExecutable(rawCommand);
  if (!resolved.ok) return resolved;
  const exec = runner ?? defaultAdapterRunner;
  try {
    const { stdout } = await exec(resolved.path, [flag], JSON.stringify(payload));
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { ok: false, error: "速记适配器未返回有效结果" };
    }
    return { ok: true, data: JSON.parse(trimmed) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "速记适配器调用失败",
    };
  }
}

export async function runCaptureAdapterAdd(
  command: string,
  params: { readonly text: string; readonly clientRequestId: string; readonly nowMs: number },
  runner?: CaptureAdapterRunner,
): Promise<{ ok: true; item: QuickCaptureItem; deduplicated: boolean } | { ok: false; error: string }> {
  const res = await invokeAdapterJson(command, "--adapter-add", params, runner);
  if (!res.ok) return res;
  const parsed = adapterAddResponseSchema.safeParse(res.data);
  if (!parsed.success) {
    return { ok: false, error: "速记适配器返回了无法识别的新增结果" };
  }
  return parsed.data;
}

export async function runCaptureAdapterList(
  command: string,
  params: { readonly limit: number; readonly nowMs: number },
  runner?: CaptureAdapterRunner,
): Promise<{ ok: true; recentCaptures: QuickCaptureItem[] } | { ok: false; error: string }> {
  const res = await invokeAdapterJson(command, "--adapter-list", params, runner);
  if (!res.ok) return res;
  const parsed = adapterListResponseSchema.safeParse(res.data);
  if (!parsed.success) {
    return { ok: false, error: "速记适配器返回了无法识别的列表结果" };
  }
  return parsed.data;
}

export async function runCaptureAdapterUndo(
  command: string,
  params: { readonly captureId: string; readonly nowMs: number },
  runner?: CaptureAdapterRunner,
): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
  const res = await invokeAdapterJson(command, "--adapter-undo", params, runner);
  if (!res.ok) return res;
  const parsed = adapterUndoResponseSchema.safeParse(res.data);
  if (!parsed.success) {
    return { ok: false, error: "速记适配器返回了无法识别的撤销结果" };
  }
  return parsed.data;
}
