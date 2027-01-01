import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type {
  AgentToolDefinition,
  PluginHandlerContext,
  PluginServerContext,
} from "@getpaseo/plugin/server";
import { isHiddenHelperAgent, residentBot } from "../../shared/bot-identity";
import { shortHostLabel } from "../../shared/inbox-snapshot";
import { hasGuardLabel } from "../../shared/label-guards";
import { classifyBusinessProject } from "../../shared/project-classifier";
import {
  buildSecretRequestFingerprint,
  sealedSecretFieldsPayloadSchema,
  sealedSudoPasswordPayloadSchema,
  sealedTerminalInputPayloadSchema,
  type BwsSecretMetadata,
  type HostSecretRuntimeSnapshot,
  type PendingSecretRequest,
  type ProactiveSecretSubmitInput,
  type SecretActionInput,
  type SecretActionOutput,
} from "../../shared/secret-request";
import { openSealedJson, type SealedEnvelope, type SealingTicket } from "../../shared/secret-seal";
import type { AskInboxConfig } from "../../shared/settings";
import { ASK_INBOX_SCREEN_ID } from "../../shared/types";
import type { AskToolLaunch } from "../ask-tool";
import {
  SecretBrokerSocketServer,
  type AskpassBrokerRequest,
  type AskpassBrokerResponse,
} from "./broker-socket";
import { BwsSecretProvider } from "./bws-provider";
import { HostKeychainStore } from "./keychain";
import {
  SecretRuntimeStore,
  zeroGrantFields,
  type EphemeralGrantField,
  type SecretMetaContext,
  type SudoWaiterResult,
} from "./secret-store";
import {
  createSecretRuntimeTools,
  REQUEST_SECRET_TOOL_NAME,
  RUN_WITH_SECRET_TOOL_NAME,
  SECRET_RUNTIME_GUIDANCE,
} from "./secret-tools";
import {
  ensureSudoShimFiles,
  formatSudoCommandDisplay,
  prependPathEntry,
  type MaterializedSudoShim,
} from "./sudo-shim";

type ServerPaseo = PluginHandlerContext["paseo"];
type ServerNotifications = PluginServerContext["notifications"];

export interface SecretRuntimeServiceOptions {
  readonly getConfig: () => AskInboxConfig;
  readonly notifications?: ServerNotifications;
  readonly paseoHome?: string;
  readonly keychain?: HostKeychainStore;
  readonly bwsProvider?: BwsSecretProvider;
  readonly now?: () => number;
  readonly ensureShimFiles?: (paseoHome: string) => Promise<MaterializedSudoShim>;
  readonly isWorkspaceArchiving?: (workspaceId: string | null | undefined) => boolean;
  readonly onAlertEvent?: (event: {
    readonly ok: boolean;
    readonly detailCode: "keychain_read_failed" | "delivery_failed";
    readonly attemptId: string;
  }) => void;
}

function defaultPaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  return fromEnv || join(homedir(), ".paseo");
}

const NOTIFICATION_WARNING = "授权已生效，但通知未送达。请在回执中重试通知，无需重新提交。";

async function sendNonSecretAgentMessage(
  paseo: ServerPaseo,
  agentId: string,
  text: string,
): Promise<{ readonly sent: boolean; readonly warning?: string }> {
  const handle = paseo.agents.ref(agentId);
  try {
    await handle.send(text, { activeTurnBehavior: "queue" });
    return { sent: true };
  } catch (firstErr) {
    // Older hosts without non-agent queue support reject activeTurnBehavior: "queue".
    const msg = firstErr instanceof Error ? firstErr.message : String(firstErr ?? "");
    if (/activeTurnBehavior/i.test(msg)) {
      try {
        await handle.send(text);
        return { sent: true };
      } catch {
        return {
          sent: false,
          warning: NOTIFICATION_WARNING,
        };
      }
    }
    return {
      sent: false,
      warning: NOTIFICATION_WARNING,
    };
  }
}

export class SecretRuntimeService {
  private readonly getConfig: () => AskInboxConfig;
  private readonly notifications?: ServerNotifications;
  private readonly paseoHome: string;
  private readonly now: () => number;
  private readonly ensureShimFilesFn: (paseoHome: string) => Promise<MaterializedSudoShim>;
  private readonly isWorkspaceArchiving?: (workspaceId: string | null | undefined) => boolean;
  private readonly onAlertEvent?: SecretRuntimeServiceOptions["onAlertEvent"];
  readonly store: SecretRuntimeStore;
  readonly keychain: HostKeychainStore;
  readonly bwsProvider: BwsSecretProvider;
  private readonly broker: SecretBrokerSocketServer;
  private readonly requestSecretTool: AgentToolDefinition;
  private readonly runWithSecretTool: AgentToolDefinition;

