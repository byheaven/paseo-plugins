import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { base64 } from "@scure/base";
import { z } from "zod";

export const MAX_SEALED_SECRET_BYTES = 64 * 1024;
const SEAL_INFO = new TextEncoder().encode("paseo-ask-inbox/secret-seal/v1");
const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder("utf-8", { fatal: true });

export const sealedEnvelopeSchema = z
  .object({
    publicKey: z.string().length(44),
    nonce: z.string().length(16),
    ciphertext: z.string().min(20).max(Math.ceil((MAX_SEALED_SECRET_BYTES + 16) / 3) * 4 + 16),
  })
  .strict();

export type SealedEnvelope = z.output<typeof sealedEnvelopeSchema>;

export const sealingTicketSchema = z
  .object({
    id: z.string().min(8).max(96),
    publicKey: z.string().length(44),
    scope: z.string().min(1).max(200),
    expiresAtMs: z.number().int().positive(),
  })
  .strict();

export type SealingTicket = z.output<typeof sealingTicketSchema>;

function buildBindingBytes(ticket: SealingTicket): Uint8Array {
  return utf8Encode.encode(
    JSON.stringify([ticket.id, ticket.publicKey, ticket.scope, ticket.expiresAtMs]),
  );
}

function deriveCipherKey(
  localSecret: Uint8Array,
  peerPublic: Uint8Array,
  ticket: SealingTicket,
): Uint8Array {
  const shared = x25519.getSharedSecret(localSecret, peerPublic);
  try {
    return hkdf(sha256, shared, buildBindingBytes(ticket), SEAL_INFO, 32);
  } finally {
    shared.fill(0);
  }
}

export function generateSealingKeyPair(): { secretKey: Uint8Array; publicKey: string } {
  const secretKey = randomBytes(32);
  try {
    const publicKey = base64.encode(x25519.getPublicKey(secretKey));
    return { secretKey, publicKey };
  } catch {
    secretKey.fill(0);
    throw new Error("Secure key generation is unavailable on this runtime.");
  }
}

export function sealSecretBytes(ticket: SealingTicket, plaintext: Uint8Array): SealedEnvelope {
  if (plaintext.byteLength === 0 || plaintext.byteLength > MAX_SEALED_SECRET_BYTES) {
    throw new Error("Secret payload size is outside the allowed bounds.");
  }
  const checkedTicket = sealingTicketSchema.parse(ticket);
  let ephemeralSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  try {
    const pair = generateSealingKeyPair();
    ephemeralSecret = pair.secretKey;
    const peerPublic = base64.decode(checkedTicket.publicKey);
    if (peerPublic.byteLength !== 32) {
      throw new Error("Invalid sealing ticket public key.");
    }
    key = deriveCipherKey(ephemeralSecret, peerPublic, checkedTicket);
    const nonce = randomBytes(12);
    const ciphertext = chacha20poly1305(key, nonce, buildBindingBytes(checkedTicket)).encrypt(
      plaintext,
    );
    return {
      publicKey: pair.publicKey,
      nonce: base64.encode(nonce),
      ciphertext: base64.encode(ciphertext),
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes("allowed bounds")) {
      throw err;
    }
    throw new Error("Could not encrypt secret input on this device; nothing was sent.");
  } finally {
    ephemeralSecret?.fill(0);
    key?.fill(0);
  }
}

export function sealSecretJson(ticket: SealingTicket, value: unknown): SealedEnvelope {
  const encoded = utf8Encode.encode(JSON.stringify(value));
  try {
    return sealSecretBytes(ticket, encoded);
  } finally {
    encoded.fill(0);
  }
}

export function openSealedBytes(
  ticket: SealingTicket,
  daemonSecretKey: Uint8Array,
  envelope: SealedEnvelope,
  nowMs = Date.now(),
): Uint8Array {
  const checkedTicket = sealingTicketSchema.parse(ticket);
  if (nowMs > checkedTicket.expiresAtMs) {
    throw new Error("Secret submission ticket expired; request a fresh prompt.");
  }
  const parsed = sealedEnvelopeSchema.parse(envelope);
  let key: Uint8Array | undefined;
  try {
    const peerPublic = base64.decode(parsed.publicKey);
    const nonce = base64.decode(parsed.nonce);
    const ciphertext = base64.decode(parsed.ciphertext);
    if (peerPublic.byteLength !== 32 || nonce.byteLength !== 12 || ciphertext.byteLength < 17) {
      throw new Error("Malformed sealed secret envelope.");
    }
    key = deriveCipherKey(daemonSecretKey, peerPublic, checkedTicket);
    const plaintext = chacha20poly1305(key, nonce, buildBindingBytes(checkedTicket)).decrypt(
      ciphertext,
    );
    if (plaintext.byteLength === 0 || plaintext.byteLength > MAX_SEALED_SECRET_BYTES) {
      plaintext.fill(0);
      throw new Error("Decrypted secret payload is outside allowed bounds.");
    }
    return plaintext;
  } catch (err) {
    if (err instanceof Error && err.message.includes("expired")) {
      throw err;
    }
    throw new Error("Could not decrypt secret submission; verify ticket and retry.");
  } finally {
    key?.fill(0);
  }
}

export function openSealedJson<T>(
  ticket: SealingTicket,
  daemonSecretKey: Uint8Array,
  envelope: SealedEnvelope,
  schema: z.ZodType<T>,
  nowMs = Date.now(),
): T {
  const bytes = openSealedBytes(ticket, daemonSecretKey, envelope, nowMs);
  try {
    const text = utf8Decode.decode(bytes);
    return schema.parse(JSON.parse(text));
  } finally {
    bytes.fill(0);
  }
}
