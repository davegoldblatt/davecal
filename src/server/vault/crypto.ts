import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ENVELOPE_PREFIX = "v1";
const IV_LENGTH = 12;
const KEY_LENGTH = 32;

function parseEnvelopeKey(keyBase64: string): Buffer {
  const trimmed = keyBase64.trim();
  const key = Buffer.from(trimmed, "base64");
  if (key.length !== KEY_LENGTH) {
    throw new Error(
      `DAVECAL_ENVELOPE_KEY must decode to exactly ${KEY_LENGTH} bytes (got ${key.length})`,
    );
  }
  return key;
}

function buildAccountAad(googleSub: string): Buffer {
  if (!googleSub || googleSub.trim().length === 0) {
    throw new Error("googleSub is required for envelope AAD binding");
  }
  return Buffer.from(`davecal:v1:account:${googleSub}`, "utf8");
}

export function generateEnvelopeKeyBase64(): string {
  return randomBytes(KEY_LENGTH).toString("base64");
}

export function generateRandomSecretToken(): string {
  return randomBytes(32).toString("base64url");
}

export function encryptRefreshToken(
  plaintext: string,
  keyBase64: string,
  googleSub: string,
): string {
  if (!plaintext) {
    throw new Error("Cannot encrypt empty refresh token");
  }
  const key = parseEnvelopeKey(keyBase64);
  const iv = randomBytes(IV_LENGTH);
  const aad = buildAccountAad(googleSub);

  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);

  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    ENVELOPE_PREFIX,
    iv.toString("base64url"),
    tag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

export function decryptRefreshToken(
  envelope: string,
  keyBase64: string,
  googleSub: string,
): string {
  const parts = envelope.split(":");
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error("Invalid refresh token envelope format");
  }

  const [, ivB64, tagB64, ciphertextB64] = parts;
  const key = parseEnvelopeKey(keyBase64);
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const ciphertext = Buffer.from(ciphertextB64, "base64url");

  if (iv.length !== IV_LENGTH || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Malformed encrypted token envelope components");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(buildAccountAad(googleSub));
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString("utf8");
}

export function getRequiredEnvelopeKey(): string {
  const key = process.env.DAVECAL_ENVELOPE_KEY?.trim();
  if (!key) {
    throw new Error("DAVECAL_ENVELOPE_KEY is not configured");
  }
  parseEnvelopeKey(key);
  return key;
}
