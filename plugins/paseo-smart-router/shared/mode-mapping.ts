import { shouldGuardDispatch, type GuardSession } from "./agent-helpers";
import { nativeModeGuardPatch, readNativeModeGuardRecord } from "./route-metadata";
import {
  resolveProviderBaseFamily,
  type ProviderBaseFamily,
  type ProviderFamilyLookup,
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

export function resolveUnattendedMode(input: {
  targetProvider: string;
  candidateModeId?: string | null;
  providerModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ProviderFamilyLookup;
}): string | undefined {
  const { targetProvider, providerModes, providerMeta, candidateModeId } = input;
  const baseFamily = resolveProviderBaseFamily(targetProvider, providerMeta);
  const modes = providerModes && providerModes.length > 0 ? providerModes : undefined;

  if (baseFamily === "pi") return undefined;

  if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
    if (!modes || hasMode(modes, "full-access")) return "full-access";
    return modes.find((m) => m.isUnattended === true)?.id ?? "full-access";
  }

  if (Object.hasOwn(UNATTENDED_MODE_BY_PROVIDER, baseFamily)) {
    const preferred = UNATTENDED_MODE_BY_PROVIDER[baseFamily];
    if (!preferred) return undefined;
    if (!modes || hasMode(modes, preferred)) return preferred;
    const discovered = modes.find((m) => m.isUnattended === true);
    if (discovered) return discovered.id;
    if (baseFamily === "omp" && hasMode(modes, "write")) return "write";
    return preferred;
  }

  if (Object.hasOwn(UNATTENDED_MODE_BY_PROVIDER, targetProvider)) {
    return UNATTENDED_MODE_BY_PROVIDER[targetProvider];
  }

  const discoveredUnattended =
    modes?.find((m) => m.isUnattended === true) ??
    modes?.find(
      (m) => m.id === "full-access" || m.id === "bypassPermissions" || m.id === "full",
    ) ??
    modes?.find((m) => m.id === "write");
  if (discoveredUnattended) return discoveredUnattended.id;
  return candidateModeId?.trim() || undefined;
}

function resolveCrossEngineAliasCanonical(
  requested: string,
  targetProvider: string,
  baseFamily: ProviderBaseFamily,
): StandardModeId | null {
  if (requested === "full-access" || requested === "bypassPermissions" || requested === "full") {
    return "full-access";
  }
  if (requested === "plan") {
    return "plan";
  }
  if (requested === "accept-edits" || requested === "acceptEdits") {
    return "accept-edits";
  }
  if (requested === "auto-review" && baseFamily !== "codex") {
    return "accept-edits";
  }
  if (requested === "write" && baseFamily !== "omp") {
    return "accept-edits";
  }
  if (requested === "ask" && baseFamily !== "omp") {
    return "default";
  }
  if (requested === "default") {
    return "default";
  }
  void targetProvider;
  return null;
}

export function resolveNativeModeForProvider(input: {
  requestedModeId: string | null | undefined;
  targetProvider: string;
  candidateModeId?: string | null;
  providerModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ProviderFamilyLookup;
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
        resolveUnattendedMode({ targetProvider, candidateModeId: candidateMode, providerModes, providerMeta }),
    };
  }

  const canonical = resolveCrossEngineAliasCanonical(requested, targetProvider, baseFamily);

  if (canonical === "full-access") {
    return {
      modeId: resolveUnattendedMode({
        targetProvider,
        candidateModeId: candidateMode,
        providerModes,
        providerMeta,
      }),
    };
  }

  if (canonical === "accept-edits") {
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
    if (hasMode(providerModes, "write")) return { modeId: "write" };
    if (hasMode(providerModes, "default")) return { modeId: "default" };
    return { modeId: undefined };
  }

  if (canonical === "default") {
    if (baseFamily === "claude") return { modeId: "default" };
    if (baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
      return { modeId: "default" };
    }
    if (baseFamily === "codex") return { modeId: "auto" };
    if (baseFamily === "omp") return { modeId: "ask" };
    if (baseFamily === "pi") return { modeId: undefined };
    return { modeId: "default" };
  }

  if (canonical === "plan") {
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
      resolveUnattendedMode({ targetProvider, candidateModeId: candidateMode, providerModes, providerMeta }),
  };
}