  private persistentPaseo: ServerPaseo | null = null;
  private lastPaseo: ServerPaseo | null = null;
  private hostIdentity: { serverId: string; hostLabel: string } | null = null;
  private keychainAvailable = false;
  private capabilitiesProbed = false;
  private keychainError?: string;
  private bwsProbeInFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(options: SecretRuntimeServiceOptions) {
    this.getConfig = options.getConfig;
    this.notifications = options.notifications;
    this.paseoHome = options.paseoHome ?? defaultPaseoHome();
    this.now = options.now ?? Date.now;
    this.ensureShimFilesFn = options.ensureShimFiles ?? ensureSudoShimFiles;
    this.isWorkspaceArchiving = options.isWorkspaceArchiving;
    this.onAlertEvent = options.onAlertEvent;
    this.store = new SecretRuntimeStore({ now: this.now });
    this.keychain = options.keychain ?? new HostKeychainStore();
    this.bwsProvider =
      options.bwsProvider ??
      new BwsSecretProvider({
        keychain: this.keychain,
        getBinary: () => this.getConfig().secretRuntime.bwsBinary,
        getTokenService: () => this.getConfig().secretRuntime.bwsAccessTokenKeychainService,
        now: this.now,
      });
    this.broker = new SecretBrokerSocketServer({
      paseoHome: this.paseoHome,
      onAskpass: (req, signal) => this.handleAskpass(req, signal),
    });

    const tools = createSecretRuntimeTools({
      store: this.store,
      bwsProvider: this.bwsProvider,
      resolveAgentMeta: (agentId, paseo, preloadedAgent) =>
        this.resolveAgentMeta(agentId, paseo, preloadedAgent),
      getPendingTtlMs: () => this.getConfig().secretRuntime.pendingTimeoutMinutes * 60_000,
      isEnabled: () => this.getConfig().secretRuntime.enabled,
      isWorkspaceArchiving: this.isWorkspaceArchiving,
      isEligibleInteractiveAgent: (agent) => this.isEligibleInteractiveAgent(agent),
      notifyRequest: (request) => this.notifySecretRequest(request),
    });
    this.requestSecretTool = tools.requestSecretTool;
    this.runWithSecretTool = tools.runWithSecretTool;
  }

  adoptPersistentPaseo(paseo: ServerPaseo): void {
    this.persistentPaseo = paseo;
    this.lastPaseo = paseo;
  }

  adoptPaseo(paseo: ServerPaseo): void {
    if (!this.persistentPaseo) {
      this.lastPaseo = paseo;
    }
  }

  onSettingsChanged(): void {
    this.capabilitiesProbed = false;
    this.bwsProvider.invalidateCache();
    this.hostIdentity = null;
    if (!this.getConfig().secretRuntime.enabled) {
      this.store.clearAllActive("cancelled");
    }
  }

  subscribe(listener: () => void): () => void {
    return this.store.subscribe(listener);
  }

  getActiveBlockerState() {
    return this.store.getActiveBlockerState();
  }

  isEligibleInteractiveAgent(agent: {
    readonly id?: string;
    readonly background?: boolean;
    readonly archivedAt?: string | null;
    readonly labels?: Readonly<Record<string, string>> | null;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
  }): boolean {
    if (!this.getConfig().secretRuntime.enabled) return false;
    if (agent.background || agent.archivedAt) return false;
    if (isHiddenHelperAgent(agent)) return false;
    return !hasGuardLabel(agent.labels, "paseo.schedule-run") && !hasGuardLabel(agent.labels, "paseo.schedule-id");
  }

  private async resolveHostIdentity(
    paseo?: ServerPaseo | null,
  ): Promise<{ readonly serverId: string; readonly hostLabel: string }> {
    const cfg = this.getConfig();
    if (this.hostIdentity) {
      return this.hostIdentity;
    }
    const client = paseo ?? this.lastPaseo;
    if (client) {
      const listed = await client.hosts.list().catch(() => null);
      const self = listed?.self;
      if (self?.serverId) {
        const label = shortHostLabel(
          self.label?.trim() || hostname(),
          cfg.hostLabelStripPrefix,
        );
        this.hostIdentity = { serverId: self.serverId, hostLabel: label };
        return this.hostIdentity;
      }
    }
    return {
      serverId: "local",
      hostLabel: shortHostLabel(hostname(), cfg.hostLabelStripPrefix),
    };
  }

  private async probeKeychain(service: string) {
    try {
      this.keychainAvailable = await this.keychain.hasPassword(service);
      this.keychainError = undefined;
      this.onAlertEvent?.({
        ok: true,
        detailCode: "keychain_read_failed",
        attemptId: `kc-ok-${this.now()}`,
      });
    } catch {
      this.keychainAvailable = false;
      this.keychainError = "KEYCHAIN_READ_FAILED: Check Login Keychain access and retry.";
      console.warn({ event: "keychain_read_failed" });
      this.onAlertEvent?.({
        ok: false,
        detailCode: "keychain_read_failed",
        attemptId: `kc-err-${this.now()}`,
      });
    }
    this.capabilitiesProbed = true;
  }

  private async probeCapabilities(forceRefresh = false): Promise<{
    readonly keychainSupported: boolean;
    readonly keychainAvailable: boolean;
    readonly bwsAvailable: boolean;
    readonly bwsItemCount: number | null;
    readonly error?: string;
  }> {
    const cfg = this.getConfig().secretRuntime;
    const prevKeychain = this.keychainAvailable;
    const prevBws = this.bwsProvider.peekStatus();
    if (!this.capabilitiesProbed || forceRefresh) {
      await this.probeKeychain(cfg.keychainService);
    }
    let error = prevBws.error;
    if (forceRefresh) {
      const bwsRes = await this.bwsProvider.listSecrets({ forceRefresh: true });
      error = bwsRes.error;
    } else if (!this.bwsProbeInFlight && prevBws.itemCount === null) {
      this.bwsProbeInFlight = this.bwsProvider
        .listSecrets({ forceRefresh: false })
        .then(() => {
          this.notifyListenersIfCapabilitiesChanged(prevKeychain, prevBws);
        })
        .catch(() => {})
        .finally(() => {
          this.bwsProbeInFlight = null;
        });
    }
    error = [this.keychainError, error].filter(Boolean).join(" ");
    const bwsStatus = this.bwsProvider.peekStatus();
    return {
      keychainSupported: this.keychain.supported,
      keychainAvailable: this.keychainAvailable,
      bwsAvailable: bwsStatus.available,
      bwsItemCount: bwsStatus.itemCount,
      ...(error ? { error } : {}),
    };
  }

