import { afterEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { PluginRpcProvider, type PluginSubscriptionObserver } from "@getpaseo/plugin/client/host";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const rpcContextMod = require("../node_modules/@getpaseo/plugin/dist/client/rpc-context.js");

mock.module("@getpaseo/plugin/client", () => ({
  useRpc: rpcContextMod.useRpc,
  useSubscription: rpcContextMod.useSubscription,
  useSettings: () => ({ status: "loading" }),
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
      value,
      onValueChange,
      disabled,
    }: {
      label: string;
      value: string;
      onValueChange(v: string): void;
      disabled?: boolean;
    }) =>
      React.createElement(
        "PaseoSettingsSelect",
        { label, value, onValueChange, disabled },
        React.createElement("RCTText", {}, label),
      ),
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
  while (mountedRoots.length > 0) {
    const tag = mountedRoots.pop()!;
    await act(async () => {
      rnRenderer.unmountComponentAtNode(tag);
    });
  }
  virtualNodes.clear();
  controlCallbacks.clear();
  toastMessages.length = 0;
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
  });
});
