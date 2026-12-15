import {
  resolveProviderBaseFamily,
  type ProviderBaseFamily,
  type ProviderRuntimeMeta,
} from "./provider-family";
import { isAntigravityProvider } from "./usage-types";

export const SMART_ROUTER_DEFAULT_MODE_ID = "full-access";

export type StandardModeId = "plan" | "default" | "accept-edits" | "full-access";

export interface SmartRouterModeOption {
  id: StandardModeId;
  label: string;
  description: string;
  icon: string;
  colorTier: "safe" | "moderate" | "dangerous";
  permissionTier: "safe" | "moderate" | "dangerous";
  isUnattended: boolean;
}

export const SMART_ROUTER_MODES: readonly SmartRouterModeOption[] = [
  {
    id: "plan",
    label: "Plan",
    description: "Analyze and plan without editing files or running destructive tools.",
    icon: "ShieldEllipsis",
    colorTier: "safe",
    permissionTier: "safe",
    isUnattended: false,
  },
  {
    id: "default",
    label: "Default",
    description: "Ask for permission before editing files or running commands.",
    icon: "Shield",
    colorTier: "safe",
    permissionTier: "safe",
    isUnattended: false,
  },
  {
    id: "accept-edits",
    label: "Accept edits",
    description: "Approve file edits automatically while asking for riskier actions.",
    icon: "ShieldPlus",
    colorTier: "moderate",
    permissionTier: "moderate",
    isUnattended: false,
  },
  {
    id: "full-access",
    label: "Full access",
    description: "Approve edits, commands, and tool calls without asking.",
    icon: "ShieldOff",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
];

export interface ProviderModeEntryLike {
  id: string;
  label?: string;
  permissionTier?: string;
  isUnattended?: boolean;
}

export interface ResolvedNativeMode {
  modeId: string | undefined;
  extraProviderOptions?: Record<string, unknown>;
}

const UNATTENDED_MODE_BY_PROVIDER: Readonly<Record<string, string | undefined>> = {
  claude: "bypassPermissions",
  codex: "full-access",
  omp: "full",
  pi: undefined,
};

function hasMode(
  modes: readonly ProviderModeEntryLike[] | undefined,
  id: string,
): boolean {
  return Boolean(modes?.some((m) => m.id === id));
}

function resolveUnattendedMode(
  targetProvider: string,
  baseFamily: ProviderBaseFamily,
  candidateModeId: string | null | undefined,
  providerModes: readonly ProviderModeEntryLike[] | undefined,
): string | undefined {
  if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
    return "full-access";
  }
  if (Object.hasOwn(UNATTENDED_MODE_BY_PROVIDER, baseFamily)) {
    return UNATTENDED_MODE_BY_PROVIDER[baseFamily];
  }
  if (Object.hasOwn(UNATTENDED_MODE_BY_PROVIDER, targetProvider)) {
    return UNATTENDED_MODE_BY_PROVIDER[targetProvider];
  }
  const discoveredUnattended = providerModes?.find(
    (m) => m.isUnattended === true || m.id === "full-access" || m.id === "bypassPermissions",
  );
  if (discoveredUnattended) return discoveredUnattended.id;
  return candidateModeId?.trim() || undefined;
}

export function resolveNativeModeForProvider(input: {
  requestedModeId: string | null | undefined;
  targetProvider: string;
  candidateModeId?: string | null;
  providerModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ReadonlyMap<string, ProviderRuntimeMeta> | readonly ProviderRuntimeMeta[] | null;
}): ResolvedNativeMode {
  const { targetProvider, providerModes, providerMeta } = input;
  const baseFamily = resolveProviderBaseFamily(targetProvider, providerMeta);
  const requested = input.requestedModeId?.trim() || "";
  const candidateMode = input.candidateModeId?.trim() || null;

  // Legacy `auto` or omitted mode preserves candidate default, falling back to unattended access.
  if (!requested || requested === "auto") {
    if (baseFamily === "pi") return { modeId: undefined };
    return {
      modeId:
        candidateMode ??
        resolveUnattendedMode(targetProvider, baseFamily, candidateMode, providerModes),
    };
  }

  if (requested === "full-access") {
    return {
      modeId: resolveUnattendedMode(targetProvider, baseFamily, candidateMode, providerModes),
    };
  }

  if (requested === "accept-edits") {
    if (baseFamily === "claude") return { modeId: "acceptEdits" };
    if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
      return { modeId: "accept-edits" };
    }
    if (baseFamily === "codex") {
      if (providerModes && providerModes.length > 0 && !hasMode(providerModes, "auto-review")) {
        return { modeId: "auto" };
      }
      return { modeId: "auto-review" };
    }
    if (baseFamily === "omp") return { modeId: "write" };
    if (baseFamily === "pi") return { modeId: undefined };
    if (hasMode(providerModes, "accept-edits")) return { modeId: "accept-edits" };
    if (hasMode(providerModes, "acceptEdits")) return { modeId: "acceptEdits" };
    if (hasMode(providerModes, "default")) return { modeId: "default" };
    return { modeId: undefined };
  }

  if (requested === "default") {
    if (baseFamily === "claude") return { modeId: "default" };
    if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
      return { modeId: "default" };
    }
    if (baseFamily === "codex") return { modeId: "auto" };
    if (baseFamily === "omp") return { modeId: "ask" };
    if (baseFamily === "pi") return { modeId: undefined };
    if (!providerModes || providerModes.length === 0 || hasMode(providerModes, "default")) {
      return { modeId: "default" };
    }
    return { modeId: providerModes[0]?.id };
  }

  if (requested === "plan") {
    if (baseFamily === "claude") return { modeId: "plan" };
    if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
      return { modeId: "plan" };
    }
    if (baseFamily === "codex") {
      return { modeId: "auto", extraProviderOptions: { plan_mode: true } };
    }
    if (baseFamily === "omp") return { modeId: "ask" };
    if (baseFamily === "pi") return { modeId: undefined };
    if (hasMode(providerModes, "plan")) return { modeId: "plan" };
    if (hasMode(providerModes, "default")) return { modeId: "default" };
    return { modeId: undefined };
  }

  // Non-standard explicit mode: pass through if target supports it or catalog is unknown.
  if (baseFamily === "pi") return { modeId: undefined };
  if (!providerModes || providerModes.length === 0 || hasMode(providerModes, requested)) {
    return { modeId: requested };
  }
  return {
    modeId:
      candidateMode ??
      resolveUnattendedMode(targetProvider, baseFamily, candidateMode, providerModes),
  };
}
