export const SESSION_COOKIE_NAME = "davecal_session";
export const OAUTH_STATE_COOKIE_NAME = "davecal_oauth_state";
export const DEFAULT_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DEFAULT_OAUTH_STATE_TTL_SECONDS = 10 * 60;

export interface SessionPayload {
  v: 1;
  sub: "owner";
  sid: string;
  iat: number;
  exp: number;
}

export interface OAuthStatePayload {
  v: 1;
  state: string;
  codeVerifier: string;
  sid: string;
  iat: number;
  exp: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function randomTokenBase64Url(numBytes = 16): string {
  const bytes = new Uint8Array(numBytes);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

async function deriveHmacKey(domain: string, secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(`${domain}:${secret}`));
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function verifySecretConstantTime(
  candidate: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!expected || !candidate) {
    return false;
  }
  const macKey = await deriveHmacKey("davecal-secret-verify-v1", expected);
  const expectedMac = await crypto.subtle.sign("HMAC", macKey, textEncoder.encode(expected));
  return crypto.subtle.verify("HMAC", macKey, expectedMac, textEncoder.encode(candidate));
}

async function signStructuredToken(
  domain: string,
  secret: string,
  payload: object,
): Promise<string> {
  const payloadB64 = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const key = await deriveHmacKey(domain, secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, textEncoder.encode(`v1.${payloadB64}`));
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf));
  return `v1.${payloadB64}.${sigB64}`;
}

async function verifyStructuredToken<T>(
  domain: string,
  secret: string,
  token: string | null | undefined,
): Promise<T | null> {
  if (!secret || !token) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    return null;
  }
  const [, payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) {
    return null;
  }
  try {
    const key = await deriveHmacKey(domain, secret);
    const sigBytes = base64UrlToBytes(sigB64);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      textEncoder.encode(`v1.${payloadB64}`),
    );
    if (!valid) {
      return null;
    }
    const decoded = textDecoder.decode(base64UrlToBytes(payloadB64));
    return JSON.parse(decoded) as T;
  } catch {
    return null;
  }
}

export async function signSessionToken(
  secret: string,
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<{ token: string; payload: SessionPayload }> {
  if (!secret) {
    throw new Error("Cannot sign session token without owner secret");
  }
  const payload: SessionPayload = {
    v: 1,
    sub: "owner",
    sid: randomTokenBase64Url(16),
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const token = await signStructuredToken("davecal-session-v1", secret, payload);
  return { token, payload };
}

export async function verifySessionToken(
  token: string | null | undefined,
  secret: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<SessionPayload | null> {
  if (!secret) {
    return null;
  }
  const parsed = await verifyStructuredToken<SessionPayload>("davecal-session-v1", secret, token);
  if (
    !parsed ||
    parsed.v !== 1 ||
    parsed.sub !== "owner" ||
    typeof parsed.sid !== "string" ||
    parsed.sid.length < 16 ||
    typeof parsed.iat !== "number" ||
    typeof parsed.exp !== "number" ||
    parsed.exp <= nowSec
  ) {
    return null;
  }
  return parsed;
}

export async function signOAuthStateToken(
  secret: string,
  params: { state: string; codeVerifier: string; sid: string },
  ttlSeconds = DEFAULT_OAUTH_STATE_TTL_SECONDS,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const payload: OAuthStatePayload = {
    v: 1,
    state: params.state,
    codeVerifier: params.codeVerifier,
    sid: params.sid,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  return signStructuredToken("davecal-oauth-v1", secret, payload);
}

export async function verifyOAuthStateToken(
  token: string | null | undefined,
  secret: string | null | undefined,
  expectedState: string | null | undefined,
  expectedSid: string | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<OAuthStatePayload | null> {
  if (!secret || !expectedState || !expectedSid) {
    return null;
  }
  const parsed = await verifyStructuredToken<OAuthStatePayload>("davecal-oauth-v1", secret, token);
  if (
    !parsed ||
    parsed.v !== 1 ||
    typeof parsed.state !== "string" ||
    typeof parsed.codeVerifier !== "string" ||
    typeof parsed.sid !== "string" ||
    typeof parsed.exp !== "number" ||
    parsed.exp <= nowSec
  ) {
    return null;
  }
  const [stateMatch, sidMatch] = await Promise.all([
    verifySecretConstantTime(expectedState, parsed.state),
    verifySecretConstantTime(expectedSid, parsed.sid),
  ]);
  if (!stateMatch || !sidMatch) {
    return null;
  }
  return parsed;
}

export function parseBearerToken(
  authorizationHeader: string | null,
): { present: false } | { present: true; token: string | null } {
  if (authorizationHeader === null) {
    return { present: false };
  }
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return { present: true, token: null };
  }
  const token = match[1].trim();
  return { present: true, token: token.length > 0 ? token : null };
}

export function readCookieFromHeader(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    if (key === name) {
      const rawVal = pair.slice(eq + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return null;
}
