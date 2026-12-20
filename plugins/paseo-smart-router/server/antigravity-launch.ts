import { access, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { resolvePaseoHome } from "./paths";

export async function antigravitySessionWrap(
  provider: string, home = resolvePaseoHome(),
): Promise<[string, ...string[]] | undefined> {
  if (provider !== "antigravity" || process.platform === "win32") return;
  let config;
  try {
    config = JSON.parse((await readFile(join(home, "config.json"), "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Cannot read the Antigravity launch policy");
  }
  if (config.agents?.providers?.antigravity?.env?.PASEO_AGY_SESSION_GUARD !== "1") return;
  const root = config.plugins?.["paseo-smart-router"]?.path;
  if (typeof root !== "string" || !isAbsolute(root)) throw new Error("Missing Smart Router installation path");
  const script = join(root, "server", "antigravity-session.mjs");
  await access(script);
  return ["/usr/bin/env", "node", script];
}