  private notifyListenersIfCapabilitiesChanged(
    prevKeychain: boolean,
    prevBws: { available: boolean; itemCount: number | null; error?: string },
  ): void {
    const curBws = this.bwsProvider.peekStatus();
    if (
      prevKeychain !== this.keychainAvailable ||
      prevBws.available !== curBws.available || prevBws.error !== curBws.error ||
      prevBws.itemCount !== curBws.itemCount
    ) {
      this.store.bumpRevision();
    }
  }

  private async resolveAgentMeta(
    agentId: string,
    paseo: ServerPaseo,
    preloadedAgent?: {
      readonly id: string;
      readonly title?: string | null;
      readonly workspaceId?: string | null;
      readonly provider?: string | null;
      readonly cwd?: string | null;
      readonly labels?: Readonly<Record<string, string>> | null;
      readonly metadata?: Readonly<Record<string, unknown>> | null;
    },
  ): Promise<SecretMetaContext> {
    const [host, refreshed] = await Promise.all([
      this.resolveHostIdentity(paseo),
      preloadedAgent
        ? Promise.resolve(preloadedAgent)
        : paseo.agents
            .ref(agentId)
            .refresh()
            .then((r) => r?.agent ?? null)
            .catch(() => null),
    ]);

    const workspaceId = refreshed?.workspaceId ?? null;
    const workspace = workspaceId
      ? await paseo.workspaces
          .ref(workspaceId)
          .refresh()
          .catch(() => null)
      : null;

    const agentTitle = refreshed?.title?.trim() || workspace?.title?.trim() || "Agent";
    const workspaceTitle = workspace?.title?.trim() || workspace?.name?.trim() || null;
    const bot = refreshed ? residentBot(refreshed) : null;
    const project = classifyBusinessProject({
      projectName: workspace?.projectDisplayName ?? null,
      workspaceTitle,
      agentTitle,
      cwd: refreshed?.cwd ?? workspace?.workspaceDirectory ?? null,
      bot,
      rules: this.getConfig().projectRules,
      promptTitlePathMarkers: this.getConfig().promptTitlePathMarkers,
    });

    return {
      serverId: host.serverId,
      hostLabel: host.hostLabel,
      agentId,
      workspaceId,
      agentTitle,
      workspaceTitle,
      provider: refreshed?.provider ?? "unknown",
      projectKey: project.key,
      projectLabel: project.label,
      projectOrder: project.order,
      isBot: Boolean(bot),
    };
  }

  private async notifySecretRequest(request: PendingSecretRequest): Promise<void> {
    if (!this.notifications || this.disposed) return;
    const fingerprint = buildSecretRequestFingerprint(
      request.serverId,
      request.agentId,
      request.requestId,
    );
    const body =
      request.kind === "sudo"
        ? `需要 sudo 授权 · ${request.hostLabel}`
        : request.kind === "terminal-input"
          ? `需要输入终端口令 · ${request.hostLabel}`
          : `需要输入一次性密钥 · ${request.hostLabel}`;
    const target = {
      serverId: request.serverId,
      agentId: request.agentId,
      fingerprint,
      notice: "1",
      view: "pending",
      focusAt: String(this.now()),
    };
    try {
      await this.notifications.send({
        key: `secret:${request.requestId}`,
        title: request.agentTitle || request.hostLabel,
        body,
        open: {
          type: "screen",
          screenId: ASK_INBOX_SCREEN_ID,
          params: target,
        },
        data: target,
      });
    } catch {
      // Ephemeral notification failures must never block or fail secret authorization.
    }
  }

  shouldIncludePromptGuidance(request: AskToolLaunch): boolean {
    if (!this.getConfig().secretRuntime.enabled) return false;
    if (request.purpose !== "interactive") return false;
    if (!this.isEligibleInteractiveAgent(request)) return false;
    const disabled = new Set(request.capabilities?.disabledTools ?? []);
    return !disabled.has(REQUEST_SECRET_TOOL_NAME) && !disabled.has(RUN_WITH_SECRET_TOOL_NAME);
  }

  getPromptGuidance(request: AskToolLaunch): string | undefined {
    return this.shouldIncludePromptGuidance(request) ? SECRET_RUNTIME_GUIDANCE : undefined;
  }

  async attachToAgentOpen(
    request: AskToolLaunch,
    paseo: ServerPaseo,
  ): Promise<AskToolLaunch> {
    this.adoptPaseo(paseo);
    if (!this.getConfig().secretRuntime.enabled) return request;
    if (request.purpose !== "interactive") return request;
    if (!this.isEligibleInteractiveAgent(request)) return request;

    const disabledTools = new Set(request.capabilities?.disabledTools ?? []);
    const existingNames = new Set(request.tools.map((t) => t.name));
    const addedTools: AgentToolDefinition[] = [];
    if (!disabledTools.has(REQUEST_SECRET_TOOL_NAME) && !existingNames.has(REQUEST_SECRET_TOOL_NAME)) {
      addedTools.push(this.requestSecretTool);
    }
    if (!disabledTools.has(RUN_WITH_SECRET_TOOL_NAME) && !existingNames.has(RUN_WITH_SECRET_TOOL_NAME)) {
      addedTools.push(this.runWithSecretTool);
    }

    let nextEnv = request.env;
    if (process.platform !== "win32") {
      try {
        const [socketPath, shim] = await Promise.all([
          this.broker.ensureStarted(),
          this.ensureShimFilesFn(this.paseoHome),
        ]);
        const session = this.store.registerSession({
          agentId: request.agentId,
          workspaceId: request.workspaceId ?? null,
          provider: request.provider,
          cwd: request.cwd,
        });
        nextEnv = {
          ...(request.env ?? {}),
          PATH: prependPathEntry(request.env?.PATH, shim.binDir),
          SUDO_ASKPASS: shim.askpassPath,
          PASEO_SECRET_BROKER_SOCK: socketPath,
          PASEO_SECRET_SESSION_TOKEN: session.token,
        };
      } catch (err) {
        console.warn("[paseo-ask-inbox] secret-runtime sudo shim setup skipped", err);
      }
    }

    return {
      ...request,
      ...(addedTools.length > 0 ? { tools: [...request.tools, ...addedTools] } : {}),
      ...(nextEnv ? { env: nextEnv } : {}),
    };
  }

