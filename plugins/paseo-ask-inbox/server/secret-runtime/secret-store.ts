import { randomBytes, randomUUID } from "node:crypto";
import {
  MAX_SECRET_COMMAND_DISPLAY_CHARS,
  MAX_SECRET_FIELD_LABEL_CHARS,
  MAX_SECRET_RECEIPT_LABEL_CHARS,
  truncateSecretDisplay,
  type ActiveSudoLeaseSummary,
  type HostSecretRuntimeSnapshot,
  type PendingSecretRequest,
  type SecretFieldSpec,
  type SettledSecretReceipt,
} from "../../shared/secret-request";
import { generateSealingKeyPair, type SealingTicket } from "../../shared/secret-seal";

const MAX_RECEIPTS_PER_AGENT = 20;
const MAX_NONCE_ENTRIES = 200;
const TICKET_TTL_MS = 5 * 60_000;
const MAX_SUDO_LEASE_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 15_000;
const NONCE_TTL_MS = 15 * 60_000;

export interface RegisteredAgentSession {
  readonly token: string;
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly provider: string;
  readonly cwd: string;
  readonly createdAtMs: number;
}

export type SudoWaiterResult =
  | { readonly ok: true; readonly secret: Buffer; readonly clearSudoTimestamp: boolean }
  | { readonly ok: false; readonly reason: "declined" | "expired" | "cancelled" | "error"; readonly message: string };

export interface StoredPendingRequest {
  readonly request: PendingSecretRequest;
  readonly sealingSecretKey: Uint8Array;
  readonly nonce?: string;
  readonly originTurnId?: string | null;
  readonly resolveSudoWaiter?: (result: SudoWaiterResult) => void;
  readonly timeoutHandle: ReturnType<typeof setTimeout>;
}

export type EphemeralGrantField =
  | { readonly kind: "buffer"; readonly value: Buffer }
  | { readonly kind: "bws"; readonly secretId: string; readonly secretKey: string };

