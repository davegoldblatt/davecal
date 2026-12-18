export const LOGIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
export const LOGIN_RATE_LIMIT_MAX_FAILURES = 10;
export const LOGIN_RATE_LIMIT_MAX_KEYS = 1024;

interface LoginBucket {
  failures: number;
  inflight: number;
  resetAtMs: number;
}

const buckets = new Map<string, LoginBucket>();

export function resolveLoginClientKey(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.VERCEL !== "1" && env.DAVECAL_TRUST_PROXY !== "1") return "local";
  const ip =
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return ip ? `ip:${ip.slice(0, 128)}` : "local";
}

export type LoginAttemptTicket =
  | { allowed: true; complete: (authenticated: boolean) => void }
  | { allowed: false; retryAfterSeconds: number };

export function beginLoginAttempt(clientKey: string, nowMs = Date.now()): LoginAttemptTicket {
  let bucket = buckets.get(clientKey);
  if (bucket && nowMs >= bucket.resetAtMs && bucket.inflight === 0) {
    buckets.delete(clientKey);
    bucket = undefined;
  }
  if (!bucket) {
    if (buckets.size >= LOGIN_RATE_LIMIT_MAX_KEYS) {
      for (const [k, b] of buckets) {
        if (nowMs >= b.resetAtMs && b.inflight === 0) buckets.delete(k);
      }
      while (buckets.size >= LOGIN_RATE_LIMIT_MAX_KEYS) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    bucket = { failures: 0, inflight: 0, resetAtMs: nowMs + LOGIN_RATE_LIMIT_WINDOW_MS };
    buckets.set(clientKey, bucket);
  }
  if (bucket.failures + bucket.inflight >= LOGIN_RATE_LIMIT_MAX_FAILURES) {
    return { allowed: false, retryAfterSeconds: Math.ceil(Math.max(1000, bucket.resetAtMs - nowMs) / 1000) };
  }
  bucket.inflight += 1;
  let settled = false;
  const active = bucket;
  return {
    allowed: true,
    complete(authenticated: boolean) {
      if (settled) return;
      settled = true;
      active.inflight = Math.max(0, active.inflight - 1);
      if (authenticated) {
        active.failures = 0;
        if (active.inflight === 0) buckets.delete(clientKey);
      } else {
        active.failures += 1;
      }
    },
  };
}

export function resetLoginRateLimiter(): void {
  buckets.clear();
}
