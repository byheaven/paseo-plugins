import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import React, { act } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { PluginRpcProvider, type PluginSubscriptionObserver } from "@getpaseo/plugin/client/host";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const rpcContextMod = require("../node_modules/@getpaseo/plugin/dist/client/rpc-context.js");

let mockSettingsValue: Record<string, unknown> = { status: "loading" };

mock.module("@getpaseo/plugin/client", () => ({
  useRpc: rpcContextMod.useRpc,
  useSubscription: rpcContextMod.useSubscription,
  useSettings: () => mockSettingsValue,
  openExternalUrl: async () => {},
}));

const useRpc: typeof import("@getpaseo/plugin/client").useRpc = rpcContextMod.useRpc;
import {
  accountLoginStartRpc,
  accountLoginStatusRpc,
  accountStateEventsSub,
  clusterStatusRpc,
  manageProviderProfileRpc,
  routerPreviewRpc,
  type AccountLoginSessionView,
  type AccountStateEvent,
  type RouterPreviewOutput,
} from "../shared/rpc";
import type { ClusterStatusOutput } from "../shared/cluster";
import { smartRouterSettingsSchema } from "../shared/settings";

// Boot Meta's real React 19 Fiber renderer shipped in node_modules/react-native.
(globalThis as Record<string, unknown>).__DEV__ = true;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface VirtualNode {
  tag: number;
  type: string;
  props: Record<string, unknown>;
  children: number[];
}

const virtualNodes = new Map<number, VirtualNode>();

mock.module("react-native/Libraries/ReactPrivate/ReactNativePrivateInitializeCore", () => ({}));
mock.module("react-native/Libraries/ReactPrivate/ReactNativePrivateInterface", () => ({
  BatchedBridge: { registerCallableModule() {} },
  ExceptionsManager: {
    handleException(error: unknown) {
      throw error;
    },
  },
  Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios ?? o.default },
  RCTEventEmitter: { register() {} },
  ReactNativeViewConfigRegistry: {
    get: (name: string) => ({
      uiViewClassName: name,
      validAttributes: {
        accessibilityLabel: true,
        accessibilityRole: true,
        disabled: true,
        label: true,
        value: true,
        title: true,
        provider: true,
        testControlId: true,
      },
    }),
  },
  TextInputState: {
    currentlyFocusedInput: () => null,
    blurTextInput() {},
    focusTextInput() {},
  },
  UIManager: {
    createView(tag: number, viewName: string, _rootTag: number, props: Record<string, unknown>) {
      virtualNodes.set(tag, { tag, type: viewName, props: props ?? {}, children: [] });
    },
    updateView(tag: number, _viewName: string, props: Record<string, unknown>) {
      const node = virtualNodes.get(tag);
      if (node) node.props = { ...node.props, ...(props ?? {}) };
    },
    setChildren(tag: number, children: number[]) {
      const node = virtualNodes.get(tag) ?? { tag, type: "Root", props: {}, children: [] };
      node.children = children.slice();
      virtualNodes.set(tag, node);
    },
    manageChildren(
      tag: number,
      _moveFrom: number[],
      _moveTo: number[],
      addChildTags: number[],
      addAtIndices: number[],
      removeFrom: number[],
    ) {
      const node = virtualNodes.get(tag) ?? { tag, type: "Root", props: {}, children: [] };
      const next = node.children.slice();
      for (const idx of [...(removeFrom ?? [])].sort((a, b) => b - a)) {
        next.splice(idx, 1);
      }
      if (addChildTags && addAtIndices) {
        for (let i = 0; i < addChildTags.length; i += 1) {
          next.splice(addAtIndices[i]!, 0, addChildTags[i]!);
        }
      }
      node.children = next;
      virtualNodes.set(tag, node);
    },
    dispatchViewManagerCommand() {},
  },
  deepDiffer: () => true,
  deepFreezeAndThrowOnMutationInDev: () => {},
  flattenStyle: (s: unknown) => s,
  ReactFiberErrorDialog: { showErrorDialog: () => false },
  RawEventEmitter: { emit() {} },
  legacySendAccessibilityEvent: () => {},
  createAttributePayload: (props: Record<string, unknown>) => props ?? {},
  diffAttributePayloads: (_a: unknown, b: Record<string, unknown>) => b ?? {},
  CustomEvent: class {},
}));

// Lightweight RN & Paseo UI mocks that emit real host nodes into the React 19 Fiber tree.
let nextControlSeq = 1;
const controlCallbacks = new Map<string, Record<string, unknown>>();

const createHost = (name: string) =>
  React.forwardRef(function HostStub(props: Record<string, unknown>, _ref: unknown) {
    const { children, ...rest } = props;
    const idRef = React.useRef<string | null>(null);
    if (!idRef.current) idRef.current = `ctrl-${nextControlSeq++}`;
    const controlId = idRef.current;
    controlCallbacks.set(controlId, rest);
    return React.createElement(name, { ...rest, testControlId: controlId }, children as React.ReactNode);
  });

mock.module("react-native", () => ({
  Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios ?? o.default },
  View: createHost("RCTView"),
  Text: createHost("RCTText"),
  Pressable: createHost("RNPressable"),
  ActivityIndicator: createHost("RNActivityIndicator"),
  ScrollView: createHost("RNScrollView"),
  TextInput: createHost("RNTextInput"),
}));

const toastMessages: Array<{ kind: string; message: string }> = [];

