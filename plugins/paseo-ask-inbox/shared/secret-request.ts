import { z } from "zod";
import { sealedEnvelopeSchema, sealingTicketSchema } from "./secret-seal";

export const SECRET_REQUEST_FINGERPRINT_PREFIX = "secret:";
export const SECRET_FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
export const BWS_SECRET_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_SECRET_COMMAND_DISPLAY_CHARS = 600;
export const MAX_SECRET_RECEIPT_LABEL_CHARS = 240;
export const MAX_SECRET_FIELD_LABEL_CHARS = 80;

export function truncateSecretDisplay(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return maxChars > 3 ? `${cleaned.slice(0, maxChars - 3)}...` : cleaned.slice(0, maxChars);
}

export function buildSecretRequestFingerprint(
  serverId: string,
  agentId: string,
  requestId: string,
): string {
  return `${SECRET_REQUEST_FINGERPRINT_PREFIX}${serverId}:${agentId}:${requestId}`;
}

export function parseSecretRequestUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.host) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export const secretFieldSpecSchema = z
  .object({
    name: z.string().trim().regex(SECRET_FIELD_NAME_RE, "Invalid field name"),
    label: z.string().trim().min(1).max(80),
    placeholder: z.string().trim().max(120).optional(),
    sensitive: z.boolean().default(true),
  })
  .strict();

export type SecretFieldSpec = z.output<typeof secretFieldSpecSchema>;

const pendingSecretBaseShape = {
  requestId: z.string().min(1).max(96),
  serverId: z.string().min(1).max(128),
  hostLabel: z.string().min(1).max(120),
  agentId: z.string().min(1).max(128),
  workspaceId: z.string().max(128).nullable(),
  agentTitle: z.string().max(240),
  workspaceTitle: z.string().max(240).nullable(),
  provider: z.string().max(120),
  projectKey: z.string().max(80),
  projectLabel: z.string().max(120),
  projectOrder: z.number(),
  isBot: z.boolean(),
  createdAtMs: z.number().int().nonnegative(),
  expiresAtMs: z.number().int().positive(),
  ticket: sealingTicketSchema,
};

export const pendingSecretRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...pendingSecretBaseShape,
      kind: z.literal("sudo"),
      commandDisplay: z.string().min(1).max(800),
      cwd: z.string().max(512),
      attempt: z.number().int().min(1).max(10),
      keychainAvailable: z.boolean(),
      keychainFailed: z.boolean(),
      canSaveToKeychain: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...pendingSecretBaseShape,
      kind: z.literal("secret"),
      label: z.string().min(1).max(120),
      reason: z.string().min(1).max(320),
      fields: z.array(secretFieldSpecSchema).min(1).max(6),
      allowBws: z.boolean(),
      url: z.string().max(1024).optional(),
    })
    .strict(),
  z
    .object({
      ...pendingSecretBaseShape,
      kind: z.literal("terminal-input"),
      terminalId: z.string().min(1).max(128),
      terminalName: z.string().min(1).max(160),
      label: z.string().min(1).max(120),
      reason: z.string().min(1).max(320),
      appendEnter: z.boolean(),
    })
    .strict(),
]);

export type PendingSecretRequest = z.output<typeof pendingSecretRequestSchema>;

export const activeSudoLeaseSummarySchema = z
  .object({
    agentId: z.string().min(1).max(128),
    workspaceId: z.string().max(128).nullable(),
    hostLabel: z.string().min(1).max(120),
    turnId: z.string().min(1).max(160),
    approvedCount: z.number().int().min(1),
    lastCommandDisplay: z.string().max(MAX_SECRET_COMMAND_DISPLAY_CHARS),
    createdAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().positive(),
  })
  .strict();

export type ActiveSudoLeaseSummary = z.output<typeof activeSudoLeaseSummarySchema>;

export const settledSecretReceiptSchema = z
  .object({
    receiptId: z.string().min(1).max(96),
    requestId: z.string().min(1).max(96),
    agentId: z.string().min(1).max(128),
    kind: z.enum(["sudo", "secret", "terminal-input"]),
    label: z.string().min(1).max(240),
    hostLabel: z.string().min(1).max(120),
    status: z.enum(["approved", "delivery_failed", "declined", "expired", "cancelled"]),
    settledAtIso: z.string().min(1).max(64),
  })
  .strict();

export type SettledSecretReceipt = z.output<typeof settledSecretReceiptSchema>;

export const bwsSecretMetadataSchema = z
  .object({
    id: z.string().regex(BWS_SECRET_UUID_RE),
    key: z.string().min(1).max(200),
    projectId: z.string().max(128).nullable(),
    projectName: z.string().max(160).nullable().optional(),
    updatedAt: z.string().max(64).nullable().optional(),
  })
  .strict();