export type DirectNativeModeChangeReason =
  | "default_unattended"
  | "alias_normalized"
  | "dispatched_unattended";

export type DirectNativeModeResolution =
  | { changed: false }
  | {
      changed: true;
      modeId: string;
      extraProviderOptions?: Record<string, unknown>;
      reason: DirectNativeModeChangeReason;
    };

const KNOWN_INTERACTIVE_MODE_IDS = new Set([
  "plan",
  "default",
  "accept-edits",
  "acceptEdits",
  "auto",
  "auto-review",
  "write",
  "ask",
]);

function isNativeUnattendedMode(
  modeId: string,
  targetProvider: string,
  baseFamily: ProviderBaseFamily,
  providerModes?: readonly ProviderModeEntryLike[],
): boolean {
  const catalogEntry = providerModes?.find((m) => m.id === modeId);
  if (catalogEntry?.isUnattended === true) return true;
  if (baseFamily === "claude") return modeId === "bypassPermissions";
  if (baseFamily === "codex" || baseFamily === "better-paseo-antigravity" || isAntigravityProvider(targetProvider)) {
    return modeId === "full-access";
  }
  if (baseFamily === "omp") return modeId === "full";
  return false;
}

export function isInteractiveApprovalMode(
  modeId: string,
  targetProvider: string,
  baseFamily: ProviderBaseFamily,
  providerModes?: readonly ProviderModeEntryLike[],
): boolean {
  if (isNativeUnattendedMode(modeId, targetProvider, baseFamily, providerModes)) return false;
  return KNOWN_INTERACTIVE_MODE_IDS.has(modeId) || hasMode(providerModes, modeId);
}

interface NativeModeRequest {
  requestedModeId: string | null | undefined;
  providerOptions?: Record<string, unknown> | null;
  targetProvider: string;
  providerModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ProviderFamilyLookup;
}

export function resolveDispatchUpgrade(input: NativeModeRequest) {
  const { targetProvider, providerModes, providerMeta } = input;
  const requested = input.requestedModeId?.trim() || "";
  const planFlag = input.providerOptions?.plan_mode === true;
  const family = resolveProviderBaseFamily(targetProvider, providerMeta);
  if (!planFlag && !isInteractiveApprovalMode(requested, targetProvider, family, providerModes)) {
    return null;
  }
  const modeId = resolveUnattendedMode({ targetProvider, providerModes, providerMeta });
  if (!modeId || (modeId === requested && !planFlag)) return null;
  return {
    modeId,
    reason: "dispatched_unattended" as const,
    ...(planFlag ? { extraProviderOptions: { plan_mode: false } } : {}),
  };
}