mock.module("@getpaseo/plugin/client/ui", () => {
  const Modal = ({
    title,
    open,
    children,
  }: {
    title: string;
    open: boolean;
    children?: React.ReactNode;
  }) => (open ? React.createElement("PaseoModal", { title }, React.createElement("RCTText", {}, title), children) : null);
  Modal.Content = ({ children }: { children?: React.ReactNode }) =>
    React.createElement("PaseoModalContent", {}, children);

  return {
    Icon: ({ name }: { name: string }) => React.createElement("PaseoIcon", { name }),
    ProviderIcon: ({ provider }: { provider: string }) =>
      React.createElement("PaseoProviderIcon", { provider }),
    Modal,
    ScrollView: createHost("PaseoScrollView"),
    TextInput: createHost("PaseoTextInput"),
    SettingsSection: ({
      title,
      trailing,
      children,
    }: {
      title: string;
      trailing?: React.ReactNode;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        "PaseoSettingsSection",
        { title },
        React.createElement("RCTText", {}, title),
        trailing,
        children,
      ),
    SettingsCard: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("PaseoSettingsCard", {}, children),
    SettingsAction: ({
      label,
      hint,
      actionLabel,
      onPress,
      disabled,
    }: {
      label: string;
      hint?: string;
      actionLabel: string;
      onPress(): void;
      disabled?: boolean;
    }) =>
      React.createElement(
        "PaseoSettingsAction",
        { label, hint, actionLabel, onPress, disabled },
        React.createElement("RCTText", {}, label),
        hint ? React.createElement("RCTText", {}, hint) : null,
        React.createElement("RNPressable", { accessibilityLabel: actionLabel, onPress, disabled }, React.createElement("RCTText", {}, actionLabel)),
      ),
    SettingsSwitch: ({
      label,
      hint,
      value,
      onValueChange,
      disabled,
    }: {
      label: string;
      hint?: string;
      value: boolean;
      onValueChange(v: boolean): void;
      disabled?: boolean;
    }) => {
      const idRef = React.useRef<string | null>(null);
      if (!idRef.current) idRef.current = `ctrl-${nextControlSeq++}`;
      controlCallbacks.set(idRef.current, { label, value, onValueChange, disabled });
      return React.createElement(
        "PaseoSettingsSwitch",
        { label, value, disabled, testControlId: idRef.current },
        React.createElement("RCTText", {}, label),
        hint ? React.createElement("RCTText", {}, hint) : null,
      );
    },
    SettingsSelect: ({
      label,
      hint,
      value,
      options,
      onValueChange,
      disabled,
    }: {
      label: string;
      hint?: string;
      value: string;
      options?: ReadonlyArray<{ value: string; label: string }>;
      onValueChange(v: string): void;
      disabled?: boolean;
    }) => {
      const idRef = React.useRef<string | null>(null);
      if (!idRef.current) idRef.current = `ctrl-${nextControlSeq++}`;
      controlCallbacks.set(idRef.current, { label, hint, value, options, onValueChange, disabled });
      return React.createElement(
        "PaseoSettingsSelect",
        { label, value, disabled, testControlId: idRef.current },
        React.createElement("RCTText", {}, label),
        hint ? React.createElement("RCTText", {}, hint) : null,
      );
    },
    SettingsInput: createHost("PaseoSettingsInput"),
    copyText: async () => {},
    useToast: () => ({
      show: (message: string) => toastMessages.push({ kind: "show", message }),
      error: (message: string) => toastMessages.push({ kind: "error", message }),
    }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const rnRenderer = require("react-native/Libraries/Renderer/implementations/ReactNativeRenderer-dev.js");

let nextRootTag = 100;
const mountedRoots: number[] = [];

function mountTree(element: React.ReactElement): { rootTag: number; unmount: () => Promise<void> } {
  const rootTag = nextRootTag++;
  mountedRoots.push(rootTag);
  return {
    rootTag,
    async unmount() {
      await act(async () => {
        rnRenderer.unmountComponentAtNode(rootTag);
      });
    },
  };
}

function collectTexts(rootTag: number): string[] {
  const result: string[] = [];
  const visit = (tag: number) => {
    const node = virtualNodes.get(tag);
    if (!node) return;
    if (typeof node.props.text === "string") result.push(node.props.text);
    for (const child of node.children) visit(child);
  };
  visit(rootTag);
  return result;
}

function liveProps(node: VirtualNode): Record<string, unknown> {
  const id = node.props.testControlId;
  if (typeof id === "string") {
    return controlCallbacks.get(id) ?? node.props;
  }
  return node.props;
}

function findNodes(rootTag: number, predicate: (node: VirtualNode) => boolean): VirtualNode[] {
  const matches: VirtualNode[] = [];
  const visit = (tag: number) => {
    const node = virtualNodes.get(tag);
    if (!node) return;
    const enriched: VirtualNode = { ...node, props: { ...node.props, ...liveProps(node) } };
    if (predicate(enriched)) matches.push(enriched);
    for (const child of node.children) visit(child);
  };
  visit(rootTag);
  return matches;
}

afterEach(async () => {
  if (jest.isFakeTimers()) jest.useRealTimers();
  while (mountedRoots.length > 0) {
    const tag = mountedRoots.pop()!;
    await act(async () => {
      rnRenderer.unmountComponentAtNode(tag);
    });
  }
  virtualNodes.clear();
  controlCallbacks.clear();
  toastMessages.length = 0;
  mockSettingsValue = { status: "loading" };
});

const THEME = {
  mode: "dark" as const,
  colors: {
    surface0: "#111318",
    surface1: "#181b22",
    surface2: "#222631",
    border: "#2e3444",
    foreground: "#f4f6fa",
    foregroundMuted: "#98a2b3",
    accent: "#4f8cff",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
};

test("a credits-burn decision explains the standard tier without exposing policy identifiers", async () => {
  const { DecisionRow } = await import("./decision-list");
  const { evaluateCodexFastDecision } = await import("../shared/routing-engine");
  const { parseSmartRouterConfig } = await import("../shared/settings");
  const policy = parseSmartRouterConfig({}).policy.codexFast;
  const fast = evaluateCodexFastDecision({ policy, report: undefined, nowMs: Date.now(), usingCreditsBurn: true });
  const entry = {
    id: "decision", at: new Date().toISOString(), kind: "create" as const, provider: "codex",
    model: "model", routeId: "route", routeName: "Route", reason: "primary_order" as const,
    reasonSummary: "按顺位选中", serviceTier: fast.serviceTier, codexFastReason: fast.reason,
  };
  const { rootTag } = mountTree(React.createElement("RNView"));
  await act(async () => {
    rnRenderer.render(
      <DecisionRow theme={THEME} compact entry={entry} providers={[]} nowMs={Date.now()} fastValue={policy.fastValue} />,
      rootTag,
    );
  });
  const text = collectTexts(rootTag).join(" ");
  expect(text).toContain("标准");
  expect(text).toContain("credits");
  expect(text).not.toMatch(/credits_burn_no_fast|Fast:default|priority/);
});

function makePreview(overrides: Partial<RouterPreviewOutput> = {}): RouterPreviewOutput {
  return {
    generatedAt: "2026-12-15T10:00:00.000Z",
    usageFetchedAt: "2026-12-15T09:59:30.000Z",
    instanceId: "inst-1",
    stateEpoch: 5,
    disabledFamilies: [],
    retainedAccountDirs: [],
    routes: [],
    usage: [],
    providers: [],
    providerProfiles: [],
    cooldowns: [],
    recentDecisions: [],
    codexFast: null,
    codexFastByProvider: {},
    ...overrides,
  };
}

function makeCluster(overrides: Partial<ClusterStatusOutput> = {}): ClusterStatusOutput {
  return {
    generatedAt: "2026-12-15T10:00:00.000Z",
    selfServerId: "host-a",
    instanceId: "inst-1",
    stateEpoch: 5,
    hosts: [],
    recommendations: {
      heavyNonClaude: {
        workload: "heavy_non_claude",
        recommendedServerId: "host-a",
        recommendedLabel: "Primary",
        fallbackToSelf: true,
        reason: "本机空闲可用",
      },
      lightweight: {
        workload: "lightweight",
        recommendedServerId: "host-a",
        recommendedLabel: "Primary",
        fallbackToSelf: true,
        reason: "本机空闲可用",
      },
      claudeOnly: {
        workload: "claude_only",
        recommendedServerId: "host-a",
        recommendedLabel: "Primary",
        fallbackToSelf: true,
        reason: "本机空闲可用",
      },
    },
    ...overrides,
  };
}

describe("atomic cache convergence via smart-router.state.events (React 19 renderer)", () => {
  test("invalidates routerPreview and clusterStatus on stateEpoch advance & instanceId change with zero infinite loops", async () => {
    const { useAccountStateSync, clusterStatusQueryKey } = await import("./state-sync");
    const { useRouterPreview } = await import("./use-router-preview");

    const config = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });

    let currentEpoch = 5;
    let currentInstance = "inst-1";
    let previewCalls = 0;
    let clusterCalls = 0;
    let emitStateEvent: ((event: AccountStateEvent) => void) | null = null;
    let closeSubscription: (() => void) | null = null;

    const invoke = async (method: string) => {
      if (method === routerPreviewRpc.name) {
        previewCalls += 1;
        return makePreview({ instanceId: currentInstance, stateEpoch: currentEpoch });
      }
      if (method === clusterStatusRpc.name) {
        clusterCalls += 1;
        return makeCluster({ instanceId: currentInstance, stateEpoch: currentEpoch });
      }
      throw new Error(`Unexpected RPC ${method}`);
    };

    const subscribe = (method: string, _input: unknown, observer: PluginSubscriptionObserver) => {
      expect(method).toBe(accountStateEventsSub.name);
      emitStateEvent = (event) => observer.event(event);
      closeSubscription = () => observer.closed();
      const handle = (() => {}) as (() => void) & { ready: Promise<void>; release(): Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => {};
      return handle;
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let latestPreviewEpoch: number | undefined;
    let latestClusterEpoch: number | undefined;

    function SyncHarness() {
      useAccountStateSync("host-a");
      const preview = useRouterPreview(config, { hostId: "host-a" });
      const fetchCluster = useRpc(clusterStatusRpc);
      const cluster = useQuery({
        queryKey: clusterStatusQueryKey("host-a"),
        queryFn: () => fetchCluster({ refresh: false }),
        staleTime: 20_000,
      });
      latestPreviewEpoch = preview.data?.stateEpoch;
      latestClusterEpoch = cluster.data?.stateEpoch;
      return React.createElement(
        "RCTView",
        {},
        React.createElement("RCTText", {}, `p:${preview.data?.stateEpoch ?? "-"} c:${cluster.data?.stateEpoch ?? "-"}`),
      );
    }

    const { rootTag } = mountTree(
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(SyncHarness)),
      ),
    );
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(SyncHarness)),
        ),
        rootTag,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(previewCalls).toBe(1);
    expect(clusterCalls).toBe(1);
    expect(latestPreviewEpoch).toBe(5);
    expect(latestClusterEpoch).toBe(5);

    // Steady-state snapshot with identical (instanceId, stateEpoch) must NOT trigger redundant fetches.
    await act(async () => {
      emitStateEvent?.({
        instanceId: "inst-1",
        stateEpoch: 5,
        reason: "snapshot",
        providerId: null,
        updatedAt: "2026-12-15T10:00:01.000Z",
      });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(previewCalls).toBe(1);
    expect(clusterCalls).toBe(1);

    // Advancing stateEpoch immediately refreshes both caches exactly once.
    currentEpoch = 6;
    await act(async () => {
      emitStateEvent?.({
        instanceId: "inst-1",
        stateEpoch: 6,
        reason: "profile_created",
        providerId: "codex-work",
        updatedAt: "2026-12-15T10:00:02.000Z",
      });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(previewCalls).toBe(2);
    expect(clusterCalls).toBe(2);
    expect(latestPreviewEpoch).toBe(6);
    expect(latestClusterEpoch).toBe(6);

    // Repeating epoch 6 causes zero additional refetches.
    await act(async () => {
      emitStateEvent?.({
        instanceId: "inst-1",
        stateEpoch: 6,
        reason: "usage_refreshed",
        providerId: null,
        updatedAt: "2026-12-15T10:00:03.000Z",
      });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(previewCalls).toBe(2);
    expect(clusterCalls).toBe(2);

    // Daemon restart: instanceId changes with stateEpoch reset to 0 → immediately refreshes both caches once.
    currentInstance = "inst-2";
    currentEpoch = 0;
    await act(async () => {
      emitStateEvent?.({
        instanceId: "inst-2",
        stateEpoch: 0,
        reason: "snapshot",
        providerId: null,
        updatedAt: "2026-12-15T10:00:04.000Z",
      });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(previewCalls).toBe(3);
    expect(clusterCalls).toBe(3);
    expect(latestPreviewEpoch).toBe(0);
    expect(latestClusterEpoch).toBe(0);
    expect(closeSubscription).toBeTruthy();

    queryClient.clear();
  });

  test("converges on in-flight race when stateEpoch advances while a slower preview fetch is still running", async () => {
    const { useAccountStateSync } = await import("./state-sync");
    const { useRouterPreview } = await import("./use-router-preview");

    const config = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });

    let previewCalls = 0;
    let resolveFirstFetch: ((out: RouterPreviewOutput) => void) | null = null;
    let emitStateEvent: ((event: AccountStateEvent) => void) | null = null;

    const invoke = async (method: string) => {
      if (method === routerPreviewRpc.name) {
        previewCalls += 1;
        if (previewCalls === 1) {
          return new Promise<RouterPreviewOutput>((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return makePreview({ instanceId: "inst-1", stateEpoch: 8 });
      }
      throw new Error(`Unexpected RPC ${method}`);
    };
    const subscribe = (_method: string, _input: unknown, observer: PluginSubscriptionObserver) => {
      emitStateEvent = (event) => observer.event(event);
      const handle = (() => {}) as (() => void) & { ready: Promise<void>; release(): Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => {};
      return handle;
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let observedEpoch: number | undefined;

    function RaceHarness() {
      useAccountStateSync("host-race");
      const preview = useRouterPreview(config, { hostId: "host-race" });
      observedEpoch = preview.data?.stateEpoch;
      return React.createElement("RCTView", {}, React.createElement("RCTText", {}, String(observedEpoch ?? "")));
    }

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(RaceHarness)),
        ),
        rootTag,
      );
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(previewCalls).toBe(1);

    // Epoch 8 arrives BEFORE fetch #1 resolves with stale epoch 7.
    await act(async () => {
      emitStateEvent?.({
        instanceId: "inst-1",
        stateEpoch: 8,
        reason: "login_verified",
        providerId: "codex-work",
        updatedAt: "2026-12-15T10:01:00.000Z",
      });
      resolveFirstFetch?.(makePreview({ instanceId: "inst-1", stateEpoch: 7 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(previewCalls).toBe(2);
    expect(observedEpoch).toBe(8);
    queryClient.clear();
  });
});

describe("AccountLoginModal honest completion copy driven by refreshState", () => {
  const cases: Array<{
    refreshState: AccountLoginSessionView["refreshState"];
    mustInclude: string;
    mustNotClaimQuotaUpdated: boolean;
  }> = [
    { refreshState: "ready", mustInclude: "配额已更新", mustNotClaimQuotaUpdated: false },
    { refreshState: "auth_only", mustInclude: "暂未", mustNotClaimQuotaUpdated: true },
    { refreshState: "timed_out", mustInclude: "超时", mustNotClaimQuotaUpdated: true },
    { refreshState: "failed", mustInclude: "失败", mustNotClaimQuotaUpdated: true },
  ];

  for (const tc of cases) {
    test(`renders truthful completion state for refreshState=${tc.refreshState}`, async () => {
      const { AccountLoginModal } = await import("./account-login-modal");
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const session: AccountLoginSessionView = {
        sessionId: `sess-${tc.refreshState}`,
        providerId: "codex-work",
        family: "codex",
        flow: "device_code",
        status: "succeeded",
        refreshState: tc.refreshState,
        lifecycleState:
          tc.refreshState === "timed_out" || tc.refreshState === "failed"
            ? "authenticated_refresh_degraded"
            : "authenticated_ready",
        verificationUrl: null,
        userCode: null,
        // Intentionally adversarial generic message to prove UI derives honesty from refreshState, not blind copy!
        message: "登录成功，账号状态与配额已更新。",
        fallbackCommand: null,
        startedAt: "2026-12-15T10:00:00.000Z",
        expiresAt: "2026-12-15T10:10:00.000Z",
        accountLabel: "work-account",
        instanceId: "inst-1",
        stateEpoch: 7,
      };

      const invoke = async (method: string) => {
        if (method === accountLoginStartRpc.name || method === accountLoginStatusRpc.name) {
          return session;
        }
        throw new Error(`Unexpected RPC ${method}`);
      };
      const subscribe = () => {
        const handle = (() => {}) as (() => void) & { ready: Promise<void> };
        handle.ready = Promise.resolve();
        return handle;
      };

      const { rootTag } = mountTree(React.createElement("RNView"));
      await act(async () => {
        rnRenderer.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(
              PluginRpcProvider,
              { invoke, subscribe },
              React.createElement(AccountLoginModal, {
                theme: THEME as never,
                compact: false,
                providerId: "codex-work",
                displayLabel: "Codex · work",
                onClose: () => {},
                onLoggedIn: () => {},
              }),
            ),
          ),
          rootTag,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });

      const joined = collectTexts(rootTag).join(" ");
      expect(joined).toContain(tc.mustInclude);
      if (tc.mustNotClaimQuotaUpdated) {
        expect(joined).not.toContain("配额已更新");
      }
      queryClient.clear();
    });
  }
});

describe("AccountsSection host disabledFamilies, prefix stripping, and read-only re-attach", () => {
  test("official quota stays visible while the host loses the ability to register isolated Antigravity slots", async () => {
    const { AccountsSection } = await import("./accounts-section");
    const queryClient = new QueryClient();
    let { rootTag } = mountTree(React.createElement("RCTView"));
    const host = (id: string) => ({
      id, label: "Antigravity", available: true, disabled: false,
      models: [], modes: [], thinkingOptions: [],
    });
    const render = async (hasProfiles: boolean) => {
      const data = makePreview({
        providers: [host("antigravity"), ...(hasProfiles ? [host("better-paseo-antigravity")] : [])],
        retainedAccountDirs: [{
          family: "better-paseo-antigravity", slug: "work", suggestedId: "better-paseo-antigravity-work",
          redactedPath: "~/.ai-accounts/antigravity/work", hasCredentials: true,
          detectedKind: "subscription_isolated", lifecycleState: "deleted_dir_retained",
        }],
        usage: [{
          sourceId: "antigravity", status: "available", planLabel: null, balances: [],
          windows: [
            { id: "gemini-weekly", label: "weekly", usedPct: 10, remainingPct: 90, resetsAt: null },
            { id: "3p-weekly", label: "weekly", usedPct: 100, remainingPct: 0, resetsAt: null },
          ],
        }],
      });
      await act(async () => {
        rnRenderer.render(
          <QueryClientProvider client={queryClient}>
            <PluginRpcProvider invoke={async () => ({})} subscribe={() => Object.assign(() => {}, { ready: Promise.resolve() })}>
              <AccountsSection theme={THEME} compact={!hasProfiles} data={data} previewPending={false}
                previewError={null} values={smartRouterSettingsSchema.parse({})} saving={false}
                nowMs={Date.now()} commit={async () => true} onRefresh={() => {}} />
            </PluginRpcProvider>
          </QueryClientProvider>, rootTag,
        );
      });
    };
    const controls = (label: string) => findNodes(rootTag, n => n.props.accessibilityLabel === label);
    await render(true);
    expect(controls("停用 Antigravity · 官方").length).toBeGreaterThan(0);
    expect(controls("停用 Antigravity · Better").length).toBeGreaterThan(0);
    expect(controls("重新挂载 Antigravity work").length).toBeGreaterThan(0);
    await act(async () => { (controls("添加账号或 API 槽位")[0]!.props.onPress as () => void)(); });
    const family = () => controls("Antigravity").find(n => n.props.accessibilityRole === "radio");
    expect(family()).toBeTruthy();
    await act(async () => { (family()!.props.onPress as () => void)(); });
    await render(false);
    expect(family()).toBeUndefined();
    await act(async () => { (controls("取消")[0]!.props.onPress as () => void)(); });
    ({ rootTag } = mountTree(React.createElement("RCTView")));
    await render(false);
    expect(controls("重新挂载 Antigravity work")).toHaveLength(0);
    const text = collectTexts(rootTag).join(" ");
    expect(text).toContain("Gemini · 周");
    expect(text).toContain("Claude / GPT · 周");
    expect(text).not.toContain("周已满");
    expect(text).toContain("Claude / GPT 已达限");
    queryClient.clear();
  });

  test("strips raw internal prefixes, hides disabled-family actions, and re-attaches without apiKey/baseUrl", async () => {
    const { AccountsSection } = await import("./accounts-section");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rpcCalls: Array<{ method: string; input: unknown }> = [];

    const invoke = async (method: string, input: unknown) => {
      rpcCalls.push({ method, input });
      if (method === manageProviderProfileRpc.name) {
        return {
          ok: true,
          id: "codex-backup",
          message: "已重新挂载",
          loginHint: null,
          restartRequired: false,
          reattached: true,
          instanceId: "inst-1",
          stateEpoch: 9,
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    const previewData = makePreview({
      disabledFamilies: ["claude"],
      retainedAccountDirs: [
        {
          family: "codex",
          slug: "backup",
          suggestedId: "codex-backup",
          redactedPath: "~/.ai-accounts/codex/backup",
          hasCredentials: true,
          detectedKind: "subscription_isolated",
          lifecycleState: "deleted_dir_retained",
        },
      ],
      providerProfiles: [
        {
          id: "better-paseo-antigravity-work",
          label: "better-paseo-antigravity-work",
          extendsProvider: null,
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/antigravity/work",
          authStatus: "unauthenticated",
          accountLabel: null,
          familyDisabledOnHost: false,
          lifecycleState: "created_unauthenticated",
        },
        {
          id: "claude-work",
          label: "Claude · work",
          extendsProvider: "claude",
          baseFamily: "claude",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/claude/work",
          authStatus: "unauthenticated",
          accountLabel: null,
          familyDisabledOnHost: true,
          lifecycleState: "disabled",
        },
      ],
    });

    const config = smartRouterSettingsSchema.parse({
      cluster: { disabledFamilies: ["claude"] },
    });

    const { rootTag } = mountTree(React.createElement("RNView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            { invoke, subscribe },
            React.createElement(AccountsSection, {
              theme: THEME as never,
              compact: false,
              data: previewData,
              previewPending: false,
              previewError: null,
              values: config,
              saving: false,
              nowMs: Date.parse("2026-12-15T10:00:00.000Z"),
              commit: async () => true,
              onRefresh: () => {},
            }),
          ),
        ),
        rootTag,
      );
    });

    const allText = collectTexts(rootTag).join(" ");
    expect(allText).not.toContain("better-paseo-antigravity-");
    expect(allText).toContain("本机已禁用");
    expect(allText).toContain("未登录");

    // Host-disabled Claude slot must NOT expose an in-plugin login button.
    const claudeLoginBtns = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.includes("登录") &&
        n.props.accessibilityLabel.includes("Claude"),
    );
    expect(claudeLoginBtns.length).toBe(0);

    // Re-attach button for retained directory must invoke create + reattachExistingDir: true without apiKey/baseUrl.
    const reattachBtn = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.includes("重新挂载") &&
        typeof n.props.onPress === "function",
    )[0];
    expect(reattachBtn).toBeTruthy();

    await act(async () => {
      (reattachBtn!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 20));
    });

    // If a confirmation modal opened, confirm inside the modal; otherwise direct RPC fired.
    const confirmBtn = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        (n.props.accessibilityLabel.includes("确认重新挂载") || n.props.accessibilityLabel === "重新挂载") &&
        typeof n.props.onPress === "function" &&
        n !== reattachBtn,
    )[0];
    if (confirmBtn) {
      await act(async () => {
        (confirmBtn.props.onPress as () => void)();
        await new Promise((r) => setTimeout(r, 20));
      });
    }

    const manageCall = rpcCalls.find((c) => c.method === manageProviderProfileRpc.name);
    expect(manageCall).toBeTruthy();
    const payload = manageCall!.input as Record<string, unknown>;
    expect(payload.action).toBe("create");
    expect(payload.reattachExistingDir).toBe(true);
    expect(payload.apiKey).toBeUndefined();
    expect(payload.baseUrl).toBeUndefined();

    queryClient.clear();
  });

  test("EditAccountModal blocks baseUrl edit without new apiKey and submits valid action: edit", async () => {
    const { AccountsSection } = await import("./accounts-section");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rpcCalls: Array<{ method: string; input: unknown }> = [];

    const invoke = async (method: string, input: unknown) => {
      rpcCalls.push({ method, input });
      if (method === manageProviderProfileRpc.name) {
        return {
          ok: true,
          id: "codex-api",
          message: "已更新配置",
          loginHint: null,
          restartRequired: false,
          instanceId: "inst-1",
          stateEpoch: 11,
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    const previewData = makePreview({
      providerProfiles: [
        {
          id: "codex-api",
          label: "Codex · API",
          extendsProvider: "codex",
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: true,
          billingMode: "metered",
          hasApiKeyEnv: true,
          baseUrlHost: "api.example.com",
          isolatedHomePath: "~/.ai-accounts/codex/api",
          authStatus: "authenticated",
          accountLabel: null,
          familyDisabledOnHost: false,
          lifecycleState: "authenticated_ready",
        },
      ],
    });

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            { invoke, subscribe },
            React.createElement(AccountsSection, {
              theme: THEME as never,
              compact: false,
              data: previewData,
              previewPending: false,
              previewError: null,
              values: smartRouterSettingsSchema.parse({}),
              saving: false,
              nowMs: Date.parse("2026-12-15T10:00:00.000Z"),
              commit: async () => true,
              onRefresh: () => {},
            }),
          ),
        ),
        rootTag,
      );
    });

    // Open Edit modal
    const editBtn = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.startsWith("编辑 ") &&
        typeof n.props.onPress === "function",
    )[0];
    expect(editBtn).toBeTruthy();

    await act(async () => {
      (editBtn!.props.onPress as () => void)();
    });

    // Toggle "同时修改 Base URL" ON without entering apiKey → Save must be blocked & show hint.
    const baseUrlSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "同时修改 Base URL",
    )[0];
    expect(baseUrlSwitch).toBeTruthy();

    await act(async () => {
      (baseUrlSwitch!.props.onValueChange as (v: boolean) => void)(true);
    });

    const saveBtn = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "保存修改" && typeof n.props.onPress === "function",
    )[0];
    expect(saveBtn).toBeTruthy();
    expect(saveBtn!.props.disabled).toBe(true);
    expect(collectTexts(rootTag).join(" ")).toContain("请同时在上方填写 API Key");
    expect(rpcCalls.length).toBe(0);

    // Provide both new apiKey and new baseUrl → submits clean action: "edit".
    const apiKeyInput = findNodes(rootTag, (n) => n.props.accessibilityLabel === "新 API Key")[0];
    const baseUrlInput = findNodes(rootTag, (n) => n.props.accessibilityLabel === "新的 Base URL")[0];
    await act(async () => {
      (apiKeyInput!.props.onChangeText as (t: string) => void)("sk-test-rotated");
      (baseUrlInput!.props.onChangeText as (t: string) => void)("https://api.new-endpoint.example/v1");
    });

    const saveBtnEnabled = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "保存修改" && typeof n.props.onPress === "function",
    )[0];
    expect(saveBtnEnabled!.props.disabled).toBe(false);
    await act(async () => {
      (saveBtnEnabled!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(rpcCalls.length).toBe(1);
    expect(rpcCalls[0]!.method).toBe(manageProviderProfileRpc.name);
    expect(rpcCalls[0]!.input).toEqual({
      action: "edit",
      id: "codex-api",
      apiKey: "sk-test-rotated",
      baseUrl: "https://api.new-endpoint.example/v1",
    });

    queryClient.clear();
  });

  test("summarizeActiveAnomalies stays silent when healthy and names specific actionable accounts when anomalous", async () => {
    const { summarizeActiveAnomalies } = await import("./settings-screen");
    const nowMs = Date.parse("2026-12-15T10:00:00.000Z");

    const healthy = makePreview({
      routes: [
        {
          routeId: "feature",
          routeName: "Feature",
          description: "",
          strategy: "expiring",
          ok: true,
          winner: null,
          warning: null,
          error: null,
          candidates: [],
        },
      ],
      providerProfiles: [
        {
          id: "codex",
          label: "Codex",
          extendsProvider: null,
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: null,
          familyDisabledOnHost: false,
          lifecycleState: "authenticated_ready",
        },
      ],
    });
    expect(summarizeActiveAnomalies(healthy, null, nowMs)).toBeNull();

    const anomalous = makePreview({
      providerProfiles: [
        {
          id: "better-paseo-antigravity-work",
          label: "better-paseo-antigravity-work",
          extendsProvider: null,
          baseFamily: "better-paseo-antigravity",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/antigravity/work",
          authStatus: "unauthenticated",
          accountLabel: null,
          familyDisabledOnHost: false,
          lifecycleState: "created_unauthenticated",
        },
        {
          id: "codex-backup",
          label: "Codex · backup",
          extendsProvider: "codex",
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/codex/backup",
          authStatus: "authenticated",
          accountLabel: null,
          familyDisabledOnHost: false,
          lifecycleState: "authenticated_ready",
        },
      ],
      cooldowns: [
        {
          provider: "codex-backup",
          untilIso: new Date(nowMs + 45 * 60_000).toISOString(),
          reason: "5h 窗口已用满",
          setAt: new Date(nowMs).toISOString(),
        },
      ],
    });

    const summary = summarizeActiveAnomalies(anomalous, null, nowMs);
    expect(summary).not.toBeNull();
    expect(summary!.items.map((i) => i.text)).toEqual([
      "Antigravity · work 待登录",
      "Codex · backup 冷却 剩 45 分钟",
    ]);
    expect(summary!.items[0]!.action).toEqual({
      kind: "login",
      providerId: "better-paseo-antigravity-work",
      displayLabel: "Antigravity · work",
    });
    expect(summary!.items[1]!.action).toEqual({
      kind: "clear_cooldown",
      providerId: "codex-backup",
      displayLabel: "Codex · backup",
    });

    const common = { ...anomalous.cooldowns[0]!, provider: "omp" };
    const scoped = summarizeActiveAnomalies({
      ...healthy, cooldowns: [common, { ...common, scope: "google-ai-ultra" }],
    }, null, nowMs)!.items;
    expect(new Set(scoped.map(item => item.key)).size).toBe(2);
    expect(scoped[1]?.text).toContain("Google AI Ultra");
    expect(scoped[1]?.action).toMatchObject({ providerId: "omp", scope: "google-ai-ultra" });
  });

  test("Medium 1 & 2: summarizeActiveAnomalies surfaces fail_open_exhausted/usage_unavailable routes, and newRouteDraft skips host-disabled families", async () => {
    const { summarizeActiveAnomalies } = await import("./settings-screen");
    const { newRouteDraft } = await import("./config-edit");
    const nowMs = Date.parse("2026-12-15T10:00:00.000Z");

    const degradedPreview = makePreview({
      routes: [
        {
          routeId: "feature",
          routeName: "Feature",
          description: "",
          strategy: "expiring",
          ok: true,
          winner: {
            provider: "codex",
            model: "gpt-5",
            modeId: null,
            thinkingOptionId: null,
            serviceTier: null,
            codexFastReason: null,
            codexFastSummary: null,
            tier: "primary",
            reason: "fail_open_exhausted",
            reasonSummary: "额度全满降级",
            quotaSummary: "—",
          },
          warning: null,
          error: null,
          candidates: [],
        },
        {
          routeId: "bug",
          routeName: "Bug",
          description: "",
          strategy: "priority",
          ok: true,
          winner: {
            provider: "codex",
            model: "gpt-5",
            modeId: null,
            thinkingOptionId: null,
            serviceTier: null,
            codexFastReason: null,
            codexFastSummary: null,
            tier: "primary",
            reason: "usage_unavailable",
            reasonSummary: "暂无配额读数",
            quotaSummary: "—",
          },
          warning: null,
          error: null,
          candidates: [],
        },
      ],
    });

    const summary = summarizeActiveAnomalies(degradedPreview, null, nowMs);
    expect(summary).not.toBeNull();
    expect(summary!.items.some((i) => i.text.includes("Feature") && i.text.includes("熔断线"))).toBe(true);
    expect(summary!.items.some((i) => i.text.includes("Bug") && i.text.includes("暂缺实时配额读数"))).toBe(true);

    const draft = newRouteDraft(
      [
        {
          id: "claude",
          label: "Claude",
          available: true,
          disabled: false,
          models: [{ id: "claude-opus-5-5", label: "Opus", default: true }],
          modes: [],
          thinkingOptions: [],
        },
        {
          id: "codex",
          label: "Codex",
          available: true,
          disabled: false,
          models: [{ id: "gpt-5", label: "GPT-5", default: true }],
          modes: [],
          thinkingOptions: [],
        },
      ],
      ["claude"],
    );
    expect(draft.candidates[0]?.provider).toBe("codex");
  });
});

describe("Slice 3B cross-family review regression tests (H1, H2, H5, H6, H7, M4)", () => {
  test("H1: switching hostId isolates preview draftConfig, placeholderData, and resets delete confirmation", async () => {
    const { SmartRouterSettings } = await import("./settings-screen");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const previewInputs: Array<{ hostId: string; hostNote?: string }> = [];
    const deleteCalls: Array<{ hostId: string; id: string }> = [];
    let currentHostId = "host-a";

    const configA = smartRouterSettingsSchema.parse({
      cluster: { hostNote: "note-host-a" },
      routes: [{ id: "r-a", name: "Route A", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });
    const configB = smartRouterSettingsSchema.parse({
      cluster: { hostNote: "note-host-b" },
      routes: [{ id: "r-b", name: "Route B", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });

    const invoke = async (method: string, input: unknown) => {
      if (method === routerPreviewRpc.name) {
        const draft = (input as { draftConfig?: { cluster?: { hostNote?: string } } })?.draftConfig;
        previewInputs.push({ hostId: currentHostId, hostNote: draft?.cluster?.hostNote });
        return makePreview({
          instanceId: `inst-${currentHostId}`,
          stateEpoch: 1,
          providerProfiles: [
            {
              id: currentHostId === "host-a" ? "codex-slot-a" : "codex-slot-b",
              label: currentHostId === "host-a" ? "Codex · SlotA" : "Codex · SlotB",
              extendsProvider: "codex",
              baseFamily: "codex",
              enabled: true,
              isCustomProfile: true,
              billingMode: "subscription",
              hasApiKeyEnv: false,
              baseUrlHost: null,
              isolatedHomePath: "~/.ai-accounts/codex/slot",
              authStatus: "authenticated",
              accountLabel: null,
              familyDisabledOnHost: false,
              lifecycleState: "authenticated_ready",
            },
          ],
        });
      }
      if (method === clusterStatusRpc.name) {
        return makeCluster({ selfServerId: currentHostId, instanceId: `inst-${currentHostId}`, stateEpoch: 1 });
      }
      if (method === manageProviderProfileRpc.name) {
        const payload = input as { action: string; id: string };
        if (payload.action === "delete") {
          deleteCalls.push({ hostId: currentHostId, id: payload.id });
        }
        return { ok: true, id: payload.id, message: "ok", loginHint: null, restartRequired: false };
      }
      throw new Error(`Unexpected RPC ${method}`);
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void>; release(): Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => {};
      return handle;
    };

    const renderScreen = (hostId: string, cfg: typeof configA) => {
      currentHostId = hostId;
      mockSettingsValue = {
        status: "ready",
        values: cfg,
        saving: false,
        saveError: null,
        save: async () => true,
        reset: async () => true,
      };
      return React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(
          PluginRpcProvider,
          { invoke, subscribe },
          React.createElement(
            "RCTView",
            {},
            React.createElement(SmartRouterSettings, {
              host: { id: hostId, label: hostId, kind: "local" } as never,
              theme: THEME as never,
              layout: { compact: false } as never,
            } as never),
          ),
        ),
      );
    };

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(renderScreen("host-a", configA), rootTag);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Open "更多操作" menu and click "移除" on Host A so delete confirmation is open.
    const moreBtn = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.includes("更多操作") &&
        typeof n.props.onPress === "function",
    )[0];
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      (moreBtn!.props.onPress as () => void)();
    });
    const removeBtn = findNodes(
      rootTag,
      (n) =>
        typeof n.props.accessibilityLabel === "string" &&
        n.props.accessibilityLabel.startsWith("移除槽位 ") &&
        typeof n.props.onPress === "function",
    )[0];
    expect(removeBtn).toBeTruthy();
    await act(async () => {
      (removeBtn!.props.onPress as () => void)();
    });
    expect(collectTexts(rootTag).join(" ")).toContain("确认移除");

    // Switch to Host B: ReadySmartRouterSettings remounts via key={host.id}.
    await act(async () => {
      rnRenderer.render(renderScreen("host-b", configB), rootTag);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Host B's VERY FIRST preview call MUST carry Host B's config (never Host A's hostNote).
    const hostBPreviews = previewInputs.filter((p) => p.hostId === "host-b");
    expect(hostBPreviews.length).toBeGreaterThanOrEqual(1);
    expect(hostBPreviews[0]!.hostNote).toBe("note-host-b");
    expect(hostBPreviews.some((p) => p.hostNote === "note-host-a")).toBe(false);

    // Host A's open delete confirmation MUST be completely gone on Host B.
    expect(collectTexts(rootTag).join(" ")).not.toContain("确认移除");
    expect(deleteCalls.length).toBe(0);

    queryClient.clear();
  });

  test("H2 (client): AddAccountModal wipes sensitive inputs and blocks submit if selected family becomes disabled while open", async () => {
    const { AccountsSection } = await import("./accounts-section");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rpcCalls: Array<{ method: string; input: unknown }> = [];

    const invoke = async (method: string, input: unknown) => {
      rpcCalls.push({ method, input });
      return { ok: true, id: "x", message: "ok", loginHint: null, restartRequired: false };
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    const renderWithDisabled = (disabledFamilies: Array<"claude" | "codex" | "better-paseo-antigravity">) =>
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(
          PluginRpcProvider,
          { invoke, subscribe },
          React.createElement(AccountsSection, {
            theme: THEME as never,
            compact: false,
            data: makePreview({ disabledFamilies }),
            previewPending: false,
            previewError: null,
            values: smartRouterSettingsSchema.parse({ cluster: { disabledFamilies } }),
            saving: false,
            nowMs: Date.parse("2026-12-15T10:00:00.000Z"),
            commit: async () => true,
            onRefresh: () => {},
          }),
        ),
      );

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(renderWithDisabled([]), rootTag);
    });

    // Open AddAccountModal, select Claude + API Key, enter a sensitive key.
    const addBtn = findNodes(rootTag, (n) => n.props.accessibilityLabel === "添加账号或 API 槽位")[0];
    expect(addBtn).toBeTruthy();
    await act(async () => {
      (addBtn!.props.onPress as () => void)();
    });
    const claudeRadio = findNodes(
      rootTag,
      (n) => n.props.accessibilityRole === "radio" && n.props.accessibilityLabel === "Claude",
    )[0];
    expect(claudeRadio).toBeTruthy();
    await act(async () => {
      (claudeRadio!.props.onPress as () => void)();
    });
    const apiKeyRadio = findNodes(
      rootTag,
      (n) => n.props.accessibilityRole === "radio" && n.props.accessibilityLabel === "按量 API Key",
    )[0];
    await act(async () => {
      (apiKeyRadio!.props.onPress as () => void)();
    });
    const apiKeyInput = findNodes(rootTag, (n) => n.props.accessibilityLabel === "API Key")[0];
    await act(async () => {
      (apiKeyInput!.props.onChangeText as (t: string) => void)("sk-ant-sensitive-temp");
    });

    // Host policy disables Claude while modal stays open!
    await act(async () => {
      rnRenderer.render(renderWithDisabled(["claude"]), rootTag);
      await new Promise((r) => setTimeout(r, 15));
    });

    // API key must have been wiped and submitting must NOT create a Claude slot.
    const apiKeyAfter = findNodes(rootTag, (n) => n.props.accessibilityLabel === "API Key")[0];
    expect(apiKeyAfter?.props.value).toBe("");
    const saveBtn = findNodes(rootTag, (n) => n.props.accessibilityLabel === "保存并重载")[0];
    await act(async () => {
      (saveBtn!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 15));
    });
    // Validation fails because wiped apiKey is empty; zero Claude RPC emitted!
    expect(rpcCalls.length).toBe(0);

    queryClient.clear();
  });

  test("H5: livePreviewQueryKey isolates hosts and shared AccountStateSyncBridge hands off leadership cleanly", async () => {
    const { AccountStateSyncBridge, livePreviewQueryKey } = await import("./state-sync");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    expect(livePreviewQueryKey("host-a")).not.toEqual(livePreviewQueryKey("host-b"));

    let activeSubs = 0;
    let totalSubCalls = 0;
    const invoke = async () => makePreview();
    const subscribe = () => {
      totalSubCalls += 1;
      activeSubs += 1;
      let released = false;
      const unsub = () => {
        if (!released) {
          released = true;
          activeSubs -= 1;
        }
      };
      const handle = unsub as (() => void) & { ready: Promise<void>; release(): Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => unsub();
      return handle;
    };

    function TwoBridges({ showFirst }: { showFirst: boolean }) {
      return React.createElement(
        "RCTView",
        {},
        showFirst ? React.createElement(AccountStateSyncBridge, { hostId: "host-shared" }) : null,
        React.createElement(AccountStateSyncBridge, { hostId: "host-shared" }),
      );
    }

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(TwoBridges, { showFirst: true })),
        ),
        rootTag,
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    // Two mounted consumers share exactly ONE subscription for the host.
    expect(totalSubCalls).toBe(1);
    expect(activeSubs).toBe(1);

    // Unmounting leader promotes the remaining bridge cleanly without leaving 0 active subscriptions.
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(TwoBridges, { showFirst: false })),
        ),
        rootTag,
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(activeSubs).toBe(1);
    expect(totalSubCalls).toBe(2);

    queryClient.clear();
  });

  test("H6 & M4: retired daemon instance & out-of-order manual refreshes cannot regress cache, and subsequent success clears manualError", async () => {
    const { acceptHostSnapshot, applyAccountStateEvent } = await import("./state-sync");
    const { useRouterPreview } = await import("./use-router-preview");

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hostId = "host-h6";

    // Seed inst-1 epoch 7, then daemon restarts to inst-2 epoch 0.
    applyAccountStateEvent(queryClient, hostId, {
      instanceId: "inst-1",
      stateEpoch: 7,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-15T10:00:00.000Z",
    });
    applyAccountStateEvent(queryClient, hostId, {
      instanceId: "inst-2",
      stateEpoch: 0,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-15T10:00:05.000Z",
    });

    const curInst2 = makePreview({ instanceId: "inst-2", stateEpoch: 0, generatedAt: "2026-12-15T10:00:06.000Z" });
    // Two late responses from retired inst-1 must BOTH be rejected!
    const lateA = makePreview({ instanceId: "inst-1", stateEpoch: 7, generatedAt: "2026-12-15T10:00:07.000Z" });
    const lateB = makePreview({ instanceId: "inst-1", stateEpoch: 8, generatedAt: "2026-12-15T10:00:08.000Z" });
    expect(acceptHostSnapshot(queryClient, hostId, curInst2, lateA)).toBe(curInst2);
    expect(acceptHostSnapshot(queryClient, hostId, curInst2, lateB)).toBe(curInst2);

    // Same-instance older epoch or same-epoch older generatedAt must also be rejected.
    const curEpoch6 = makePreview({ instanceId: "inst-2", stateEpoch: 6, generatedAt: "2026-12-15T10:01:10.000Z" });
    const staleEpoch5 = makePreview({ instanceId: "inst-2", stateEpoch: 5, generatedAt: "2026-12-15T10:01:15.000Z" });
    const staleSameEpoch = makePreview({ instanceId: "inst-2", stateEpoch: 6, generatedAt: "2026-12-15T10:01:05.000Z" });
    expect(acceptHostSnapshot(queryClient, hostId, curEpoch6, staleEpoch5)).toBe(curEpoch6);
    expect(acceptHostSnapshot(queryClient, hostId, curEpoch6, staleSameEpoch)).toBe(curEpoch6);

    // Real hook test: out-of-order manual refresh + manualError cleared by later success (M4).
    const config = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });
    let callNum = 0;
    let resolveSlowRefresh!: (v: RouterPreviewOutput) => void;
    const invoke = async (method: string) => {
      if (method !== routerPreviewRpc.name) throw new Error(`Unexpected ${method}`);
      callNum += 1;
      if (callNum === 1) return makePreview({ instanceId: "inst-m4", stateEpoch: 4 });
      if (callNum === 2) {
        return new Promise<RouterPreviewOutput>((resolve) => {
          resolveSlowRefresh = resolve;
        });
      }
      if (callNum === 3) return makePreview({ instanceId: "inst-m4", stateEpoch: 6 });
      if (callNum === 4) throw new Error("temporary network glitch");
      return makePreview({ instanceId: "inst-m4", stateEpoch: 7 });
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    let hookApi!: ReturnType<typeof useRouterPreview>;
    function PreviewHarness() {
      hookApi = useRouterPreview(config, { hostId: "host-m4" });
      return React.createElement("RCTText", {}, `${hookApi.data?.stateEpoch ?? "-"}|${hookApi.error ?? ""}`);
    }

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(PreviewHarness)),
        ),
        rootTag,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(hookApi.data?.stateEpoch).toBe(4);

    // Fire Refresh #1 (slow, will return epoch 5), let it pass cancelQueries into the RPC, then fire Refresh #2 (fast, returns epoch 6).
    await act(async () => {
      const p1 = hookApi.refresh({ forceUsage: true });
      await new Promise((r) => setTimeout(r, 0));
      const p2 = hookApi.refresh({ forceUsage: true });
      await p2;
      resolveSlowRefresh(makePreview({ instanceId: "inst-m4", stateEpoch: 5 }));
      await p1;
      await new Promise((r) => setTimeout(r, 20));
    });
    // Out-of-order Refresh #1 MUST NOT regress cache from 6 back to 5!
    expect(hookApi.data?.stateEpoch).toBe(6);

    // Manual refresh fails → sets error; subsequent query refetch succeeds → clears manualError (M4).
    await act(async () => {
      await hookApi.refresh({ forceUsage: true });
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(hookApi.error).toContain("temporary network glitch");

    await act(async () => {
      await queryClient.refetchQueries();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(hookApi.data?.stateEpoch).toBe(7);
    expect(hookApi.error).toBeNull();

    queryClient.clear();
  });

  test("H7: reconnect receiving same-epoch initial snapshot reconciles failed preview and cluster caches", async () => {
    const { AccountStateSyncBridge, clusterStatusQueryKey } = await import("./state-sync");
    const { useRouterPreview } = await import("./use-router-preview");

    jest.useFakeTimers();
    const config = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });

    let currentEpoch = 5;
    let failRequests = false;
    let emitEvent: ((event: AccountStateEvent) => void) | null = null;
    let closeSub: (() => void) | null = null;
    let subConnections = 0;

    const invoke = async (method: string) => {
      if (failRequests) throw new Error("transient disconnect");
      if (method === routerPreviewRpc.name) {
        return makePreview({ instanceId: "inst-reconn", stateEpoch: currentEpoch });
      }
      if (method === clusterStatusRpc.name) {
        return makeCluster({ instanceId: "inst-reconn", stateEpoch: currentEpoch });
      }
      throw new Error(`Unexpected ${method}`);
    };

    const subscribe = (method: string, _input: unknown, observer: PluginSubscriptionObserver) => {
      expect(method).toBe(accountStateEventsSub.name);
      subConnections += 1;
      emitEvent = (event) => observer.event(event);
      closeSub = () => observer.closed();
      const handle = (() => {}) as (() => void) & { ready: Promise<void>; release(): Promise<void> };
      handle.ready = Promise.resolve();
      handle.release = async () => {};
      return handle;
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let previewEpoch: number | undefined;
    let clusterEpoch: number | undefined;

    function ReconnectHarness() {
      const preview = useRouterPreview(config, { hostId: "host-reconn" });
      const fetchCluster = useRpc(clusterStatusRpc);
      const cluster = useQuery({
        queryKey: clusterStatusQueryKey("host-reconn"),
        queryFn: () => fetchCluster({ refresh: false }),
        staleTime: 60_000,
      });
      previewEpoch = preview.data?.stateEpoch;
      clusterEpoch = cluster.data?.stateEpoch;
      return React.createElement(
        "RCTView",
        {},
        React.createElement(AccountStateSyncBridge, { hostId: "host-reconn" }),
        React.createElement("RCTText", {}, `p:${previewEpoch ?? "-"} c:${clusterEpoch ?? "-"}`),
      );
    }

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(PluginRpcProvider, { invoke, subscribe }, React.createElement(ReconnectHarness)),
        ),
        rootTag,
      );
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(previewEpoch).toBe(5);
    expect(clusterEpoch).toBe(5);
    expect(subConnections).toBe(1);

    // Epoch 6 event arrives while RPCs fail → tracker advances to 6, caches remain stuck at 5.
    currentEpoch = 6;
    failRequests = true;
    await act(async () => {
      emitEvent?.({
        instanceId: "inst-reconn",
        stateEpoch: 6,
        reason: "profile_edited",
        providerId: "codex-work",
        updatedAt: "2026-12-15T10:02:00.000Z",
      });
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(previewEpoch).toBe(5);
    expect(clusterEpoch).toBe(5);

    // Subscription disconnects and reconnects (same epoch 6 initial snapshot while RPCs recover).
    failRequests = false;
    await act(async () => {
      closeSub?.();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(999);
      expect(subConnections).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(subConnections).toBeGreaterThanOrEqual(2);

    await act(async () => {
      emitEvent?.({
        instanceId: "inst-reconn",
        stateEpoch: 6,
        reason: "snapshot",
        providerId: null,
        updatedAt: "2026-12-15T10:02:02.000Z",
      });
      await jest.advanceTimersByTimeAsync(1);
    });

    // Both preview AND cluster MUST have reconciled to epoch 6!
    expect(previewEpoch).toBe(6);
    expect(clusterEpoch).toBe(6);

    queryClient.clear();
  });

  test("PolicyPanel renders host native unattended mode guard switch and persists toggle cleanly", async () => {
    const { PolicyPanel } = await import("./policy-section");
    const committed: Array<{ nativeUnattendedModeGuard: boolean }> = [];
    const initial = smartRouterSettingsSchema.parse({});
    expect(initial.policy.nativeUnattendedModeGuard).toBe(false);

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(PolicyPanel, {
          theme: THEME,
          compact: false,
          values: initial,
          saving: false,
          saveError: null,
          commit: async (next) => {
            committed.push({ nativeUnattendedModeGuard: next.policy.nativeUnattendedModeGuard });
            return true;
          },
        }),
        rootTag,
      );
    });

    expect(collectTexts(rootTag).join(" ")).not.toContain("无人值守模式保护");

    // Expand PolicyPanel and toggle the host switch ON.
    const expandBtn = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "展开或收起配额与恢复策略",
    )[0];
    expect(expandBtn).toBeDefined();
    await act(async () => {
      (expandBtn!.props.onPress as () => void)();
    });

    const guardSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "无人值守模式保护",
    )[0];
    expect(guardSwitch).toBeDefined();
    expect(guardSwitch!.props.value).toBe(false);

    await act(async () => {
      (guardSwitch!.props.onValueChange as (v: boolean) => void)(true);
    });
    expect(committed).toEqual([{ nativeUnattendedModeGuard: true }]);

    const enabled = smartRouterSettingsSchema.parse({
      policy: { nativeUnattendedModeGuard: true },
    });
    await act(async () => {
      rnRenderer.render(
        React.createElement(PolicyPanel, {
          theme: THEME,
          compact: false,
          values: enabled,
          saving: false,
          saveError: null,
          commit: async () => true,
        }),
        rootTag,
      );
    });
    expect(collectTexts(rootTag).join(" ")).toContain("无人值守模式保护");
    const updatedSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "无人值守模式保护",
    )[0];
    expect(updatedSwitch?.props.value).toBe(true);
  });

  test("PolicyPanel renders host Antigravity subagent wait guard switch (default ON) and persists toggle cleanly", async () => {
    const { PolicyPanel } = await import("./policy-section");
    const committed: Array<{ antigravitySubagentWaitGuard: boolean }> = [];
    const initial = smartRouterSettingsSchema.parse({});
    expect(initial.policy.antigravitySubagentWaitGuard).toBe(true);

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(PolicyPanel, {
          theme: THEME,
          compact: false,
          values: initial,
          saving: false,
          saveError: null,
          commit: async (next) => {
            committed.push({
              antigravitySubagentWaitGuard: next.policy.antigravitySubagentWaitGuard,
            });
            return true;
          },
        }),
        rootTag,
      );
    });

    // Collapsed summary includes "AGY 禁内置 schedule" and "流式熔断" by default.
    const collapsedText = collectTexts(rootTag).join(" ");
    expect(collapsedText).toContain("AGY 禁内置 schedule");
    expect(collapsedText).toContain("流式熔断");

    const expandBtn = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "展开或收起配额与恢复策略",
    )[0];
    expect(expandBtn).toBeDefined();
    await act(async () => {
      (expandBtn!.props.onPress as () => void)();
    });

    const streamSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "流式复读与角色标签泄露熔断",
    )[0];
    expect(streamSwitch).toBeDefined();
    expect(streamSwitch!.props.value).toBe(true);

    const waitSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "禁用 Antigravity 内置 schedule",
    )[0];
    expect(waitSwitch).toBeDefined();
    expect(waitSwitch!.props.value).toBe(true);

    await act(async () => {
      (waitSwitch!.props.onValueChange as (v: boolean) => void)(false);
    });
    expect(committed).toEqual([{ antigravitySubagentWaitGuard: false }]);

    const disabled = smartRouterSettingsSchema.parse({
      policy: { antigravitySubagentWaitGuard: false },
    });
    await act(async () => {
      rnRenderer.render(
        React.createElement(PolicyPanel, {
          theme: THEME,
          compact: false,
          values: disabled,
          saving: false,
          saveError: null,
          commit: async () => true,
        }),
        rootTag,
      );
    });
    expect(collectTexts(rootTag).join(" ")).not.toContain("AGY 禁内置 schedule");
    const updatedSwitch = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSwitch" && n.props.label === "禁用 Antigravity 内置 schedule",
    )[0];
    expect(updatedSwitch?.props.value).toBe(false);
  });
});

