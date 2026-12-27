import { access, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { resolvePaseoHome } from "./paths";

interface AntigravityLaunch {
  noCredits: boolean;
  geminiDir?: string;
  appDataDir?: string;
}

// The built-in launch is observable without settings. Only an explicit false permits strict work.
export function parseAntigravityLaunch(command: unknown): AntigravityLaunch | null {
  if (!Array.isArray(command) || command[0] !== "agy" || !command.every(arg => typeof arg === "string")) {
    return null;
  }
  const result: AntigravityLaunch = { noCredits: false };
  const seen = new Set<string>();
  for (let i = 1; i < command.length; i++) {
    const arg: string = command[i];
    if (arg === "--") return null;
    const eq = arg.indexOf("=");
    const key = eq < 0 ? arg : arg.slice(0, eq);
    if (seen.has(key)) return null;
    seen.add(key);
    if (arg === "acp" || arg === "--disable-telemetry") continue;
    if (key !== "--settings" && key !== "--gemini-dir" && key !== "--app-data-dir") return null;
    const value: string | undefined = eq < 0 ? command[++i] : arg.slice(eq + 1);
    if (!value?.trim() || value.startsWith("-")) return null;
    if (key === "--settings") {
      // JSON.parse alone accepts duplicate keys, whose precedence may differ in the launcher.
      if (seen.has("acp") || !/^[ \t\r\n]*\{[ \t\r\n]*"useG1Credits"[ \t\r\n]*:[ \t\r\n]*false[ \t\r\n]*\}[ \t\r\n]*$/.test(value)) {
        return null;
      }
      result.noCredits = true;
    } else if (key === "--gemini-dir") {
      result.geminiDir = value;
    } else {
      result.appDataDir = value;
    }
  }
  return seen.has("acp") ? result : null;
}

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
