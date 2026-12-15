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
  candidateModeId: string | null | undefined,
  providerModes: readonly ProviderModeEntryLike[] | undefined,
): string | undefined {
  if (isAntigravityProvider(targetProvider)) return "full-access";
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
}): ResolvedNativeMode {
  const { targetProvider, providerModes } = input;
  const requested = input.requestedModeId?.trim() || "";
  const candidateMode = input.candidateModeId?.trim() || null;

  // Legacy `auto` or omitted mode preserves candidate default, falling back to unattended access.
  if (!requested || requested === "auto") {
    if (targetProvider === "pi") return { modeId: undefined };
    return {
      modeId: candidateMode ?? resolveUnattendedMode(targetProvider, candidateMode, providerModes),
    };
  }

  if (requested === "full-access") {
    return {
      modeId: resolveUnattendedMode(targetProvider, candidateMode, providerModes),
    };
  }

  if (requested === "accept-edits") {
    if (targetProvider === "claude") return { modeId: "acceptEdits" };
    if (isAntigravityProvider(targetProvider)) return { modeId: "accept-edits" };
    if (targetProvider === "codex") {
      if (providerModes && providerModes.length > 0 && !hasMode(providerModes, "auto-review")) {
        return { modeId: "auto" };
      }
      return { modeId: "auto-review" };
    }
    if (targetProvider === "omp") return { modeId: "write" };
    if (targetProvider === "pi") return { modeId: undefined };
    if (hasMode(providerModes, "accept-edits")) return { modeId: "accept-edits" };
    if (hasMode(providerModes, "acceptEdits")) return { modeId: "acceptEdits" };
    if (hasMode(providerModes, "default")) return { modeId: "default" };
    return { modeId: undefined };
  }

  if (requested === "default") {
    if (targetProvider === "claude") return { modeId: "default" };
    if (isAntigravityProvider(targetProvider)) return { modeId: "default" };
    if (targetProvider === "codex") return { modeId: "auto" };
    if (targetProvider === "omp") return { modeId: "ask" };
    if (targetProvider === "pi") return { modeId: undefined };
    if (!providerModes || providerModes.length === 0 || hasMode(providerModes, "default")) {
      return { modeId: "default" };
    }
    return { modeId: providerModes[0]?.id };
  }

  if (requested === "plan") {
    if (targetProvider === "claude") return { modeId: "plan" };
    if (isAntigravityProvider(targetProvider)) return { modeId: "plan" };
    if (targetProvider === "codex") {
      return { modeId: "auto", extraProviderOptions: { plan_mode: true } };
    }
    if (targetProvider === "omp") return { modeId: "ask" };
    if (targetProvider === "pi") return { modeId: undefined };
    if (hasMode(providerModes, "plan")) return { modeId: "plan" };
    if (hasMode(providerModes, "default")) return { modeId: "default" };
    return { modeId: undefined };
  }

  // Non-standard explicit mode: pass through if target supports it or catalog is unknown.
  if (targetProvider === "pi") return { modeId: undefined };
  if (!providerModes || providerModes.length === 0 || hasMode(providerModes, requested)) {
    return { modeId: requested };
  }
  return {
    modeId: candidateMode ?? resolveUnattendedMode(targetProvider, candidateMode, providerModes),
  };
}
