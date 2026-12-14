import { homedir } from "node:os";
import { join } from "node:path";

export function resolvePaseoHome(): string {
  return process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
}

export function resolvePluginDataDir(pluginId = "paseo-smart-router"): string {
  return join(resolvePaseoHome(), "plugin-data", pluginId);
}

export function resolveLegacyAskInboxDataDir(): string {
  return resolvePluginDataDir("paseo-ask-inbox");
}
