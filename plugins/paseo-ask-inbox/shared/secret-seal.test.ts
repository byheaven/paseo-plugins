import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { inboxItemSchema, sortInboxItems } from "./inbox-snapshot";
import {
  buildSecretRequestFingerprint,
  type PendingSecretRequest,
} from "./secret-request";
import {
  MAX_SEALED_SECRET_BYTES,
  generateSealingKeyPair,
  openSealedBytes,
  openSealedJson,
  sealSecretBytes,
  sealSecretJson,
  type SealingTicket,
} from "./secret-seal";
import type { InboxItem, PermissionInboxItem, SecretRequestInboxItem } from "./types";

function makeTicket(overrides?: Partial<SealingTicket>) {
  const pair = generateSealingKeyPair();
  const ticket: SealingTicket = {
    id: "ticket-12345678",
    publicKey: pair.publicKey,
    scope: "sudo:srv-test:agent-1:req-1",
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  };
  return { pair, ticket };
}

test("secret-seal roundtrips ASCII, Unicode, quotes, and newlines under ticket binding", () => {
  const { pair, ticket } = makeTicket();
  const payload = {
    password: `p@ss"w'ord\\中文\nline2\t!#$%^&*()`,
  };
  const schema = z.object({ password: z.string() });
  const envelope = sealSecretJson(ticket, payload);
  assert.notEqual(envelope.ciphertext.includes("p@ss"), true);

  const opened = openSealedJson(ticket, pair.secretKey, envelope, schema, ticket.expiresAtMs - 10);
  assert.deepEqual(opened, payload);
});

test("secret-seal rejects tampered ticket AAD, modified ciphertext, wrong key, and expired tickets", () => {
  const { pair, ticket } = makeTicket();
  const raw = new TextEncoder().encode("top-secret-token-value");
  const envelope = sealSecretBytes(ticket, raw);

  assert.throws(
    () =>
      openSealedBytes(
        { ...ticket, scope: "sudo:srv-test:agent-OTHER:req-1" },
        pair.secretKey,
        envelope,
        ticket.expiresAtMs - 1,
      ),
    /decrypt/i,
  );

  assert.throws(
    () => openSealedBytes(ticket, pair.secretKey, envelope, ticket.expiresAtMs + 1),
    /expired/i,
  );

  const otherPair = generateSealingKeyPair();
  assert.throws(
    () => openSealedBytes(ticket, otherPair.secretKey, envelope, ticket.expiresAtMs - 1),
    /decrypt/i,
  );

  const corrupted = {
    ...envelope,
    ciphertext:
      (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1),
  };
  assert.throws(
    () => openSealedBytes(ticket, pair.secretKey, corrupted, ticket.expiresAtMs - 1),
    /decrypt/i,
  );
});

test("secret-seal enforces payload size bounds", () => {
  const { ticket } = makeTicket();
  assert.throws(() => sealSecretBytes(ticket, new Uint8Array(0)), /bounds/i);
  assert.throws(
    () => sealSecretBytes(ticket, new Uint8Array(MAX_SEALED_SECRET_BYTES + 1)),
    /bounds/i,
  );
});

test("legacy inboxItemSchema stays closed while sortInboxItems prioritizes secret-request first", () => {
  const { ticket } = makeTicket();
  const secretReq: PendingSecretRequest = {
    kind: "sudo",
    requestId: "req-1",
    serverId: "srv-1",
    hostLabel: "Dev Host",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Network Debug",
    workspaceTitle: "net-fix",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    createdAtMs: 2_000,
    expiresAtMs: 602_000,
    ticket,
    commandDisplay: "networksetup -listallnetworkservices",
    cwd: "/tmp/work",
    attempt: 1,
    keychainAvailable: true,
    keychainFailed: false,
    canSaveToKeychain: true,
  };
  const secretItem: SecretRequestInboxItem = {
    fingerprint: buildSecretRequestFingerprint("srv-1", "agent-1", "req-1"),
    kind: "secret-request",
    serverId: "srv-1",
    hostLabel: "Dev Host",
    agentId: "agent-1",
    workspaceId: "ws-1",
    agentTitle: "Network Debug",
    workspaceTitle: "net-fix",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: 2_000,
    request: secretReq,
  };
  const permItem: PermissionInboxItem = {
    fingerprint: "perm:srv-1:agent-2:p1",
    kind: "permission",
    serverId: "srv-1",
    hostLabel: "Dev Host",
    agentId: "agent-2",
    workspaceId: "ws-2",
    agentTitle: "Other Task",
    workspaceTitle: "other",
    provider: "claude",
    projectKey: "workflow",
    projectLabel: "Workflow",
    projectOrder: 1,
    isBot: false,
    scheduleId: null,
    askedAt: 1_000,
    requestId: "p1",
    requestKind: "tool",
    requestName: "Bash",
    requestTitle: "Run command",
    description: "Run ls",
    inputPreview: "ls",
    rawInput: {},
  };

  // Legacy wire snapshot schema rejects secret-request so older clients stay compatible (RT-8).
  assert.equal(inboxItemSchema.safeParse(secretItem).success, false);
  assert.equal(inboxItemSchema.safeParse(permItem).success, true);

  const sorted = sortInboxItems<InboxItem>([permItem, secretItem]);
  assert.equal(sorted[0]?.kind, "secret-request");
  assert.equal(sorted[1]?.kind, "permission");
});