export interface StoredEphemeralGrant {
  readonly grantId: string;
  readonly agentId: string;
  readonly label: string;
  readonly fields: Map<string, EphemeralGrantField>;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export type SudoLeaseSource = "keychain" | "manual";

export interface StoredSudoLease {
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly hostLabel: string;
  readonly turnId: string;
  readonly source: SudoLeaseSource;
  readonly secretBuf: Buffer;
  approvedCount: number;
  lastCommandDisplay: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface StoredSealingTicket {
  readonly ticket: SealingTicket;
  readonly secretKey: Uint8Array;
  readonly kind: "keychain-set" | "proactive-secret";
  readonly agentId?: string;
}

export type NonceAttemptMode = "keychain" | "lease-keychain" | "lease-manual" | "manual";

interface NonceAttemptRecord {
  attempts: number;
  lastMode: NonceAttemptMode | null;
  keychainFailed: boolean;
  updatedAtMs: number;
}

export interface SecretMetaContext {
  readonly serverId: string;
  readonly hostLabel: string;
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly agentTitle: string;
  readonly workspaceTitle: string | null;
  readonly provider: string;
  readonly projectKey: string;
  readonly projectLabel: string;
  readonly projectOrder: number;
  readonly isBot: boolean;
}

export function zeroGrantFields(fields: ReadonlyMap<string, EphemeralGrantField>): void {
  for (const field of fields.values()) {
    if (field.kind === "buffer") {
      field.value.fill(0);
    }
  }
}

export class SecretRuntimeStore {
  private readonly now: () => number;
  private readonly sessions = new Map<string, RegisteredAgentSession>();
  private readonly tokensByAgent = new Map<string, Set<string>>();
  private readonly pending = new Map<string, StoredPendingRequest>();
  private readonly inFlight = new Set<string>();
  private readonly grants = new Map<string, StoredEphemeralGrant>();
  private readonly sudoLeases = new Map<string, StoredSudoLease>();
  private readonly tickets = new Map<string, StoredSealingTicket>();
  private readonly receiptsByAgent = new Map<string, SettledSecretReceipt[]>();
  private readonly nonceAttempts = new Map<string, NonceAttemptRecord>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(options?: { readonly now?: () => number }) {
    this.now = options?.now ?? Date.now;
    this.sweepTimer = setInterval(() => this.sweepExpired(), SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  getRevision(): number {
    return this.revision;
  }

  bumpRevision(): void {
    this.emitChange();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    if (this.disposed) return;
    this.revision += 1;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {}
    }
  }

  registerSession(input: {
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly provider: string;
    readonly cwd: string;
  }): RegisteredAgentSession {
    const token = randomBytes(32).toString("hex");
    const session: RegisteredAgentSession = {
      token,
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      provider: input.provider,
      cwd: input.cwd,
      createdAtMs: this.now(),
    };
    this.sessions.set(token, session);
    let set = this.tokensByAgent.get(input.agentId);
    if (!set) {
      set = new Set<string>();
      this.tokensByAgent.set(input.agentId, set);
    }
    set.add(token);
    return session;
  }

  lookupSession(token: string): RegisteredAgentSession | null {
    if (!token || typeof token !== "string") return null;
    return this.sessions.get(token) ?? null;
  }

  revokeAgentSessions(agentId: string): void {
    const set = this.tokensByAgent.get(agentId);
    if (!set) return;
    for (const token of set) {
      this.sessions.delete(token);
    }
    this.tokensByAgent.delete(agentId);
  }

  recordNonceAttempt(agentId: string, nonce: string): {
    readonly attempt: number;
    readonly keychainFailed: boolean;
  } {
    const key = `${agentId}:${nonce}`;
    const nowMs = this.now();
    const existing = this.nonceAttempts.get(key);
    if (existing) {
      // Only a failure from Keychain (directly or via a Keychain-backed lease) invalidates Keychain for this nonce.
      if (existing.lastMode === "keychain" || existing.lastMode === "lease-keychain") {
        existing.keychainFailed = true;
      }
      existing.attempts += 1;
      existing.updatedAtMs = nowMs;
      return { attempt: existing.attempts, keychainFailed: existing.keychainFailed };
    }
    if (this.nonceAttempts.size >= MAX_NONCE_ENTRIES) {
      const oldestKey = this.nonceAttempts.keys().next().value;
      if (oldestKey) this.nonceAttempts.delete(oldestKey);
    }
    this.nonceAttempts.set(key, {
      attempts: 1,
      lastMode: null,
      keychainFailed: false,
      updatedAtMs: nowMs,
    });
    return { attempt: 1, keychainFailed: false };
  }

  markNonceAttemptMode(
    agentId: string,
    nonce: string,
    mode: NonceAttemptMode,
  ): void {
    const entry = this.nonceAttempts.get(`${agentId}:${nonce}`);
    if (entry) {
      entry.lastMode = mode;
      entry.updatedAtMs = this.now();
    }
  }

  issueStandaloneTicket(
    kind: "keychain-set" | "proactive-secret",
    scope: string,
    agentId?: string,
  ): SealingTicket {
    const nowMs = this.now();
    const id = randomUUID();
    const pair = generateSealingKeyPair();
    const ticket: SealingTicket = {
      id,
      publicKey: pair.publicKey,
      scope,
      expiresAtMs: nowMs + TICKET_TTL_MS,
    };
    this.tickets.set(id, {
      ticket,
      secretKey: pair.secretKey,
      kind,
      ...(agentId ? { agentId } : {}),
    });
    return ticket;
  }

  consumeStandaloneTicket(
    ticketId: string,
    expectedKind: "keychain-set" | "proactive-secret",
    expectedAgentId?: string,
  ): StoredSealingTicket | null {
    const entry = this.tickets.get(ticketId);
    if (!entry) return null;
    this.tickets.delete(ticketId);
    if (
      entry.kind !== expectedKind ||
      (expectedAgentId !== undefined && entry.agentId !== expectedAgentId) ||
      this.now() > entry.ticket.expiresAtMs
    ) {
      entry.secretKey.fill(0);
      return null;
    }
    return entry;
  }

  private addPendingEntry(
    request: PendingSecretRequest,
    sealingSecretKey: Uint8Array,
    ttlMs: number,
    extras?: {
      readonly nonce?: string;
      readonly originTurnId?: string | null;
      readonly resolveSudoWaiter?: (result: SudoWaiterResult) => void;
    },
  ): StoredPendingRequest {
    const timeoutHandle = setTimeout(() => {
      this.expirePendingRequest(request.requestId);
    }, ttlMs);
    timeoutHandle.unref?.();
    const stored: StoredPendingRequest = {
      request,
      sealingSecretKey,
      ...(extras?.nonce ? { nonce: extras.nonce } : {}),
      ...(extras && "originTurnId" in extras ? { originTurnId: extras.originTurnId } : {}),
      ...(extras?.resolveSudoWaiter ? { resolveSudoWaiter: extras.resolveSudoWaiter } : {}),
      timeoutHandle,
    };
    this.pending.set(request.requestId, stored);
    this.emitChange();
    return stored;
  }

  private normalizeMeta(meta: SecretMetaContext): SecretMetaContext {
    return {
      ...meta,
      hostLabel: truncateSecretDisplay(meta.hostLabel || "Host", 120),
      agentTitle: truncateSecretDisplay(meta.agentTitle || "Agent", 240),
      workspaceTitle: meta.workspaceTitle ? truncateSecretDisplay(meta.workspaceTitle, 240) : null,
      provider: truncateSecretDisplay(meta.provider || "unknown", 120),
      projectKey: truncateSecretDisplay(meta.projectKey || "other", 80),
      projectLabel: truncateSecretDisplay(meta.projectLabel || "其他", 120),
    };
  }

  createSudoRequest(
    meta: SecretMetaContext,
    input: {
      readonly commandDisplay: string;
      readonly cwd: string;
      readonly attempt: number;
      readonly keychainAvailable: boolean;
      readonly keychainFailed: boolean;
      readonly canSaveToKeychain: boolean;
      readonly nonce: string;
      readonly originTurnId: string | null;
      readonly ttlMs: number;
      readonly resolveWaiter: (result: SudoWaiterResult) => void;
    },
  ): PendingSecretRequest {
    const safeMeta = this.normalizeMeta(meta);
    const nowMs = this.now();
    const requestId = `sec-${nowMs.toString(36)}-${randomBytes(4).toString("hex")}`;
    const pair = generateSealingKeyPair();
    const ticket: SealingTicket = {
      id: requestId,
      publicKey: pair.publicKey,
      scope: `sudo:${safeMeta.serverId}:${safeMeta.agentId}:${requestId}`,
      expiresAtMs: nowMs + input.ttlMs,
    };
    const request: PendingSecretRequest = {
      ...safeMeta,
      kind: "sudo",
      requestId,
      commandDisplay: truncateSecretDisplay(
        input.commandDisplay || "(privileged command)",
        MAX_SECRET_COMMAND_DISPLAY_CHARS,
      ),
      cwd: truncateSecretDisplay(input.cwd || "", 512),
      attempt: Math.max(1, Math.min(10, input.attempt)),
      keychainAvailable: input.keychainAvailable,
      keychainFailed: input.keychainFailed,
      canSaveToKeychain: input.canSaveToKeychain,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
      ticket,
    };
    this.addPendingEntry(request, pair.secretKey, input.ttlMs, {
      nonce: input.nonce,
      originTurnId: input.originTurnId,
      resolveSudoWaiter: input.resolveWaiter,
    });
    return request;
  }

  createSecretRequest(
    meta: SecretMetaContext,
    input: {
      readonly label: string;
      readonly reason: string;
      readonly fields: readonly SecretFieldSpec[];
      readonly allowBws: boolean;
      readonly url?: string;
      readonly ttlMs: number;
    },
  ): PendingSecretRequest {
    const safeMeta = this.normalizeMeta(meta);
    const nowMs = this.now();
    const requestId = `sec-${nowMs.toString(36)}-${randomBytes(4).toString("hex")}`;
    const pair = generateSealingKeyPair();
    const ticket: SealingTicket = {
      id: requestId,
      publicKey: pair.publicKey,
      scope: `secret:${safeMeta.serverId}:${safeMeta.agentId}:${requestId}`,
      expiresAtMs: nowMs + input.ttlMs,
    };
    const request: PendingSecretRequest = {
      ...safeMeta,
      kind: "secret",
      requestId,
      label: truncateSecretDisplay(input.label || "Secret", 120),
      reason: truncateSecretDisplay(input.reason || "Secret required", 320),
      fields: input.fields.map((f) => ({
        ...f,
        label: truncateSecretDisplay(f.label || f.name, MAX_SECRET_FIELD_LABEL_CHARS),
        ...(f.placeholder ? { placeholder: truncateSecretDisplay(f.placeholder, 120) } : {}),
      })),
      allowBws: input.allowBws,
      ...(input.url ? { url: input.url.slice(0, 1024) } : {}),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
      ticket,
    };
    this.addPendingEntry(request, pair.secretKey, input.ttlMs);
    return request;
  }

  createTerminalInputRequest(
    meta: SecretMetaContext,
    input: {
      readonly terminalId: string;
      readonly terminalName: string;
      readonly label: string;
      readonly reason: string;
      readonly appendEnter: boolean;
      readonly ttlMs: number;
    },
  ): PendingSecretRequest {
    const safeMeta = this.normalizeMeta(meta);
    const nowMs = this.now();
    const requestId = `sec-${nowMs.toString(36)}-${randomBytes(4).toString("hex")}`;
    const pair = generateSealingKeyPair();
    const ticket: SealingTicket = {
      id: requestId,
      publicKey: pair.publicKey,
      scope: `terminal-input:${safeMeta.serverId}:${safeMeta.agentId}:${requestId}`,
      expiresAtMs: nowMs + input.ttlMs,
    };
    const request: PendingSecretRequest = {
      ...safeMeta,
      kind: "terminal-input",
      requestId,
      terminalId: input.terminalId.slice(0, 128),
      terminalName: truncateSecretDisplay(input.terminalName || input.terminalId, 160),
      label: truncateSecretDisplay(input.label || "Terminal Input", 120),
      reason: truncateSecretDisplay(input.reason || "Terminal prompt", 320),
      appendEnter: input.appendEnter,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
      ticket,
    };
    this.addPendingEntry(request, pair.secretKey, input.ttlMs);
    return request;
  }

  getPending(requestId: string): StoredPendingRequest | null {
    return this.pending.get(requestId) ?? null;
  }

  claimInFlight(requestId: string): boolean {
    if (this.inFlight.has(requestId)) return false;
    this.inFlight.add(requestId);
    return true;
  }

  releaseInFlight(requestId: string): void {
    this.inFlight.delete(requestId);
  }

  removePending(requestId: string): StoredPendingRequest | null {
    const entry = this.pending.get(requestId);
    if (!entry) return null;
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutHandle);
    entry.sealingSecretKey.fill(0);
    this.emitChange();
    return entry;
  }

