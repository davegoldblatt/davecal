import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const DESKTOP_HANDOFF_DOMAIN = "davecal-desktop-handoff-v1";
export const DEFAULT_HANDOFF_NEXT_PATH = "/api/accounts/oauth/start";
export const HANDOFF_TICKET_TTL_SECONDS = 60;
export const MAX_ACTIVE_HANDOFF_TICKETS = 256;
export const MAX_HANDOFF_NEXT_LENGTH = 1024;

const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SENTINEL_ORIGIN = "http://davecal.invalid";

export interface DesktopHandoffPayload {
  v: 1;
  purpose: "desktop-handoff";
  jti: string;
  next: string;
  iat: number;
  exp: number;
}

export type ValidateHandoffNextResult =
  | { ok: true; next: string }
  | { ok: false; error: string };

export interface MintedDesktopHandoff {
  ticket: string;
  handoffPath: string;
  payload: DesktopHandoffPayload;
}

export type RedeemDesktopHandoffResult =
  | { ok: true; payload: DesktopHandoffPayload }
  | {
      ok: false;
      reason:
        | "missing_ticket"
        | "invalid_format"
        | "invalid_signature"
        | "invalid_payload"
        | "expired"
        | "already_used";
    };

declare global {
  var __davecalDesktopHandoffNonces: Map<string, number> | undefined;
}

function getNonceStore(): Map<string, number> {
  if (!globalThis.__davecalDesktopHandoffNonces) {
    globalThis.__davecalDesktopHandoffNonces = new Map<string, number>();
  }
  return globalThis.__davecalDesktopHandoffNonces;
}

function pruneExpiredNonces(store: Map<string, number>, nowMs: number): void {
  for (const [jti, expMs] of store) {
    if (expMs <= nowMs) {
      store.delete(jti);
    }
  }
}

function deriveHandoffKey(ownerSecret: string): Buffer {
  return createHash("sha256")
    .update(`${DESKTOP_HANDOFF_DOMAIN}:${ownerSecret}`, "utf8")
    .digest();
}

function computeTicketSignature(signingInput: string, ownerSecret: string): Buffer {
  const key = deriveHandoffKey(ownerSecret);
  return createHmac("sha256", key).update(signingInput, "utf8").digest();
}

export function validateHandoffNextPath(raw: unknown): ValidateHandoffNextResult {
  if (raw === undefined || raw === null) {
    return { ok: true, next: DEFAULT_HANDOFF_NEXT_PATH };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "next must be a relative path string" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, next: DEFAULT_HANDOFF_NEXT_PATH };
  }
  if (trimmed.length > MAX_HANDOFF_NEXT_LENGTH) {
    return { ok: false, error: "next path is too long" };
  }
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    CONTROL_CHARS_RE.test(trimmed)
  ) {
    return { ok: false, error: "next must be a safe same-origin relative path" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, SENTINEL_ORIGIN);
  } catch {
    return { ok: false, error: "next is not a valid relative path" };
  }

  if (parsed.origin !== SENTINEL_ORIGIN || !parsed.pathname.startsWith("/")) {
    return { ok: false, error: "next must stay on the same origin" };
  }

  return { ok: true, next: trimmed };
}

export function mintDesktopHandoffTicket(
  ownerSecret: string,
  options?: {
    next?: unknown;
    ttlSeconds?: number;
    nowMs?: number;
  },
): MintedDesktopHandoff {
  if (!ownerSecret || ownerSecret.trim().length === 0) {
    throw new Error("Cannot mint desktop handoff ticket without owner secret");
  }

  const nextValidation = validateHandoffNextPath(options?.next);
  if (!nextValidation.ok) {
    throw new Error(nextValidation.error);
  }

  const ttlSeconds = options?.ttlSeconds ?? HANDOFF_TICKET_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new Error("Handoff ticket TTL must be a positive number of seconds");
  }

  const nowMs = options?.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + Math.floor(ttlSeconds);
  const jti = randomBytes(16).toString("base64url");

  const payload: DesktopHandoffPayload = {
    v: 1,
    purpose: "desktop-handoff",
    jti,
    next: nextValidation.next,
    iat,
    exp,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `v1.${payloadB64}`;
  const sigB64 = computeTicketSignature(signingInput, ownerSecret).toString("base64url");
  const ticket = `${signingInput}.${sigB64}`;

  const store = getNonceStore();
  pruneExpiredNonces(store, nowMs);
  while (store.size >= MAX_ACTIVE_HANDOFF_TICKETS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  store.set(jti, exp * 1000);

  return {
    ticket,
    handoffPath: `/api/auth/desktop-handoff?ticket=${encodeURIComponent(ticket)}`,
    payload,
  };
}

export function redeemDesktopHandoffTicket(
  ticket: string | null | undefined,
  ownerSecret: string | null | undefined,
  options?: { nowMs?: number },
): RedeemDesktopHandoffResult {
  if (!ticket || typeof ticket !== "string" || ticket.trim().length === 0) {
    return { ok: false, reason: "missing_ticket" };
  }
  if (!ownerSecret || ownerSecret.trim().length === 0) {
    return { ok: false, reason: "invalid_signature" };
  }

  const parts = ticket.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    return { ok: false, reason: "invalid_format" };
  }
  const [, payloadB64, sigB64] = parts;
  if (
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_SEGMENT_RE.test(payloadB64) ||
    !BASE64URL_SEGMENT_RE.test(sigB64)
  ) {
    return { ok: false, reason: "invalid_format" };
  }

  const expectedSig = computeTicketSignature(`v1.${payloadB64}`, ownerSecret);
  const providedSig = Buffer.from(sigB64, "base64url");
  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }

  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return { ok: false, reason: "invalid_payload" };
  }

  const candidate = parsedRaw as Partial<DesktopHandoffPayload>;
  if (
    candidate.v !== 1 ||
    candidate.purpose !== "desktop-handoff" ||
    typeof candidate.jti !== "string" ||
    candidate.jti.length < 16 ||
    typeof candidate.iat !== "number" ||
    !Number.isFinite(candidate.iat) ||
    typeof candidate.exp !== "number" ||
    !Number.isFinite(candidate.exp)
  ) {
    return { ok: false, reason: "invalid_payload" };
  }

  const nextValidation = validateHandoffNextPath(candidate.next);
  if (!nextValidation.ok) {
    return { ok: false, reason: "invalid_payload" };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  if (candidate.exp * 1000 <= nowMs || candidate.iat > nowSec + 5) {
    return { ok: false, reason: "expired" };
  }

  // Synchronous lookup + delete ensures single-use atomicity across concurrent same-process requests.
  const store = getNonceStore();
  const storedExpMs = store.get(candidate.jti);
  if (storedExpMs === undefined) {
    return { ok: false, reason: "already_used" };
  }
  store.delete(candidate.jti);

  if (storedExpMs <= nowMs) {
    return { ok: false, reason: "expired" };
  }

  return {
    ok: true,
    payload: {
      v: 1,
      purpose: "desktop-handoff",
      jti: candidate.jti,
      next: nextValidation.next,
      iat: candidate.iat,
      exp: candidate.exp,
    },
  };
}

export function resetDesktopHandoffStore(): void {
  getNonceStore().clear();
}

export function getActiveDesktopHandoffCount(): number {
  return getNonceStore().size;
}
