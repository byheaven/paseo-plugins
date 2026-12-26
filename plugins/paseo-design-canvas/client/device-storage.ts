import { Platform, type TurboModule, TurboModuleRegistry } from "react-native";
import { readWebStorage, writeWebStorage } from "./web/storage";

/** Small values that outlive the app on this device, such as a phone. */
export interface DeviceStorage {
  read(key: string): string | null;
  write(key: string, value: string): void;
}

interface SettingsManager extends TurboModule {
  getConstants(): { settings: Record<string, unknown> };
  setValues(values: Record<string, unknown>): void;
}

const PREFIX = "paseo-design-canvas:";

// Every connected computer runs its own copy of this plugin in the same app.
const MEMORY_KEY = Symbol.for("paseo-design-canvas.device-memory");
const shared = globalThis as typeof globalThis & { [MEMORY_KEY]?: Map<string, string> };
const memory = (shared[MEMORY_KEY] ??= new Map());
const memoryStorage: DeviceStorage = {
  read: (key) => memory.get(key) ?? null,
  write: (key, value) => void memory.set(key, value),
};

const webStorage: DeviceStorage = {
  read: (key) => readWebStorage(PREFIX + key),
  write: (key, value) => writeWebStorage(PREFIX + key, value),
};

/** iOS preferences through React Native's own module. Its `Settings` export would crash where that is missing. */
function iosStorage(): DeviceStorage | null {
  try {
    const manager = TurboModuleRegistry.get<SettingsManager>("SettingsManager");
    if (!manager) return null;
    const saved = manager.getConstants().settings;
    return {
      read(key) {
        const value = memory.get(key) ?? saved[PREFIX + key];
        return typeof value === "string" ? value : null;
      },
      write(key, value) {
        memory.set(key, value);
        manager.setValues({ [PREFIX + key]: value });
      },
    };
  } catch {
    return null;
  }
}

function pickStorage(): DeviceStorage {
  if (Platform.OS === "web") return webStorage;
  return (Platform.OS === "ios" && iosStorage()) || memoryStorage;
}

export const deviceStorage: DeviceStorage = pickStorage();