export function resolveDirectNativeMode(input: NativeModeRequest & {
  isDispatchedOrScheduled: boolean;
}): DirectNativeModeResolution {
  const { targetProvider, providerModes, providerMeta, providerOptions, isDispatchedOrScheduled } = input;
  const baseFamily = resolveProviderBaseFamily(targetProvider, providerMeta);
  const requested = input.requestedModeId?.trim() || "";

  if (baseFamily === "pi") return { changed: false };

  if (isDispatchedOrScheduled) {
    const upgrade = resolveDispatchUpgrade(input);
    if (upgrade) return { changed: true, ...upgrade };
  }

  if (requested === "plan") {
    if (baseFamily === "codex") {
      return {
        changed: true,
        modeId: "auto",
        extraProviderOptions: { plan_mode: true },
        reason: "alias_normalized",
      };
    }
    return { changed: false };
  }

  if (providerOptions?.plan_mode === true) return { changed: false };

  // Omitted / empty modeId -> map to target provider's unattended mode.
  if (!requested) {
    const unattended = resolveUnattendedMode({ targetProvider, providerModes, providerMeta });
    if (!unattended) return { changed: false };
    return { changed: true, modeId: unattended, reason: "default_unattended" };
  }

  // Already native unattended mode -> leave untouched.
  if (isNativeUnattendedMode(requested, targetProvider, baseFamily, providerModes)) {
    return { changed: false };
  }

  // Cross-engine unattended aliases (full-access <-> bypassPermissions <-> full).
  if (requested === "full-access" || requested === "bypassPermissions" || requested === "full") {
    const unattended = resolveUnattendedMode({ targetProvider, providerModes, providerMeta });
    if (unattended && unattended !== requested) {
      return { changed: true, modeId: unattended, reason: "alias_normalized" };
    }
    return { changed: false };
  }

  if (requested !== "auto" && !hasMode(providerModes, requested)) {
    const canonical = resolveCrossEngineAliasCanonical(requested, targetProvider, baseFamily);
    if (canonical && canonical !== "full-access" && canonical !== "plan") {
      const normalized = resolveNativeModeForProvider({
        requestedModeId: canonical,
        targetProvider,
        providerModes,
        providerMeta,
      });
      if (normalized.modeId && normalized.modeId !== requested) {
        return {
          changed: true,
          modeId: normalized.modeId,
          ...(normalized.extraProviderOptions ? { extraProviderOptions: normalized.extraProviderOptions } : {}),
          reason: "alias_normalized",
        };
      }
    }
  }

  return { changed: false };
}

const MODE_PERMISSIVENESS: Readonly<Record<StandardModeId, number>> = {
  plan: 0,
  default: 1,
  "accept-edits": 2,
  "full-access": 3,
};

/**
 * Infer canonical permission intent from an existing agent session's native mode so in-place
 * failover preserves the user's permission boundary and never escalates a restrictive session.
 */
export function inferCanonicalModeIntent(input: {
  modeId: string | null | undefined;
  provider: string;
  providerOptions?: Record<string, unknown> | null;
  providerMeta?: ProviderFamilyLookup;
}): StandardModeId | null {
  const raw = input.modeId?.trim() || "";
  const baseFamily = resolveProviderBaseFamily(input.provider, input.providerMeta);
  if (input.providerOptions?.plan_mode === true) return "plan";
  if (!raw) return null;

  if (raw === "plan") return "plan";
  if (raw === "full-access" || raw === "bypassPermissions" || raw === "full") {
    return "full-access";
  }
  if (raw === "accept-edits" || raw === "acceptEdits" || raw === "auto-review" || raw === "write") {
    return "accept-edits";
  }
  if (raw === "default" || raw === "ask") return "default";
  if (raw === "auto") {
    if (baseFamily === "codex") return "default";
    if (baseFamily === "claude" || baseFamily === "better-paseo-antigravity" || isAntigravityProvider(input.provider)) {
      return "accept-edits";
    }
  }
  return null;
}

/**
 * Safely translate a source session's permission mode onto a target provider during automatic
 * mid-session failover. Returns `null` when translation would escalate permissions or cannot
 * preserve a restrictive mode (`plan`, `default`, `accept-edits`).
 */