  cancelPendingByDisconnect(requestId: string): void {
    const entry = this.removePending(requestId);
    if (!entry) return;
    this.recordReceipt(entry.request, "cancelled");
  }

  private expirePendingRequest(requestId: string): void {
    const entry = this.removePending(requestId);
    if (!entry) return;
    entry.resolveSudoWaiter?.({
      ok: false,
      reason: "expired",
      message: "Secret authorization timed out.",
    });
    this.recordReceipt(entry.request, "expired");
  }

  // Retry data stays host-local and follows the bounded lifetime of its receipt.
  private readonly notifications = new WeakMap<SettledSecretReceipt, { text: string; grantId?: string }>();

  pendingNotification(agentId: string, requestId: string) {
    const receipt = this.receiptsByAgent.get(agentId)?.find(item => item.requestId === requestId);
    if (receipt?.status !== "delivery_failed") return null;
    const notice = this.notifications.get(receipt);
    if (!notice) return null;
    if (notice.grantId) {
      const grant = this.grants.get(notice.grantId);
      if (!grant || grant.agentId !== agentId || grant.expiresAtMs <= this.now()) {
        this.settleNotification(receipt, "expired");
        return null;
      }
    }
    return { receipt, text: notice.text };
  }

  settleNotification(receipt: SettledSecretReceipt, status: "approved" | "expired") {
    this.notifications.delete(receipt);
    receipt.status = status;
    receipt.settledAtIso = new Date(this.now()).toISOString();
    this.emitChange();
  }