  async handleAskpass(
    req: AskpassBrokerRequest,
    signal: AbortSignal,
  ): Promise<AskpassBrokerResponse> {
    if (this.disposed) {
      return { ok: false, reason: "disposed", message: "Secret runtime stopped." };
    }
    if (!this.getConfig().secretRuntime.enabled) {
      return { ok: false, reason: "disabled", message: "Secret runtime is disabled." };
    }
    const session = this.store.lookupSession(req.sessionToken);
    if (!session) {
      return { ok: false, reason: "unauthorized", message: "Invalid session token." };
    }
    const paseo = this.lastPaseo;
    if (!paseo) {
      return { ok: false, reason: "unavailable", message: "Paseo runtime unavailable." };
    }

    const live = (await paseo.agents.ref(session.agentId).refresh().catch(() => null))?.agent;
    if (!live || !this.isEligibleInteractiveAgent(live) || live.status !== "running") {
      return {
        ok: false,
        reason: "ineligible_session",
        message: "Sudo authorization requires an active running interactive agent.",
      };
    }
    if (this.isWorkspaceArchiving?.(live.workspaceId)) {
      return {
        ok: false,
        reason: "archiving",
        message: "Workspace is being archived.",
      };
    }

    const liveTurnId = live.activeTurn?.turnId?.trim() || null;
    const commandDisplay = formatSudoCommandDisplay(req.commandArgs, req.parentArgs);
    const { attempt, keychainFailed } = this.store.recordNonceAttempt(session.agentId, req.nonce);

    if (attempt >= 2) {
      // Any retry on the same nonce proves the previous attempt's password was rejected;
      // unconditionally wipe any active turn lease (whether Keychain-backed or manual).
      this.store.revokeSudoLease(session.agentId);
    } else if (!keychainFailed && liveTurnId) {
      const leased = this.store.useSudoLease(session.agentId, liveTurnId, commandDisplay);
      if (leased) {
        this.store.markNonceAttemptMode(
          session.agentId,
          req.nonce,
          leased.source === "keychain" ? "lease-keychain" : "lease-manual",
        );
        try {
          return {
            ok: true,
            passwordB64: leased.secret.toString("base64"),
            clearSudoTimestamp: true,
          };
        } finally {
          leased.secret.fill(0);
        }
      }
    }

    if (signal.aborted) {
      return { ok: false, reason: "cancelled", message: "Caller disconnected." };
    }

    const cfg = this.getConfig().secretRuntime;
    await this.probeKeychain(cfg.keychainService);

    const meta = await this.resolveAgentMeta(session.agentId, paseo, live);
    const ttlMs = cfg.pendingTimeoutMinutes * 60_000;

    return new Promise<AskpassBrokerResponse>((resolve) => {
      let settled = false;
      const finish = (response: AskpassBrokerResponse) => {
        if (settled) return;
        settled = true;
        resolve(response);
      };

      const request = this.store.createSudoRequest(meta, {
        commandDisplay,
        cwd: req.cwd || session.cwd,
        attempt,
        keychainAvailable: this.keychainAvailable && !keychainFailed,
        keychainFailed,
        canSaveToKeychain: this.keychain.supported,
        nonce: req.nonce,
        originTurnId: liveTurnId,
        ttlMs,
        resolveWaiter: (result: SudoWaiterResult) => {
          if (result.ok) {
            try {
              finish({
                ok: true,
                passwordB64: result.secret.toString("base64"),
                clearSudoTimestamp: result.clearSudoTimestamp,
              });
            } finally {
              result.secret.fill(0);
            }
          } else {
            finish({ ok: false, reason: result.reason, message: result.message });
          }
        },
      });

      const onAbort = () => {
        this.store.cancelPendingByDisconnect(request.requestId);
        finish({ ok: false, reason: "cancelled", message: "Command exited before approval." });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });

      void this.notifySecretRequest(request);
    });
  }

  async getSnapshot(
    paseo: ServerPaseo,
    options?: { readonly refreshCapabilities?: boolean },
  ): Promise<HostSecretRuntimeSnapshot> {
    this.adoptPaseo(paseo);
    const [host, caps] = await Promise.all([
      this.resolveHostIdentity(paseo),
      this.probeCapabilities(options?.refreshCapabilities === true),
    ]);
    return this.store.buildSnapshot({
      serverId: host.serverId,
      hostLabel: host.hostLabel,
      keychainSupported: caps.keychainSupported,
      keychainAvailable: caps.keychainAvailable,
      bwsAvailable: caps.bwsAvailable,
      bwsItemCount: caps.bwsItemCount,
    });
  }

  async handleAct(
    input: SecretActionInput,
    paseo: ServerPaseo,
  ): Promise<SecretActionOutput> {
    this.adoptPaseo(paseo);
    if (input.action === "retry-notification") {
      if (!this.getConfig().secretRuntime.enabled || !this.store.claimInFlight(input.requestId)) {
        return { status: "stale" };
      }
      try {
        const notice = this.store.pendingNotification(input.agentId, input.requestId);
        if (!notice) return { status: "stale" };
        const delivery = await sendNonSecretAgentMessage(paseo, input.agentId, notice.text);
        if (delivery.sent) this.store.settleNotification(notice.receipt, "approved");
        return { status: delivery.sent ? "approved" : "delivery_failed", receipt: notice.receipt, warning: delivery.warning };
      } finally {
        this.store.releaseInFlight(input.requestId);
      }
    }
    const entry = this.store.getPending(input.requestId);
    if (!entry || entry.request.agentId !== input.agentId) {
      return { status: "stale" };
    }
    if (!this.store.claimInFlight(input.requestId)) {
      return { status: "stale" };
    }

    const cfg = this.getConfig().secretRuntime;
    try {
      const current = this.store.getPending(input.requestId);
      if (!current || current.request.agentId !== input.agentId) {
        return { status: "stale" };
      }
      if (!cfg.enabled && input.action !== "decline") {
        this.store.clearAllActive("cancelled");
        return { status: "stale" };
      }

      if (input.action === "decline") {
        const removed = this.store.removePending(input.requestId);
        if (!removed) return { status: "stale" };
        if (removed.request.kind === "sudo") {
          removed.resolveSudoWaiter?.({
            ok: false,
            reason: "declined",
            message: "User declined sudo authorization.",
          });
        } else {
          const reasonSuffix = input.reason?.trim() ? ` (${input.reason.trim()})` : "";
          const notice =
            removed.request.kind === "terminal-input"
              ? `[Secret Request Declined] User declined terminal input for "${removed.request.label}" on terminal "${removed.request.terminalName}"${reasonSuffix}. Do not retry without asking the user.`
              : `[Secret Request Declined] User declined secret request "${removed.request.label}"${reasonSuffix}. Do not ask the user to paste credentials in chat.`;
          await sendNonSecretAgentMessage(paseo, input.agentId, notice);
        }
        const receipt = this.store.recordReceipt(removed.request, "declined");
        return { status: "declined", receipt };
      }

      if (input.action === "approve-sudo-keychain") {
        if (current.request.kind !== "sudo") {
          throw new Error("Action approve-sudo-keychain is only valid for sudo requests.");
        }
        if (current.request.keychainFailed) {
          throw new Error("Stored Keychain password failed for this command; enter manually.");
        }
        const live = (await paseo.agents.ref(input.agentId).refresh().catch(() => null))?.agent;
        if (!live || !this.isEligibleInteractiveAgent(live) || live.status !== "running") {
          const cancelled = this.store.removePending(input.requestId);
          cancelled?.resolveSudoWaiter?.({
            ok: false,
            reason: "cancelled",
            message: "Agent is no longer running.",
          });
          return { status: "stale" };
        }
        const liveTurnId = live.activeTurn?.turnId?.trim() || null;
        const originTurnId = current.originTurnId ?? null;
        if (originTurnId && liveTurnId !== originTurnId) {
          const cancelled = this.store.removePending(input.requestId);
          cancelled?.resolveSudoWaiter?.({
            ok: false,
            reason: "cancelled",
            message: "Agent turn changed before sudo approval completed.",
          });
          if (cancelled) this.store.recordReceipt(cancelled.request, "cancelled");
          return { status: "stale" };
        }

        const secretBuf = await this.keychain.readPassword(cfg.keychainService);
        if (!secretBuf || secretBuf.length === 0) {
          secretBuf?.fill(0);
          this.keychainAvailable = false;
          throw new Error("No admin password is stored in this host's Keychain.");
        }

        if (!this.getConfig().secretRuntime.enabled) {
          secretBuf.fill(0);
          this.store.clearAllActive("cancelled");
          return { status: "stale" };
        }

        const removed = this.store.removePending(input.requestId);
        if (!removed || removed.request.kind !== "sudo") {
          secretBuf.fill(0);
          return { status: "stale" };
        }
        if (removed.nonce) {
          this.store.markNonceAttemptMode(input.agentId, removed.nonce, "keychain");
        }
        if (originTurnId && liveTurnId && originTurnId === liveTurnId) {
          this.store.setSudoLease({
            agentId: input.agentId,
            workspaceId: removed.request.workspaceId,
            hostLabel: removed.request.hostLabel,
            turnId: liveTurnId,
            source: "keychain",
            secretBuf,
            commandDisplay: removed.request.commandDisplay,
            ttlMs: cfg.sudoLeaseMinutes * 60_000,
          });
        }
        removed.resolveSudoWaiter?.({
          ok: true,
          secret: secretBuf,
          clearSudoTimestamp: true,
        });
        const receipt = this.store.recordReceipt(removed.request, "approved");
        return { status: "approved", receipt };
      }

      if (input.action === "submit-sudo-manual") {
        if (current.request.kind !== "sudo") {
          throw new Error("Action submit-sudo-manual is only valid for sudo requests.");
        }
        const parsed = openSealedJson(
          current.request.ticket,
          current.sealingSecretKey,
          input.sealed,
          sealedSudoPasswordPayloadSchema,
          this.now(),
        );
        const secretBuf = Buffer.from(parsed.password, "utf8");

        const live = (await paseo.agents.ref(input.agentId).refresh().catch(() => null))?.agent;
        if (!live || !this.isEligibleInteractiveAgent(live) || live.status !== "running") {
          secretBuf.fill(0);
          const cancelled = this.store.removePending(input.requestId);
          cancelled?.resolveSudoWaiter?.({
            ok: false,
            reason: "cancelled",
            message: "Agent is no longer running.",
          });
          return { status: "stale" };
        }
        const liveTurnId = live.activeTurn?.turnId?.trim() || null;
        const originTurnId = current.originTurnId ?? null;
        if (originTurnId && liveTurnId !== originTurnId) {
          secretBuf.fill(0);
          const cancelled = this.store.removePending(input.requestId);
          cancelled?.resolveSudoWaiter?.({
            ok: false,
            reason: "cancelled",
            message: "Agent turn changed before sudo approval completed.",
          });
          if (cancelled) this.store.recordReceipt(cancelled.request, "cancelled");
          return { status: "stale" };
        }

        let keychainSaved = false;
        let warning: string | undefined;
        if (input.saveToKeychain && this.keychain.supported) {
          try {
            await this.keychain.writePassword(cfg.keychainService, secretBuf);
            this.keychainAvailable = true;
            keychainSaved = true;
          } catch (err) {
            warning =
              err instanceof Error
                ? err.message
                : "Could not save password to host Keychain; used for this command only.";
          }
        }

        if (!this.getConfig().secretRuntime.enabled) {
          secretBuf.fill(0);
          this.store.clearAllActive("cancelled");
          return { status: "stale" };
        }

        const removed = this.store.removePending(input.requestId);
        if (!removed || removed.request.kind !== "sudo") {
          secretBuf.fill(0);
          return { status: "stale" };
        }
        const attemptSource = keychainSaved ? "keychain" : "manual";
        if (removed.nonce) {
          this.store.markNonceAttemptMode(input.agentId, removed.nonce, attemptSource);
        }
        // Never write an unverified hand-typed password into a cross-command turn lease:
        // sudo does not emit a success callback, so a typo on the final attempt (or a killed command)
        // would otherwise persist and silently replay on subsequent commands.
        this.store.revokeSudoLease(input.agentId);
        removed.resolveSudoWaiter?.({
          ok: true,
          secret: secretBuf,
          clearSudoTimestamp: true,
        });
        const receipt = this.store.recordReceipt(removed.request, "approved");
        return {
          status: "approved",
          ...(keychainSaved ? { keychainSaved: true } : {}),
          ...(warning ? { warning } : {}),
          receipt,
        };
      }

      if (input.action === "submit-secret") {
        if (current.request.kind !== "secret") {
          throw new Error("Action submit-secret is only valid for secret requests.");
        }
        const allowedFields = new Set(current.request.fields.map((f) => f.name));
        const bwsByField = new Map<string, { secretId: string; secretKey: string }>();
        for (const binding of input.bwsBindings) {
          if (!current.request.allowBws) {
            throw new Error("Bitwarden Secrets authorization is not enabled for this request.");
          }
          if (!allowedFields.has(binding.fieldName)) {
            throw new Error(`Unexpected Bitwarden field binding "${binding.fieldName}".`);
          }
          if (bwsByField.has(binding.fieldName)) {
            throw new Error(`Duplicate Bitwarden binding for field "${binding.fieldName}".`);
          }
          bwsByField.set(binding.fieldName, {
            secretId: binding.secretId,
            secretKey: binding.secretKey,
          });
        }

        let manualValues: Record<string, string> = {};
        if (input.sealedManualFields) {
          manualValues = openSealedJson(
            current.request.ticket,
            current.sealingSecretKey,
            input.sealedManualFields,
            sealedSecretFieldsPayloadSchema,
            this.now(),
          ).values;
        }

        const fields = new Map<string, EphemeralGrantField>();
        try {
          for (const spec of current.request.fields) {
            const bws = bwsByField.get(spec.name);
            const manual = manualValues[spec.name];
            if (bws && manual !== undefined) {
              throw new Error(`Field "${spec.name}" cannot specify both manual input and Bitwarden.`);
            }
            if (bws) {
              fields.set(spec.name, {
                kind: "bws",
                secretId: bws.secretId,
                secretKey: bws.secretKey,
              });
            } else if (typeof manual === "string" && manual.length > 0) {
              fields.set(spec.name, {
                kind: "buffer",
                value: Buffer.from(manual, "utf8"),
              });
            } else {
              throw new Error(`Missing required secret field "${spec.name}".`);
            }
          }
        } catch (err) {
          zeroGrantFields(fields);
          throw err;
        }

        const removed = this.store.removePending(input.requestId);
        if (!removed || removed.request.kind !== "secret") {
          zeroGrantFields(fields);
          return { status: "stale" };
        }

        const grant = this.store.createGrant({
          agentId: input.agentId,
          label: removed.request.label,
          fields,
          ttlMs: cfg.pendingTimeoutMinutes * 60_000,
        });
        const fieldList = removed.request.fields.map((f) => f.name).join(", ");
        const followUp =
          `[Secret Approved] One-shot secret grant ready for "${removed.request.label}". ` +
          `grantId: ${grant.grantId} (fields: ${fieldList}, expires in ${cfg.pendingTimeoutMinutes}m, single-use). ` +
          `Call \`${RUN_WITH_SECRET_TOOL_NAME}\` with this grantId and structured argv.`;
        const delivery = await sendNonSecretAgentMessage(paseo, input.agentId, followUp);
        const status = delivery.sent ? "approved" : "delivery_failed";
        this.onAlertEvent?.({
          ok: delivery.sent,
          detailCode: "delivery_failed",
          attemptId: `secret-${input.requestId}`,
        });
        const receipt = this.store.recordReceipt(removed.request, status,
          delivery.sent ? undefined : { text: followUp, grantId: grant.grantId });
        return {
          status,
          grantId: grant.grantId,
          ...(delivery.warning ? { warning: delivery.warning } : {}),
          receipt,
        };
      }

      if (input.action === "submit-terminal-input") {
        if (current.request.kind !== "terminal-input") {
          throw new Error("Action submit-terminal-input is only valid for terminal-input requests.");
        }
        const terminalReq = current.request;
        const parsed = openSealedJson(
          terminalReq.ticket,
          current.sealingSecretKey,
          input.sealed,
          sealedTerminalInputPayloadSchema,
          this.now(),
        );

        const live = (await paseo.agents.ref(input.agentId).refresh().catch(() => null))?.agent;
        if (!live || !this.isEligibleInteractiveAgent(live) || !live.workspaceId) {
          throw new Error("Agent workspace is no longer active.");
        }
        const listed = await paseo.terminals.list({ workspaceId: live.workspaceId });
        const target = listed.entries.find((t) => t.id === terminalReq.terminalId);
        if (!target) {
          throw new Error("Target terminal is no longer active in this workspace.");
        }

        // Atomically commit pending removal after the final async check so a concurrent
        // close/expiry cannot race with writing to the terminal (Finding #4).
        const stillPending = this.store.getPending(input.requestId);
        if (
          !stillPending ||
          stillPending.request.kind !== "terminal-input" ||
          this.now() >= stillPending.request.expiresAtMs ||
          !this.getConfig().secretRuntime.enabled
        ) {
          return { status: "stale" };
        }
        const removed = this.store.removePending(input.requestId);
        if (!removed || removed.request.kind !== "terminal-input") {
          return { status: "stale" };
        }

        const payload = terminalReq.appendEnter ? `${parsed.value}\r` : parsed.value;
        await paseo.terminals.ref(target.id).write(payload);

        const followUp =
          `[Terminal Input Sent] Masked input for "${removed.request.label}" was written to terminal ` +
          `"${removed.request.terminalName}" (${removed.request.terminalId}). ` +
          `Inspect the terminal output to verify whether the foreground command accepted it.`;
        const delivery = await sendNonSecretAgentMessage(paseo, input.agentId, followUp);
        const status = delivery.sent ? "approved" : "delivery_failed";
        this.onAlertEvent?.({
          ok: delivery.sent,
          detailCode: "delivery_failed",
          attemptId: `term-${input.requestId}`,
        });
        const receipt = this.store.recordReceipt(removed.request, status,
          delivery.sent ? undefined : { text: followUp });
        return {
          status,
          ...(delivery.warning ? { warning: delivery.warning } : {}),
          receipt,
        };
      }

      return { status: "stale" };
    } finally {
      this.store.releaseInFlight(input.requestId);
    }
  }

  async handleRevokeLease(agentId: string): Promise<{ readonly revoked: boolean }> {
    return { revoked: this.store.revokeSudoLease(agentId) };
  }

  async handleProactiveTicket(
    agentId: string,
    paseo: ServerPaseo,
  ): Promise<{ readonly ticket: SealingTicket; readonly bwsAvailable: boolean }> {
    this.adoptPaseo(paseo);
    if (!this.getConfig().secretRuntime.enabled) {
      throw new Error("Secret runtime is disabled in plugin settings.");
    }
    const live = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
    if (!live || !this.isEligibleInteractiveAgent(live)) {
      throw new Error("Proactive secret grants are only allowed in active interactive sessions.");
    }
    if (this.isWorkspaceArchiving?.(live.workspaceId)) {
      throw new Error("Cannot issue secret ticket while workspace is being archived.");
    }
    const [host, caps] = await Promise.all([
      this.resolveHostIdentity(paseo),
      this.probeCapabilities(false),
    ]);
    const ticket = this.store.issueStandaloneTicket(
      "proactive-secret",
      `proactive:${host.serverId}:${agentId}`,
      agentId,
    );
    return { ticket, bwsAvailable: caps.bwsAvailable };
  }

  async handleProactiveSubmit(
    input: ProactiveSecretSubmitInput,
    paseo: ServerPaseo,
  ): Promise<{ readonly ok: boolean; readonly status: "approved" | "delivery_failed"; readonly grantId?: string; readonly warning?: string }> {
    this.adoptPaseo(paseo);
    if (!this.getConfig().secretRuntime.enabled) {
      throw new Error("Secret runtime is disabled in plugin settings.");
    }
    const storedTicket = this.store.consumeStandaloneTicket(
      input.ticketId,
      "proactive-secret",
      input.agentId,
    );
    if (!storedTicket) {
      throw new Error("Secret submission ticket expired or already used; reopen /secret to retry.");
    }
    const fields = new Map<string, EphemeralGrantField>();
    try {
      if (input.bwsBinding) {
        fields.set(input.fieldName, {
          kind: "bws",
          secretId: input.bwsBinding.secretId,
          secretKey: input.bwsBinding.secretKey,
        });
      } else if (input.sealedManual) {
        const parsed = openSealedJson(
          storedTicket.ticket,
          storedTicket.secretKey,
          input.sealedManual,
          sealedTerminalInputPayloadSchema,
          this.now(),
        );
        fields.set(input.fieldName, {
          kind: "buffer",
          value: Buffer.from(parsed.value, "utf8"),
        });
      }
    } catch (err) {
      zeroGrantFields(fields);
      throw err;
    } finally {
      storedTicket.secretKey.fill(0);
    }

    const cfg = this.getConfig().secretRuntime;
    const grant = this.store.createGrant({
      agentId: input.agentId,
      label: input.label,
      fields,
      ttlMs: cfg.pendingTimeoutMinutes * 60_000,
    });
    const host = await this.resolveHostIdentity(paseo);
    const followUp =
      `[Secret Provided] User supplied a one-shot secret "${input.label}" out-of-band. ` +
      `grantId: ${grant.grantId} (field: ${input.fieldName}, expires in ${cfg.pendingTimeoutMinutes}m, single-use). ` +
      `Call \`${RUN_WITH_SECRET_TOOL_NAME}\` with this grantId and structured argv.`;
    const delivery = await sendNonSecretAgentMessage(paseo, input.agentId, followUp);
    this.store.recordReceipt(
      {
        requestId: grant.grantId,
        agentId: input.agentId,
        kind: "secret",
        hostLabel: host.hostLabel,
        label: input.label,
        fields: [{ name: input.fieldName, label: input.label, sensitive: true }],
      },
      delivery.sent ? "approved" : "delivery_failed",
      delivery.sent ? undefined : { text: followUp, grantId: grant.grantId },
    );
    return {
      ok: delivery.sent,
      status: delivery.sent ? "approved" : "delivery_failed",
      grantId: grant.grantId,
      ...(delivery.warning ? { warning: delivery.warning } : {}),
    };
  }

  async handleKeychainStatus(
    refresh: boolean | undefined,
    paseo: ServerPaseo,
  ): Promise<{
    readonly supported: boolean;
    readonly available: boolean;
    readonly bwsAvailable: boolean;
    readonly bwsItemCount: number | null;
    readonly hostLabel: string;
    readonly error?: string;
  }> {
    this.adoptPaseo(paseo);
    const [host, caps] = await Promise.all([
      this.resolveHostIdentity(paseo),
      this.probeCapabilities(refresh === true),
    ]);
    return {
      supported: caps.keychainSupported,
      available: caps.keychainAvailable,
      bwsAvailable: caps.bwsAvailable,
      bwsItemCount: caps.bwsItemCount,
      hostLabel: host.hostLabel,
      ...(caps.error ? { error: caps.error } : {}),
    };
  }

  async handleKeychainTicket(paseo: ServerPaseo): Promise<{ readonly ticket: SealingTicket }> {
    this.adoptPaseo(paseo);
    if (!this.keychain.supported) {
      throw new Error("Host Keychain storage is only supported on macOS.");
    }
    const host = await this.resolveHostIdentity(paseo);
    return {
      ticket: this.store.issueStandaloneTicket("keychain-set", `keychain-set:${host.serverId}`),
    };
  }

  async handleKeychainSet(
    input: { readonly ticketId: string; readonly sealed: SealedEnvelope },
    paseo: ServerPaseo,
  ): Promise<{ readonly ok: boolean; readonly available: boolean; readonly error?: string }> {
    this.adoptPaseo(paseo);
    const stored = this.store.consumeStandaloneTicket(input.ticketId, "keychain-set");
    if (!stored) {
      return { ok: false, available: this.keychainAvailable, error: "Ticket expired; try again." };
    }
    let secretBuf: Buffer | null = null;
    try {
      const parsed = openSealedJson(
        stored.ticket,
        stored.secretKey,
        input.sealed,
        sealedSudoPasswordPayloadSchema,
        this.now(),
      );
      secretBuf = Buffer.from(parsed.password, "utf8");
      await this.keychain.writePassword(this.getConfig().secretRuntime.keychainService, secretBuf);
      this.keychainAvailable = true;
      this.capabilitiesProbed = true;
      this.store.revokeSudoLeasesBySource("keychain");
      this.store.bumpRevision();
      return { ok: true, available: true };
    } catch (err) {
      return {
        ok: false,
        available: this.keychainAvailable,
        error: err instanceof Error ? err.message : "Failed to save password to Keychain.",
      };
    } finally {
      stored.secretKey.fill(0);
      secretBuf?.fill(0);
    }
  }

  async handleKeychainClear(
    paseo: ServerPaseo,
  ): Promise<{ readonly ok: boolean; readonly cleared: boolean; readonly error?: string }> {
    this.adoptPaseo(paseo);
    try {
      const cleared = await this.keychain.deletePassword(
        this.getConfig().secretRuntime.keychainService,
      );
      this.keychainAvailable = false;
      this.capabilitiesProbed = true;
      this.store.revokeSudoLeasesBySource("keychain");
      this.store.bumpRevision();
      return { ok: true, cleared };
    } catch (err) {
      return {
        ok: false,
        cleared: false,
        error: err instanceof Error ? err.message : "Failed to clear Keychain entry.",
      };
    }
  }

  async handleListBws(
    refresh: boolean | undefined,
    paseo: ServerPaseo,
  ): Promise<{
    readonly available: boolean;
    readonly items: BwsSecretMetadata[];
    readonly error?: string;
  }> {
    this.adoptPaseo(paseo);
    const res = await this.bwsProvider.listSecrets({ forceRefresh: refresh === true });
    return {
      available: res.available,
      items: res.items,
      ...(res.error ? { error: res.error } : {}),
    };
  }

  onTurnBefore(agentId: string, nextTurnId: string | null | undefined): void {
    this.store.onTurnBefore(agentId, nextTurnId);
  }

  onTurnAfter(agentId: string): void {
    this.store.onTurnAfter(agentId);
  }

  onAgentClosed(agentId: string): void {
    this.store.clearAgent(agentId, "cancelled");
  }

  onAgentArchived(agentId: string): void {
    this.store.clearAgent(agentId, "cancelled");
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.store.dispose();
    await this.broker.dispose();
  }
}