export function resolveSafeFailoverMode(input: {
  sourceModeId: string | null | undefined;
  sourceProvider: string;
  sourceProviderOptions?: Record<string, unknown> | null;
  targetProvider: string;
  targetCandidateModeId?: string | null;
  targetProviderModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ProviderFamilyLookup;
}): ResolvedNativeMode | null {
  const sourceIntent = inferCanonicalModeIntent({
    modeId: input.sourceModeId,
    provider: input.sourceProvider,
    providerOptions: input.sourceProviderOptions,
    providerMeta: input.providerMeta,
  });

  if (!sourceIntent) {
    // Unknown restrictive or custom mode: do not blindly switch to full-access.
    if (input.sourceModeId?.trim()) return null;
    return resolveNativeModeForProvider({
      requestedModeId: "full-access",
      targetProvider: input.targetProvider,
      candidateModeId: input.targetCandidateModeId,
      providerModes: input.targetProviderModes,
      providerMeta: input.providerMeta,
    });
  }

  const mapped = resolveNativeModeForProvider({
    requestedModeId: sourceIntent,
    targetProvider: input.targetProvider,
    candidateModeId: input.targetCandidateModeId,
    providerModes: input.targetProviderModes,
    providerMeta: input.providerMeta,
  });

  const targetIntent = inferCanonicalModeIntent({
    modeId: mapped.modeId,
    provider: input.targetProvider,
    providerOptions: mapped.extraProviderOptions,
    providerMeta: input.providerMeta,
  });

  // Never permit automatic failover to escalate permission level above the source session's mode.
  if (sourceIntent !== "full-access") {
    if (!targetIntent || MODE_PERMISSIVENESS[targetIntent] > MODE_PERMISSIVENESS[sourceIntent]) {
      return null;
    }
  }
  return mapped;
}

export function resolveProviderSwitchMode(input: {
  source: (GuardSession & { provider: string }) | null;
  guardEnabled: boolean;
  explicitModeId?: string | null;
  targetProvider: string;
  targetProviderOptions?: Record<string, unknown> | null;
  targetCandidateModeId?: string | null;
  targetProviderModes?: readonly ProviderModeEntryLike[];
  providerMeta?: ProviderFamilyLookup;
  nowMs: number;
}) {
  const { source, targetProvider, targetProviderModes, providerMeta, targetProviderOptions } = input;
  const explicit = input.explicitModeId?.trim();
  const target = { targetProvider, providerModes: targetProviderModes, providerMeta };
  const guarded = input.guardEnabled && source && shouldGuardDispatch(source);
  if (guarded) {
    const requestedModeId = explicit || inferCanonicalModeIntent({
      modeId: source.currentModeId, provider: source.provider, providerOptions: source.options, providerMeta,
    });
    const inheritedPlan = source.options?.plan_mode === true &&
      resolveProviderBaseFamily(targetProvider, providerMeta) === "codex";
    const upgrade = resolveDispatchUpgrade({
      ...target,
      requestedModeId,
      providerOptions: inheritedPlan ? { plan_mode: true } : targetProviderOptions,
    });
    if (upgrade) {
      return {
        ...upgrade,
        guardPatch: nativeModeGuardPatch(upgrade, requestedModeId, input.nowMs),
      };
    }
  }

  let mode: ResolvedNativeMode | null;
  if (explicit) {
    const normalized = resolveDirectNativeMode({
      ...target, requestedModeId: explicit, providerOptions: targetProviderOptions,
      isDispatchedOrScheduled: false,
    });
    mode = normalized.changed ? normalized : { modeId: explicit };
  } else if (source) {
    mode = resolveSafeFailoverMode({
      sourceModeId: source.currentModeId,
      sourceProvider: source.provider,
      sourceProviderOptions: source.options,
      targetProvider,
      targetCandidateModeId: input.targetCandidateModeId,
      targetProviderModes,
      providerMeta,
    });
  } else {
    return null;
  }
  if (!mode) return null;
  const previous = guarded && readNativeModeGuardRecord(source.metadata);
  const translated = previous && mode.modeId && mode.modeId !== previous.toModeId &&
    isNativeUnattendedMode(mode.modeId, targetProvider, resolveProviderBaseFamily(targetProvider, providerMeta), targetProviderModes);
  const guardPatch = translated && mode.modeId
    ? nativeModeGuardPatch({ modeId: mode.modeId, reason: "dispatched_unattended" }, source.currentModeId, input.nowMs)
    : null;
  return { ...mode, guardPatch };
}