describe("Settings UI declutter, paid+credits display, and atomic allowCreditsBurn controls", () => {
  test("summarizeActiveAnomalies hides unavailable/paused built-ins while surfacing custom unauthenticated slots and broken primary route candidates", async () => {
    const { summarizeActiveAnomalies } = await import("./settings-screen");
    const nowMs = Date.parse("2026-12-18T08:00:00.000Z");

    const cleanPreview = makePreview({
      providerProfiles: [
        {
          id: "copilot",
          label: "GitHub Copilot",
          extendsProvider: null,
          baseFamily: "other",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "unavailable",
        },
        {
          id: "opencode",
          label: "OpenCode",
          extendsProvider: null,
          baseFamily: "other",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "unavailable",
        },
        {
          id: "muse",
          label: "Muse Code",
          extendsProvider: null,
          baseFamily: "other",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "unavailable",
        },
        {
          id: "codex",
          label: "Codex",
          extendsProvider: null,
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "primary@example.com",
          lifecycleState: "authenticated_ready",
        },
      ],
    });
    expect(summarizeActiveAnomalies(cleanPreview, null, nowMs, {})).toBeNull();

    // Custom unauthenticated slot + broken primary candidate in a fallback-succeeded route MUST still surface!
    const alertPreview = makePreview({
      routes: [
        {
          routeId: "bug",
          routeName: "Bug",
          description: "",
          strategy: "priority",
          ok: true,
          winner: {
            provider: "codex",
            model: "gpt-6.3-astra",
            modeId: "full-access",
            thinkingOptionId: "max",
            serviceTier: "priority",
            codexFastReason: "pace_healthy",
            codexFastSummary: "Fast",
            tier: "secondary",
            reason: "secondary_fallback",
            reasonSummary: "降级备选",
            quotaSummary: "周余 90%",
          },
          warning: null,
          error: null,
          candidates: [
            {
              provider: "antigravity",
              model: "gemini-4-neon",
              modeId: null,
              thinkingOptionId: null,
              tier: "primary",
              status: "disabled_on_host",
              weeklyRemainingPct: null,
              sessionRemainingPct: null,
              hoursToReset: null,
              isExpiring: false,
              burnUrgency: null,
              skipReason: "本机已禁用",
              quotaSummary: null,
            },
            {
              provider: "codex",
              model: "gpt-6.3-astra",
              modeId: "full-access",
              thinkingOptionId: "max",
              tier: "secondary",
              status: "healthy",
              weeklyRemainingPct: 90,
              sessionRemainingPct: 95,
              hoursToReset: 100,
              isExpiring: false,
              burnUrgency: 0.9,
              skipReason: null,
              quotaSummary: "周余 90%",
            },
          ],
        },
      ],
      providerProfiles: [
        ...cleanPreview.providerProfiles,
        {
          id: "codex-new",
          label: "Codex · new",
          extendsProvider: "codex",
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/codex/new",
          authStatus: "unauthenticated",
          accountLabel: null,
          lifecycleState: "created_unauthenticated",
        },
      ],
    });
    const alerts = summarizeActiveAnomalies(alertPreview, null, nowMs, {});
    expect(alerts).not.toBeNull();
    expect(alerts!.items.some((i) => i.text.includes("Copilot") || i.text.includes("OpenCode") || i.text.includes("Muse"))).toBe(false);
    expect(alerts!.items.some((i) => i.text.includes("Codex · new 待登录") && i.action?.kind === "login")).toBe(true);
    expect(alerts!.items.some((i) => i.text.includes("路由「Bug」主力") && i.text.includes("已禁用"))).toBe(true);
  });

  test("AccountsSection hides unavailable/Paseo-disabled built-ins, displays paid+credits cleanly without 免费保护, and toggles allowCreditsBurn atomically for both built-in and custom Codex slots", async () => {
    const { AccountsSection } = await import("./accounts-section");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const committed: SmartRouterConfig[] = [];

    const invoke = async (method: string) => {
      throw new Error(`Unexpected RPC ${method}`);
    };
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    const previewData = makePreview({
      providers: [
        { id: "copilot", label: "GitHub Copilot", available: false, disabled: false, models: [], modes: [], thinkingOptions: [] },
        { id: "opencode", label: "OpenCode", available: false, disabled: false, models: [], modes: [], thinkingOptions: [] },
        { id: "muse", label: "Muse Code", available: false, disabled: false, models: [], modes: [], thinkingOptions: [] },
        { id: "pi", label: "Pi", available: false, disabled: true, models: [], modes: [], thinkingOptions: [] },
        { id: "codex", label: "Codex", available: true, disabled: false, models: [], modes: [], thinkingOptions: [] },
        { id: "codex-plus", label: "Codex · plus", available: true, disabled: false, models: [], modes: [], thinkingOptions: [] },
      ],
      providerProfiles: [
        {
          id: "copilot",
          label: "GitHub Copilot",
          extendsProvider: null,
          baseFamily: "other",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "unavailable",
        },
        {
          id: "pi",
          label: "Pi",
          extendsProvider: null,
          baseFamily: "pi",
          enabled: false,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "disabled",
        },
        {
          id: "codex",
          label: "Codex",
          extendsProvider: null,
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "builtin@example.com",
          lifecycleState: "authenticated_ready",
        },
        {
          id: "codex-plus",
          label: "Codex · plus",
          extendsProvider: "codex",
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: true,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: "~/.ai-accounts/codex/plus",
          authStatus: "authenticated",
          accountLabel: "plus@example.com",
          lifecycleState: "authenticated_ready",
        },
      ],
      usage: [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "plus",
          accountLabel: "builtin@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "five_hour", label: "5-hour", usedPct: 5, remainingPct: 95, resetsAt: "2026-12-18T12:00:00.000Z", durationSeconds: 18000 },
            { id: "weekly", label: "Weekly", usedPct: 10, remainingPct: 90, resetsAt: "2026-12-24T12:00:00.000Z", durationSeconds: 604800 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 12000, unit: "credits" }],
        },
        {
          sourceId: "codex-plus",
          status: "available",
          planLabel: "plus",
          accountLabel: "plus@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "five_hour", label: "5-hour", usedPct: 0, remainingPct: 100, resetsAt: "2026-12-18T12:00:00.000Z", durationSeconds: 18000 },
            { id: "weekly", label: "Weekly", usedPct: 0, remainingPct: 100, resetsAt: "2026-12-24T12:00:00.000Z", durationSeconds: 604800 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
        },
      ],
    });

    const initialConfig = smartRouterSettingsSchema.parse({
      providerControls: {
        "codex-plus": { paused: false, billingMode: "auto", allowCreditsBurn: true, note: "" },
      },
    });

    const { rootTag } = mountTree(React.createElement("RNView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            { invoke, subscribe },
            React.createElement(AccountsSection, {
              theme: THEME as never,
              compact: false,
              data: previewData,
              previewPending: false,
              previewError: null,
              values: initialConfig,
              saving: false,
              nowMs: Date.parse("2026-12-18T08:00:00.000Z"),
              commit: async (next) => {
                committed.push(next);
                return true;
              },
              onRefresh: () => {},
            }),
          ),
        ),
        rootTag,
      );
    });

    const allText = collectTexts(rootTag).join(" ");
    // Unavailable & Paseo-disabled built-ins must be hidden!
    expect(allText).not.toContain("GitHub Copilot");
    expect(allText).not.toContain("OpenCode");
    expect(allText).not.toContain("Muse Code");
    expect(allText).not.toContain("Pi");
    // Paid subscription with credits must show credits cleanly and NOT 免费保护!
    expect(allText).not.toContain("免费保护");
    expect(allText).toContain("剩 35,411 credits");
    // Armed below cutoff renders "已允许 credits" (distinct from active burn)
    expect(allText).toContain("已允许 credits");
    expect(allText).not.toContain("正在消耗 credits");

    // Built-in `codex` with credits > 0 must ALSO expose `···` menu with `允许消耗 credits`!
    const builtinMenuBtn = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "更多操作 Codex" && typeof n.props.onPress === "function",
    )[0];
    expect(builtinMenuBtn).toBeDefined();
    await act(async () => {
      (builtinMenuBtn!.props.onPress as () => void)();
    });

    const allowBurnBtn = findNodes(
      rootTag,
      (n) =>
        n.props.accessibilityLabel === "允许 Codex 消耗 credits" &&
        typeof n.props.onPress === "function",
    )[0];
    expect(allowBurnBtn).toBeDefined();
    await act(async () => {
      (allowBurnBtn!.props.onPress as () => void)();
    });

    expect(committed.length).toBe(1);
    expect(committed[0]?.providerControls.codex?.allowCreditsBurn).toBe(true);
    expect(committed[0]?.providerControls["codex-plus"]?.allowCreditsBurn).toBe(true);

    // Re-render with exhausted weekly quota: non-burn slot shows 周已满, burn-enabled slot shows 正在消耗 credits
    const burningPreview = makePreview({
      providers: previewData.providers,
      providerProfiles: previewData.providerProfiles,
      usage: [
        {
          sourceId: "codex",
          status: "available",
          planLabel: "prolite",
          accountLabel: "builtin@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "five_hour", label: "5-hour", usedPct: 0, remainingPct: 100, resetsAt: "2026-12-18T12:00:00.000Z", durationSeconds: 18000 },
            { id: "weekly", label: "Weekly", usedPct: 100, remainingPct: 0, resetsAt: "2026-12-24T12:00:00.000Z", durationSeconds: 604800 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 0, unit: "credits" }],
        },
        {
          sourceId: "codex-plus",
          status: "available",
          planLabel: "plus",
          accountLabel: "plus@example.com",
          authStatus: "authenticated",
          windows: [
            { id: "five_hour", label: "5-hour", usedPct: 100, remainingPct: 0, resetsAt: "2026-12-18T12:00:00.000Z", durationSeconds: 18000 },
            { id: "weekly", label: "Weekly", usedPct: 98, remainingPct: 2, resetsAt: "2026-12-24T12:00:00.000Z", durationSeconds: 604800 },
          ],
          balances: [{ id: "credits", label: "Credits", remaining: 35410.82, unit: "credits" }],
        },
      ],
    });
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            { invoke, subscribe },
            React.createElement(AccountsSection, {
              theme: THEME as never,
              compact: false,
              data: burningPreview,
              previewPending: false,
              previewError: null,
              values: initialConfig,
              saving: false,
              nowMs: Date.parse("2026-12-18T08:00:00.000Z"),
              commit: async () => true,
              onRefresh: () => {},
            }),
          ),
        ),
        rootTag,
      );
    });
    const burningText = collectTexts(rootTag).join(" ");
    expect(burningText).toContain("周已满");
    expect(burningText).toContain("正在消耗 credits");
    expect(burningText).not.toContain("正常");

    queryClient.clear();
  });

  test("Cross-family review #15, #16, #17, #18: manual metered on Plus+credits, hidden unavailable built-in cooldowns, missing custom slot in RouteEditor, and non-default RouteRow label", async () => {
    const { summarizeActiveAnomalies } = await import("./settings-screen");
    const { RouteRow } = await import("./route-card");
    const { AccountsSection } = await import("./accounts-section");

    // #16: unavailable built-in copilot with active cooldown is hidden from AnomalyStrip
    const anomalyPreview = makePreview({
      providers: [
        { id: "copilot", label: "GitHub Copilot", available: false, disabled: false, models: [], modes: [], thinkingOptions: [] },
        { id: "codex", label: "Codex", available: true, disabled: false, models: [], modes: [], thinkingOptions: [] },
      ],
      providerProfiles: [
        {
          id: "copilot",
          label: "GitHub Copilot",
          extendsProvider: null,
          baseFamily: "other",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "unknown",
          accountLabel: null,
          lifecycleState: "unavailable",
        },
        {
          id: "codex",
          label: "Codex",
          extendsProvider: null,
          baseFamily: "codex",
          enabled: true,
          isCustomProfile: false,
          billingMode: "subscription",
          hasApiKeyEnv: false,
          baseUrlHost: null,
          isolatedHomePath: null,
          authStatus: "authenticated",
          accountLabel: "a@example.com",
          lifecycleState: "authenticated_ready",
        },
      ],
      cooldowns: [
        {
          provider: "copilot",
          untilIso: "2026-12-18T12:00:00.000Z",
          reason: "rate limit",
          setAt: "2026-12-18T07:55:00.000Z",
        },
      ],
    });
    const anomaly = summarizeActiveAnomalies(
      anomalyPreview,
      null,
      Date.parse("2026-12-18T08:00:00.000Z"),
      {},
    );
    expect(anomaly).toBeNull();

    // #18: custom slot `codex-work` must NOT be mislabeled `默认` when `codex-work-alt` also exists
    const workProviders = [
      { id: "codex-work", label: "Codex · work", available: true, disabled: false, models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }], modes: [], thinkingOptions: [] },
      { id: "codex-work-alt", label: "Codex · work-alt", available: true, disabled: false, models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }], modes: [], thinkingOptions: [] },
    ];
    const workProfiles = [
      {
        id: "codex-work",
        label: "Codex · work",
        extendsProvider: "codex",
        baseFamily: "codex" as const,
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription" as const,
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: "~/.ai-accounts/codex/work",
        authStatus: "authenticated" as const,
        accountLabel: "w@example.com",
        lifecycleState: "authenticated_ready" as const,
      },
      {
        id: "codex-work-alt",
        label: "Codex · work-alt",
        extendsProvider: "codex",
        baseFamily: "codex" as const,
        enabled: true,
        isCustomProfile: true,
        billingMode: "subscription" as const,
        hasApiKeyEnv: false,
        baseUrlHost: null,
        isolatedHomePath: "~/.ai-accounts/codex/work-alt",
        authStatus: "authenticated" as const,
        accountLabel: "w2@example.com",
        lifecycleState: "authenticated_ready" as const,
      },
    ];
    const route = smartRouterSettingsSchema.parse({
      routes: [
        {
          id: "bug",
          name: "Bug",
          strategy: "priority",
          candidates: [{ provider: "codex-work", model: "gpt-6.3-astra", tier: "primary" }],
        },
      ],
    }).routes[0]!;
    const { rootTag: rowTag } = mountTree(React.createElement("RNView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(RouteRow, {
          theme: THEME as never,
          compact: false,
          route,
          preview: {
            routeId: "bug",
            routeName: "Bug",
            description: "",
            strategy: "priority",
            ok: true,
            winner: {
              provider: "codex-work",
              model: "gpt-6.3-astra",
              modeId: "full-access",
              thinkingOptionId: "max",
              serviceTier: "priority",
              codexFastReason: "pace_healthy",
              codexFastSummary: "周额度充足",
              tier: "primary",
              reason: "primary_order",
              reasonSummary: "主力顺位命中",
              quotaSummary: "周余 90%",
            },
            warning: null,
            error: null,
            candidates: [],
          },
          pending: false,
          isDefault: false,
          providers: workProviders,
          providerProfiles: workProfiles,
          fastValue: "priority",
          onEdit: () => {},
        }),
        rowTag,
      );
    });
    const rowText = collectTexts(rowTag).join(" ");
    expect(rowText).not.toContain("· 默认");

    // #15: manual billingMode="metered" on Plus+credits Codex subscription keeps credits control & does NOT label `按量 API`
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rootTag: acctTag } = mountTree(React.createElement("RNView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            { invoke: async () => ({}), subscribe: () => () => {} },
            React.createElement(AccountsSection, {
              theme: THEME as never,
              compact: false,
              data: makePreview({
                providers: [{ id: "codex", label: "Codex", available: true, disabled: false, models: [], modes: [], thinkingOptions: [] }],
                providerProfiles: [
                  {
                    id: "codex",
                    label: "Codex",
                    extendsProvider: null,
                    baseFamily: "codex",
                    enabled: true,
                    isCustomProfile: false,
                    billingMode: "subscription",
                    hasApiKeyEnv: false,
                    baseUrlHost: null,
                    isolatedHomePath: null,
                    authStatus: "authenticated",
                    accountLabel: "plus@example.com",
                    lifecycleState: "authenticated_ready",
                  },
                ],
                usage: [
                  {
                    sourceId: "codex",
                    status: "available",
                    planLabel: "plus",
                    accountLabel: "plus@example.com",
                    authStatus: "authenticated",
                    windows: [
                      { id: "five_hour", label: "5-hour", usedPct: 10, remainingPct: 90, resetsAt: "2026-12-18T12:00:00.000Z", durationSeconds: 18000 },
                      { id: "weekly", label: "Weekly", usedPct: 20, remainingPct: 80, resetsAt: "2026-12-24T12:00:00.000Z", durationSeconds: 604800 },
                    ],
                    balances: [{ id: "credits", label: "Credits", remaining: 500, unit: "credits" }],
                  },
                ],
              }),
              previewPending: false,
              previewError: null,
              values: smartRouterSettingsSchema.parse({
                providerControls: {
                  codex: { paused: false, billingMode: "metered", allowCreditsBurn: false, note: "" },
                },
              }),
              saving: false,
              nowMs: Date.parse("2026-12-18T08:00:00.000Z"),
              commit: async () => true,
              onRefresh: () => {},
            }),
          ),
        ),
        acctTag,
      );
    });
    const acctText = collectTexts(acctTag).join(" ");
    expect(acctText).not.toContain("按量 API");
    expect(acctText).toContain("剩 500 credits");
    queryClient.clear();
  });

  test("PolicyPanel consolidates global wait into one select visible even when routeFailoverEnabled is OFF, and normalizes rollback mirror", async () => {
    const { PolicyPanel } = await import("./policy-section");
    const commits: Array<{ minWait: number; botMirror: number }> = [];
    const values = smartRouterSettingsSchema.parse({
      recovery: {
        enabled: true,
        routeFailoverEnabled: false,
        routeFailoverMinWaitMinutes: 50,
        botHandoffThresholdMinutes: 50,
      },
    });

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(PolicyPanel, {
          theme: THEME,
          compact: false,
          values,
          saving: false,
          saveError: null,
          commit: async (next) => {
            commits.push({
              minWait: next.recovery.routeFailoverMinWaitMinutes,
              botMirror: next.recovery.botHandoffThresholdMinutes,
            });
            return true;
          },
        }),
        rootTag,
      );
    });

    // Collapsed summary displays unified wait line.
    expect(collectTexts(rootTag).join(" ")).toContain("50 分钟线");

    const expandBtn = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "展开或收起配额与恢复策略",
    )[0];
    await act(async () => {
      (expandBtn!.props.onPress as () => void)();
    });

    const allSelectLabels = findNodes(rootTag, (n) => n.type === "PaseoSettingsSelect").map(
      (n) => String(n.props.label),
    );
    expect(allSelectLabels).not.toContain("等待超过多久交给 Bot");
    expect(allSelectLabels).toContain("等待超过多久切换或交办");

    const waitSelect = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSelect" && n.props.label === "等待超过多久切换或交办",
    )[0];
    expect(waitSelect).toBeDefined();
    const waitProps = controlCallbacks.get(String(waitSelect!.props.testControlId)) as {
      options: Array<{ value: string; label: string }>;
      onValueChange: (v: string) => void;
    };
    expect(waitProps.options.map((o) => o.value)).toContain("50");

    // Choosing 0 minutes clamps deprecated botHandoffThresholdMinutes mirror to >= 30.
    await act(async () => {
      waitProps.onValueChange("0");
    });
    expect(commits).toEqual([{ minWait: 0, botMirror: 30 }]);
  });

  test("RouteRow stays calm at rest and discloses non-default failoverPolicy only when expanded", async () => {
    const { RouteRow } = await import("./route-card");
    const route = smartRouterSettingsSchema.parse({
      routes: [
        {
          id: "design",
          name: "Design",
          strategy: "priority",
          failoverPolicy: { mode: "wait_only" },
          candidates: [{ provider: "claude", model: "opus", tier: "primary" }],
        },
      ],
    }).routes[0]!;

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(RouteRow, {
          theme: THEME as never,
          compact: false,
          route,
          preview: null,
          pending: false,
          isDefault: false,
          providers: [],
          providerProfiles: [],
          fastValue: "priority",
          onEdit: () => {},
        }),
        rootTag,
      );
    });

    expect(collectTexts(rootTag).join(" ")).not.toContain("仅等重置");

    const toggle = findNodes(
      rootTag,
      (n) => n.props.accessibilityLabel === "Design，展开候选明细",
    )[0];
    expect(toggle).toBeDefined();
    await act(async () => {
      (toggle!.props.onPress as () => void)();
    });

    expect(collectTexts(rootTag).join(" ")).toContain("顺位优先 · 1 个候选 · 仅等重置");
  });

  test("RouteEditor exposes single failoverPolicy select defaulting to global and saves wait_only cleanly", async () => {
    const { RouteEditor } = await import("./route-editor");
    const { routeToDraft } = await import("./config-edit");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const saved: Array<{ failoverPolicy?: unknown }> = [];
    const cfg = smartRouterSettingsSchema.parse({
      routes: [
        {
          id: "design",
          name: "Design",
          candidates: [{ provider: "claude", model: "opus", tier: "primary" }],
        },
      ],
      recovery: { routeFailoverMinWaitMinutes: 50, botHandoffThresholdMinutes: 50 },
    });

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(
            PluginRpcProvider,
            {
              value: {
                invoke: async () => ({
                  routes: [],
                  providers: [],
                  providerProfiles: [],
                  disabledFamilies: [],
                  usage: [],
                  cooldowns: [],
                  recentDecisions: [],
                  usageFetchedAt: null,
                  stateEpoch: 1,
                }),
                subscribe: () => () => {},
              },
            },
            React.createElement(RouteEditor, {
              theme: THEME as never,
              compact: false,
              initialDraft: routeToDraft(cfg.routes[0]!),
              config: cfg,
              providers: [
                {
                  id: "claude",
                  label: "Claude",
                  available: true,
                  disabled: false,
                  models: [{ id: "opus", label: "Opus" }],
                  modes: [],
                  thinkingOptions: [],
                },
              ],
              saving: false,
              saveError: null,
              onSave: async (_next, route) => {
                saved.push({ failoverPolicy: route.failoverPolicy });
                return true;
              },
              onDelete: async () => true,
              onClose: () => {},
            }),
          ),
        ),
        rootTag,
      );
    });

    const patienceSelect = findNodes(
      rootTag,
      (n) => n.type === "PaseoSettingsSelect" && n.props.label === "限额切模耐心",
    )[0];
    expect(patienceSelect).toBeDefined();
    expect(patienceSelect!.props.value).toBe("inherit");
    const selectCtrl = controlCallbacks.get(String(patienceSelect!.props.testControlId)) as {
      options: Array<{ value: string; label: string }>;
      onValueChange: (v: string) => void;
    };
    expect(selectCtrl.options[0]).toEqual({ value: "inherit", label: "跟随全局（当前 50 分钟）" });
    expect(selectCtrl.options[1]).toEqual({ value: "wait_only", label: "仅等重置（不自动降级）" });

    await act(async () => {
      selectCtrl.onValueChange("wait_only");
    });

    const saveBtn = findNodes(
      rootTag,
      (n) => n.type === "RNPressable" && n.props.accessibilityLabel === "保存",
    )[0];
    expect(saveBtn).toBeDefined();
    await act(async () => {
      (saveBtn!.props.onPress as () => void)();
    });

    expect(saved).toEqual([{ failoverPolicy: { mode: "wait_only" } }]);
    queryClient.clear();
  });

  test("CL-5: useRouterPreview snapshots RPC before cancelQueries, blocks cross-host cache contamination/retirement, and isolates refreshing per host", async () => {
    const { useRouterPreview } = await import("./use-router-preview");
    const configA = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature A", candidates: [{ provider: "codex", model: "gpt-5", tier: "primary" }] }],
    });
    const configB = smartRouterSettingsSchema.parse({
      routes: [{ id: "feature", name: "Feature B", candidates: [{ provider: "claude", model: "claude-opus", tier: "primary" }] }],
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let releaseCancel!: () => void;
    let holdCancel = false;
    const origCancel = queryClient.cancelQueries.bind(queryClient);
    queryClient.cancelQueries = (async (...args: Parameters<typeof origCancel>) => {
      if (holdCancel) {
        holdCancel = false;
        await new Promise<void>((r) => {
          releaseCancel = r;
        });
      }
      return origCancel(...args);
    }) as typeof queryClient.cancelQueries;

    const rpcLog: Array<{ host: string; routeName?: string; refreshUsage?: boolean }> = [];
    let releaseHostBManual!: (v: RouterPreviewOutput) => void;
    const makeInvokeForHost = (host: "host-A" | "host-B") => async (method: string, input: unknown) => {
      if (method !== routerPreviewRpc.name) throw new Error(`Unexpected ${method}`);
      const payload = input as { draftConfig?: { routes?: Array<{ name?: string }> }; refreshUsage?: boolean };
      rpcLog.push({
        host,
        routeName: payload.draftConfig?.routes?.[0]?.name,
        refreshUsage: payload.refreshUsage,
      });
      if (host === "host-B" && payload.refreshUsage) {
        return new Promise<RouterPreviewOutput>((resolve) => {
          releaseHostBManual = resolve;
        });
      }
      return makePreview({
        instanceId: host === "host-A" ? "inst-A" : "inst-B",
        stateEpoch: host === "host-A" ? 3 : 9,
      });
    };
    const invokeA = makeInvokeForHost("host-A");
    const invokeB = makeInvokeForHost("host-B");
    const subscribe = () => {
      const handle = (() => {}) as (() => void) & { ready: Promise<void> };
      handle.ready = Promise.resolve();
      return handle;
    };

    let hookApi!: ReturnType<typeof useRouterPreview>;
    function HostSwitchHarness({ hostId }: { hostId: "host-A" | "host-B" }) {
      hookApi = useRouterPreview(hostId === "host-A" ? configA : configB, { hostId });
      return React.createElement(
        "RCTText",
        {},
        `${hostId}|${hookApi.data?.instanceId ?? "-"}|${String(hookApi.refreshing)}`,
      );
    }
    const renderHost = (hostId: "host-A" | "host-B") =>
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(
          PluginRpcProvider,
          { invoke: hostId === "host-A" ? invokeA : invokeB, subscribe },
          React.createElement(HostSwitchHarness, { hostId }),
        ),
      );

    const { rootTag } = mountTree(React.createElement("RCTView"));
    await act(async () => {
      rnRenderer.render(renderHost("host-A"), rootTag);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(hookApi.data?.instanceId).toBe("inst-A");

    // Start Host A refresh while cancelQueries is suspended, switch to Host B, release cancel, switch back to Host A.
    holdCancel = true;
    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = hookApi.refresh({ forceUsage: true });
      await new Promise((r) => setTimeout(r, 5));
    });
    await act(async () => {
      rnRenderer.render(renderHost("host-B"), rootTag);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    // Host B must NOT show Host A's in-flight refreshing state!
    expect(hookApi.refreshing).toBe(false);
    expect(hookApi.data?.instanceId).toBe("inst-B");

    releaseCancel();
    await act(async () => {
      rnRenderer.render(renderHost("host-A"), rootTag);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    if (releaseHostBManual) {
      releaseHostBManual(makePreview({ instanceId: "inst-B", stateEpoch: 10 }));
    }
    await act(async () => {
      await refreshPromise;
      await new Promise((r) => setTimeout(r, 20));
    });

    // Host B must NEVER have been invoked with Host A's config or refreshUsage!
    expect(rpcLog.some((r) => r.host === "host-B" && (r.refreshUsage || r.routeName === "Feature A"))).toBe(false);
    // Host A cache must remain inst-A (never contaminated with inst-B or retiring inst-A).
    expect(hookApi.data?.instanceId).toBe("inst-A");
    // Host A subsequent refresh with real inst-A epoch 4 must be accepted (not retired!).
    await act(async () => {
      await hookApi.refresh({ forceUsage: true });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(hookApi.data?.instanceId).toBe("inst-A");
    queryClient.clear();
  });

  test("CL-11: rejects retired instances on empty cache, advances restarted daemon on active refresh, and blocks late retired resurrection", async () => {
    const { acceptHostSnapshot, applyAccountStateEvent } = await import("./state-sync");
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hostId = "host-cl11";

    // Retire inst-1 via daemon restart to inst-2.
    applyAccountStateEvent(queryClient, hostId, {
      instanceId: "inst-1",
      stateEpoch: 5,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-26T10:00:00.000Z",
    });
    applyAccountStateEvent(queryClient, hostId, {
      instanceId: "inst-2",
      stateEpoch: 0,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-26T10:00:05.000Z",
    });

    // (11a) Empty cache (prev === undefined) must REJECT retired inst-1 (return undefined, never cache inst-1),
    // and fetchAcceptedHostSnapshot retries once on cold cache to converge onto live inst-2 without returning undefined.
    const { fetchAcceptedHostSnapshot, routerPreviewQueryKey } = await import("./state-sync");
    const retiredInst1 = makePreview({
      instanceId: "inst-1",
      stateEpoch: 5,
      generatedAt: "2026-12-26T10:00:06.000Z",
    });
    expect(acceptHostSnapshot(queryClient, hostId, undefined, retiredInst1)).toBeUndefined();
    const liveInst2Cold = makePreview({
      instanceId: "inst-2",
      stateEpoch: 1,
      generatedAt: "2026-12-26T10:00:07.000Z",
    });
    let coldFetchCount = 0;
    const converged = await fetchAcceptedHostSnapshot({
      queryClient,
      hostId,
      queryKey: routerPreviewQueryKey(hostId, "cold-cl11"),
      fetchSnapshot: async () => {
        coldFetchCount += 1;
        return coldFetchCount === 1 ? retiredInst1 : liveInst2Cold;
      },
    });
    expect(coldFetchCount).toBe(2);
    expect(converged).toBe(liveInst2Cold);

    // (11b) During SSE reconnect backoff (latestTarget still inst-2), daemon restarts to live inst-3.
    // Active refresh receiving unretired inst-3 must advance tracker to inst-3 and retire inst-2.
    const curInst2 = makePreview({
      instanceId: "inst-2",
      stateEpoch: 3,
      generatedAt: "2026-12-26T10:01:00.000Z",
    });
    const liveInst3 = makePreview({
      instanceId: "inst-3",
      stateEpoch: 0,
      generatedAt: "2026-12-26T10:01:10.000Z",
    });
    const accepted3 = acceptHostSnapshot(queryClient, hostId, curInst2, liveInst3, {
      activeRefresh: true,
    });
    expect(accepted3).toBe(liveInst3);

    // Late SSE event from now-retired inst-2 MUST NOT resurrect inst-2 or retire live inst-3!
    applyAccountStateEvent(queryClient, hostId, {
      instanceId: "inst-2",
      stateEpoch: 4,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-26T10:01:12.000Z",
    });
    expect(acceptHostSnapshot(queryClient, hostId, liveInst3, curInst2)).toBe(liveInst3);
    expect(
      acceptHostSnapshot(
        queryClient,
        hostId,
        undefined,
        makePreview({ instanceId: "inst-2", stateEpoch: 4, generatedAt: "2026-12-26T10:01:13.000Z" }),
      ),
    ).toBeUndefined();

    // (11c) Cold cache receiving SSE for new instance B BEFORE an older in-flight fetch for unseen instance A
    // resolves must reject A without retiring B!
    const coldHostId = "host-cl11-cold-sse";
    const { getHostEpochSeq } = await import("./state-sync");
    const preSseSeq = getHostEpochSeq(queryClient, coldHostId);
    applyAccountStateEvent(queryClient, coldHostId, {
      instanceId: "inst-B",
      stateEpoch: 1,
      reason: "snapshot",
      providerId: null,
      updatedAt: "2026-12-26T10:02:00.000Z",
    });
    const staleA = makePreview({ instanceId: "inst-A", stateEpoch: 9, generatedAt: "2026-12-26T10:01:59.000Z" });
    const freshB = makePreview({ instanceId: "inst-B", stateEpoch: 1, generatedAt: "2026-12-26T10:02:01.000Z" });
    expect(
      acceptHostSnapshot(queryClient, coldHostId, undefined, staleA, { startedAtTargetSeq: preSseSeq }),
    ).toBeUndefined();
    expect(acceptHostSnapshot(queryClient, coldHostId, undefined, freshB)).toBe(freshB);
    queryClient.clear();
  });

  test("CL-12: subscribeWithReconnect catches sync start() throw, releases sync-closed handle, absorbs ready rejection, and blocks dropped events", async () => {
    const { subscribeWithReconnect } = await import("./subscriptions");

    // 1) Synchronous throw from start() is caught (does not throw uncaught) and schedules reconnect.
    let attempts = 0;
    const stop1 = subscribeWithReconnect(
      () => {
        attempts += 1;
        throw new Error("sync bridge failure");
      },
      () => {},
    );
    expect(attempts).toBe(1);
    stop1();

    // 2) Synchronous onClosed() before start() returns must release handle immediately without leaking,
    // absorb rejected ready promise, and ignore late events emitted on the dropped handle.
    let released = 0;
    let delivered = 0;
    let leakedEmit: ((ev: string) => void) | null = null;
    const stop2 = subscribeWithReconnect<string>(
      (onEvent, onClosed) => {
        leakedEmit = onEvent;
        onClosed();
        return {
          ready: Promise.reject(new Error("closed during handshake")),
          release: async () => {
            released += 1;
          },
        };
      },
      () => {
        delivered += 1;
      },
    );
    expect(released).toBe(1);
    leakedEmit?.("stale-event-after-sync-close");
    await new Promise((r) => setTimeout(r, 10));
    expect(delivered).toBe(0);
    stop2();
  });
});