export type BwsSecretMetadata = z.output<typeof bwsSecretMetadataSchema>;

export const hostSecretRuntimeSnapshotSchema = z
  .object({
    serverId: z.string().min(1).max(128),
    hostLabel: z.string().min(1).max(120),
    revision: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
    keychainSupported: z.boolean(),
    keychainAvailable: z.boolean(),
    bwsAvailable: z.boolean(),
    bwsItemCount: z.number().int().nonnegative().nullable().optional(),
    requests: z.array(pendingSecretRequestSchema),
    activeLeases: z.array(activeSudoLeaseSummarySchema),
    recentReceipts: z.array(settledSecretReceiptSchema),
  })
  .strict();

export type HostSecretRuntimeSnapshot = z.output<typeof hostSecretRuntimeSnapshotSchema>;

export const secretBwsFieldBindingSchema = z
  .object({
    fieldName: z.string().trim().regex(SECRET_FIELD_NAME_RE),
    secretId: z.string().regex(BWS_SECRET_UUID_RE),
    secretKey: z.string().trim().min(1).max(200),
  })
  .strict();

export type SecretBwsFieldBinding = z.output<typeof secretBwsFieldBindingSchema>;

export const secretActionInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("retry-notification"),
    agentId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(96),
  }).strict(),
  z
    .object({
      action: z.literal("approve-sudo-keychain"),
      agentId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(96),
    })
    .strict(),
  z
    .object({
      action: z.literal("submit-sudo-manual"),
      agentId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(96),
      sealed: sealedEnvelopeSchema,
      saveToKeychain: z.boolean().default(false),
    })
    .strict(),
  z
    .object({
      action: z.literal("submit-secret"),
      agentId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(96),
      /** Sealed JSON record of `{ [fieldName]: string }` for manually entered fields. */
      sealedManualFields: sealedEnvelopeSchema.optional(),
      /** Per-field Bitwarden Secrets Manager bindings (zero values transmitted). */
      bwsBindings: z.array(secretBwsFieldBindingSchema).max(6).default([]),
    })
    .strict(),
  z
    .object({
      action: z.literal("submit-terminal-input"),
      agentId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(96),
      sealed: sealedEnvelopeSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("decline"),
      agentId: z.string().min(1).max(128),
      requestId: z.string().min(1).max(96),
      reason: z.string().trim().max(240).optional(),
    })
    .strict(),
]);

export type SecretActionInput = z.output<typeof secretActionInputSchema>;

export const secretActionOutputSchema = z
  .object({
    status: z.enum(["approved", "delivery_failed", "declined", "stale"]),
    grantId: z.string().optional(),
    keychainSaved: z.boolean().optional(),
    warning: z.string().optional(),
    receipt: settledSecretReceiptSchema.optional(),
  })
  .strict();

export type SecretActionOutput = z.output<typeof secretActionOutputSchema>;

/** Decrypted client payload schemas (parsed strictly server-side after opening envelope). */
export const sealedSudoPasswordPayloadSchema = z
  .object({
    password: z.string().min(1).max(4096),
  })
  .strict();

export const sealedSecretFieldsPayloadSchema = z
  .object({
    values: z.record(z.string().regex(SECRET_FIELD_NAME_RE), z.string().min(1).max(32_768)),
  })
  .strict();

export const sealedTerminalInputPayloadSchema = z
  .object({
    value: z.string().min(1).max(8192),
  })
  .strict();

export const proactiveSecretSubmitInputSchema = z
  .object({
    agentId: z.string().min(1).max(128),
    ticketId: z.string().min(8).max(96),
    label: z.string().trim().min(1).max(120),
    fieldName: z.string().trim().regex(SECRET_FIELD_NAME_RE).default("SECRET"),
    sealedManual: sealedEnvelopeSchema.optional(),
    bwsBinding: z
      .object({
        secretId: z.string().regex(BWS_SECRET_UUID_RE),
        secretKey: z.string().trim().min(1).max(200),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (Boolean(val.sealedManual) === Boolean(val.bwsBinding)) {
      ctx.addIssue({
        code: "custom",
        path: ["sealedManual"],
        message: "Provide either a sealed manual value or a Bitwarden binding.",
      });
    }
  });

export type ProactiveSecretSubmitInput = z.output<typeof proactiveSecretSubmitInputSchema>;

export function summarizeSecretRequest(request: PendingSecretRequest): string {
  if (request.kind === "sudo") {
    return `sudo ${request.commandDisplay}`;
  }
  if (request.kind === "terminal-input") {
    return `${request.terminalName} · ${request.label}`;
  }
  const names = request.fields.map((f) => f.name);
  if (names.length === 1) return names[0]!;
  return `${names[0]} 等 ${names.length} 项`;
}