  recordReceipt(
    request: Pick<PendingSecretRequest, "requestId" | "agentId" | "kind" | "hostLabel"> &
      (
        | { readonly kind: "sudo"; readonly commandDisplay: string }
        | { readonly kind: "secret"; readonly fields: readonly SecretFieldSpec[]; readonly label: string }
        | { readonly kind: "terminal-input"; readonly terminalName: string }
      ),
    status: SettledSecretReceipt["status"],
    notification?: { text: string; grantId?: string },
  ): SettledSecretReceipt {
    let label: string;
    if (request.kind === "sudo") {
      label = request.commandDisplay;
    } else if (request.kind === "terminal-input") {
      label = request.terminalName;
    } else {
      const first = request.fields[0]?.name ?? request.label;
      label = request.fields.length > 1 ? `${first} 等 ${request.fields.length} 项` : first;
    }
    const receipt: SettledSecretReceipt = {
      receiptId: `rcpt-${this.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      requestId: request.requestId,
      agentId: request.agentId,
      kind: request.kind,
      label: truncateSecretDisplay(label || "Secret", MAX_SECRET_RECEIPT_LABEL_CHARS),
      hostLabel: truncateSecretDisplay(request.hostLabel || "Host", 120),
      status,
      settledAtIso: new Date(this.now()).toISOString(),
    };
    const list = this.receiptsByAgent.get(request.agentId) ?? [];
    if (notification) this.notifications.set(receipt, notification);
    list.push(receipt);
    while (list.length > MAX_RECEIPTS_PER_AGENT) list.shift();
    this.receiptsByAgent.set(request.agentId, list);
    this.emitChange();
    return receipt;
  }

  createGrant(input: {
    readonly agentId: string;
    readonly label: string;
    readonly fields: Map<string, EphemeralGrantField>;
    readonly ttlMs: number;
  }): StoredEphemeralGrant {
    const nowMs = this.now();
    const grantId = `grt-${nowMs.toString(36)}-${randomBytes(6).toString("hex")}`;
    const grant: StoredEphemeralGrant = {
      grantId,
      agentId: input.agentId,
      label: input.label,
      fields: input.fields,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + input.ttlMs,
    };
    this.grants.set(grantId, grant);
    this.emitChange();
    return grant;
  }

  consumeGrant(agentId: string, grantId: string): StoredEphemeralGrant | null {
    const grant = this.grants.get(grantId);
    if (!grant) return null;
    if (grant.agentId !== agentId) return null;
    this.grants.delete(grantId);
    if (this.now() > grant.expiresAtMs) {
      zeroGrantFields(grant.fields);
      this.emitChange();
      return null;
    }
    this.emitChange();
    return grant;
  }

  setSudoLease(input: {
    readonly agentId: string;
    readonly workspaceId: string | null;
    readonly hostLabel: string;
    readonly turnId: string;
    readonly source: SudoLeaseSource;
    readonly secretBuf: Buffer;
    readonly commandDisplay: string;
    readonly ttlMs: number;
  }): void {
    const existing = this.sudoLeases.get(input.agentId);
    if (existing) {
      existing.secretBuf.fill(0);
    }
    const nowMs = this.now();
    const boundedTtlMs = Math.max(1_000, Math.min(input.ttlMs, MAX_SUDO_LEASE_MS));
    this.sudoLeases.set(input.agentId, {
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      hostLabel: truncateSecretDisplay(input.hostLabel || "Host", 120),
      turnId: input.turnId,
      source: input.source,
      secretBuf: Buffer.from(input.secretBuf),
      approvedCount: 1,
      lastCommandDisplay: truncateSecretDisplay(
        input.commandDisplay || "(privileged command)",
        MAX_SECRET_COMMAND_DISPLAY_CHARS,
      ),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + boundedTtlMs,
    });
    this.emitChange();
  }

  /**
   * Returns a cloned secret Buffer and its origin source only when the live verified turnId
   * matches the lease's turnId and the hard TTL has not expired.
   */
  useSudoLease(
    agentId: string,
    liveTurnId: string | null | undefined,
    commandDisplay: string,
  ): { readonly secret: Buffer; readonly source: SudoLeaseSource } | null {
    const lease = this.sudoLeases.get(agentId);
    if (!lease) return null;
    if (!liveTurnId || liveTurnId !== lease.turnId || this.now() >= lease.expiresAtMs) {
      this.revokeSudoLease(agentId);
      return null;
    }
    lease.approvedCount += 1;
    lease.lastCommandDisplay = truncateSecretDisplay(
      commandDisplay || "(privileged command)",
      MAX_SECRET_COMMAND_DISPLAY_CHARS,
    );
    this.emitChange();
    return { secret: Buffer.from(lease.secretBuf), source: lease.source };
  }

  revokeSudoLease(agentId: string): boolean {
    const existing = this.sudoLeases.get(agentId);
    if (!existing) return false;
    existing.secretBuf.fill(0);
    this.sudoLeases.delete(agentId);
    this.emitChange();
    return true;
  }

  revokeSudoLeasesBySource(source: SudoLeaseSource): void {
    let changed = false;
    for (const [agentId, lease] of this.sudoLeases) {
      if (lease.source !== source) continue;
      lease.secretBuf.fill(0);
      this.sudoLeases.delete(agentId);
      changed = true;
    }
    if (changed) this.emitChange();
  }

  private cancelPendingSudoForAgent(
    agentId: string,
    keepTurnId?: string | null,
  ): void {
    let changed = false;
    for (const [requestId, entry] of this.pending) {
      if (entry.request.agentId !== agentId || entry.request.kind !== "sudo") continue;
      if (keepTurnId && entry.originTurnId && entry.originTurnId === keepTurnId) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timeoutHandle);
      entry.sealingSecretKey.fill(0);
      entry.resolveSudoWaiter?.({
        ok: false,
        reason: "cancelled",
        message: "Agent turn changed before sudo authorization completed.",
      });
      this.recordReceipt(entry.request, "cancelled");
      changed = true;
    }
    if (changed) this.emitChange();
  }

  onTurnBefore(agentId: string, nextTurnId: string | null | undefined): void {
    const existing = this.sudoLeases.get(agentId);
    if (existing && (!nextTurnId || existing.turnId !== nextTurnId)) {
      this.revokeSudoLease(agentId);
    }
    this.cancelPendingSudoForAgent(agentId, nextTurnId ?? null);
  }

  onTurnAfter(agentId: string): void {
    this.revokeSudoLease(agentId);
    this.cancelPendingSudoForAgent(agentId, null);
  }

  clearAllActive(reason: "cancelled" | "expired" = "cancelled"): void {
    let changed = false;
    for (const receipts of this.receiptsByAgent.values()) {
      for (const receipt of receipts) {
        if (this.notifications.delete(receipt)) {
          receipt.status = reason;
          changed = true;
        }
      }
    }
    for (const [requestId, entry] of this.pending) {
      this.pending.delete(requestId);
      clearTimeout(entry.timeoutHandle);
      entry.sealingSecretKey.fill(0);
      entry.resolveSudoWaiter?.({
        ok: false,
        reason,
        message: "Secret runtime disabled.",
      });
      changed = true;
    }
    for (const [grantId, grant] of this.grants) {
      zeroGrantFields(grant.fields);
      this.grants.delete(grantId);
      changed = true;
    }
    for (const [agentId, lease] of this.sudoLeases) {
      lease.secretBuf.fill(0);
      this.sudoLeases.delete(agentId);
      changed = true;
    }
    for (const [ticketId, ticket] of this.tickets) {
      ticket.secretKey.fill(0);
      this.tickets.delete(ticketId);
    }
    if (this.sessions.size > 0) {
      this.sessions.clear();
      this.tokensByAgent.clear();
    }
    this.nonceAttempts.clear();
    if (changed) this.emitChange();
  }

  clearAgent(agentId: string, reason: "cancelled" | "expired" = "cancelled"): void {
    this.revokeAgentSessions(agentId);
    this.revokeSudoLease(agentId);
    let changed = false;
    for (const [requestId, entry] of this.pending) {
      if (entry.request.agentId !== agentId) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timeoutHandle);
      entry.sealingSecretKey.fill(0);
      entry.resolveSudoWaiter?.({
        ok: false,
        reason,
        message: "Agent session ended before authorization completed.",
      });
      changed = true;
    }
    for (const [grantId, grant] of this.grants) {
      if (grant.agentId !== agentId) continue;
      zeroGrantFields(grant.fields);
      this.grants.delete(grantId);
      changed = true;
    }
    for (const [ticketId, ticket] of this.tickets) {
      if (ticket.agentId !== agentId) continue;
      ticket.secretKey.fill(0);
      this.tickets.delete(ticketId);
    }
    if (this.receiptsByAgent.delete(agentId)) {
      changed = true;
    }
    if (changed) this.emitChange();
  }

  getActiveBlockerState(): {
    readonly readable: boolean;
    readonly agentIds: string[];
    readonly workspaceIds: string[];
  } {
    const agentIds = new Set<string>();
    const workspaceIds = new Set<string>();
    const nowMs = this.now();
    for (const entry of this.pending.values()) {
      if (entry.request.expiresAtMs <= nowMs) continue;
      agentIds.add(entry.request.agentId);
      if (entry.request.workspaceId) workspaceIds.add(entry.request.workspaceId);
    }
    for (const grant of this.grants.values()) {
      if (grant.expiresAtMs <= nowMs) continue;
      agentIds.add(grant.agentId);
    }
    for (const lease of this.sudoLeases.values()) {
      if (lease.expiresAtMs <= nowMs) continue;
      agentIds.add(lease.agentId);
      if (lease.workspaceId) workspaceIds.add(lease.workspaceId);
    }
    return {
      readable: !this.disposed,
      agentIds: [...agentIds],
      workspaceIds: [...workspaceIds],
    };
  }

  buildSnapshot(host: {
    readonly serverId: string;
    readonly hostLabel: string;
    readonly keychainSupported: boolean;
    readonly keychainAvailable: boolean;
    readonly bwsAvailable: boolean;
    readonly bwsItemCount: number | null;
  }): HostSecretRuntimeSnapshot {
    const nowMs = this.now();
    const requests = [...this.pending.values()]
      .map((entry) => entry.request)
      .filter((req) => req.expiresAtMs > nowMs)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);
    const activeLeases: ActiveSudoLeaseSummary[] = [];
    for (const lease of this.sudoLeases.values()) {
      if (lease.expiresAtMs <= nowMs) continue;
      activeLeases.push({
        agentId: lease.agentId,
        workspaceId: lease.workspaceId,
        hostLabel: lease.hostLabel,
        turnId: lease.turnId,
        approvedCount: lease.approvedCount,
        lastCommandDisplay: lease.lastCommandDisplay,
        createdAtMs: lease.createdAtMs,
        expiresAtMs: lease.expiresAtMs,
      });
    }
    const recentReceipts: SettledSecretReceipt[] = [];
    for (const list of this.receiptsByAgent.values()) {
      recentReceipts.push(...list);
    }
    return {
      serverId: host.serverId,
      hostLabel: host.hostLabel,
      revision: this.revision,
      updatedAtMs: nowMs,
      keychainSupported: host.keychainSupported,
      keychainAvailable: host.keychainAvailable,
      bwsAvailable: host.bwsAvailable,
      bwsItemCount: host.bwsItemCount,
      requests,
      activeLeases,
      recentReceipts,
    };
  }

  sweepExpired(): void {
    const nowMs = this.now();
    let changed = false;
    for (const [requestId, entry] of this.pending) {
      if (nowMs >= entry.request.expiresAtMs) {
        this.pending.delete(requestId);
        clearTimeout(entry.timeoutHandle);
        entry.sealingSecretKey.fill(0);
        entry.resolveSudoWaiter?.({
          ok: false,
          reason: "expired",
          message: "Secret authorization timed out.",
        });
        this.recordReceipt(entry.request, "expired");
        changed = true;
      }
    }
    for (const [grantId, grant] of this.grants) {
      if (nowMs >= grant.expiresAtMs) {
        zeroGrantFields(grant.fields);
        this.grants.delete(grantId);
        changed = true;
      }
    }
    for (const [agentId, lease] of this.sudoLeases) {
      if (nowMs >= lease.expiresAtMs) {
        lease.secretBuf.fill(0);
        this.sudoLeases.delete(agentId);
        changed = true;
      }
    }
    for (const [ticketId, ticket] of this.tickets) {
      if (nowMs >= ticket.ticket.expiresAtMs) {
        ticket.secretKey.fill(0);
        this.tickets.delete(ticketId);
      }
    }
    for (const receipts of this.receiptsByAgent.values()) {
      for (const receipt of receipts) {
        const notice = this.notifications.get(receipt);
        if (notice?.grantId && !this.grants.has(notice.grantId)) {
          this.notifications.delete(receipt);
          receipt.status = "expired";
          changed = true;
        }
      }
    }
    for (const [key, rec] of this.nonceAttempts) {
      if (nowMs - rec.updatedAtMs > NONCE_TTL_MS) {
        this.nonceAttempts.delete(key);
      }
    }
    if (changed) this.emitChange();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.sweepTimer);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timeoutHandle);
      entry.sealingSecretKey.fill(0);
      entry.resolveSudoWaiter?.({
        ok: false,
        reason: "cancelled",
        message: "Secret runtime stopped.",
      });
    }
    this.pending.clear();
    for (const grant of this.grants.values()) {
      zeroGrantFields(grant.fields);
    }
    this.grants.clear();
    for (const lease of this.sudoLeases.values()) {
      lease.secretBuf.fill(0);
    }
    this.sudoLeases.clear();
    for (const ticket of this.tickets.values()) {
      ticket.secretKey.fill(0);
    }
    this.tickets.clear();
    this.sessions.clear();
    this.tokensByAgent.clear();
    this.nonceAttempts.clear();
    this.receiptsByAgent.clear();
    this.listeners.clear();
  }
}
