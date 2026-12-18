function addOriginIfValid(set: Set<string>, raw: string | undefined): void {
  if (!raw) return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  try {
    const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    set.add(new URL(candidate).origin);
  } catch {
    // Ignore malformed origin config entry.
  }
}

export function getTrustedOrigins(requestUrl: string): Set<string> {
  const origins = new Set<string>();

  const configured = process.env.DAVECAL_APP_ORIGIN;
  if (configured && configured.trim().length > 0) {
    for (const part of configured.split(",")) {
      addOriginIfValid(origins, part);
    }
    return origins;
  }

  if (process.env.VERCEL === "1") {
    addOriginIfValid(origins, process.env.VERCEL_URL);
    addOriginIfValid(origins, process.env.VERCEL_BRANCH_URL);
    addOriginIfValid(origins, process.env.VERCEL_PROJECT_PRODUCTION_URL);
    return origins;
  }

  origins.add("http://localhost:3141");
  origins.add("http://127.0.0.1:3141");

  try {
    const parsed = new URL(requestUrl);
    if (
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
    ) {
      origins.add(parsed.origin);
    }
  } catch {
    // Ignore invalid request URL.
  }

  return origins;
}

export function isTrustedBrowserOrigin(
  originHeader: string | null,
  requestUrl: string,
  headers?: Headers,
): boolean {
  if (!originHeader || originHeader === "null") {
    return false;
  }

  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(originHeader).origin;
  } catch {
    return false;
  }

  // Reject unvalidated x-forwarded-host spoofing outside Vercel or explicit DAVECAL_APP_ORIGIN.
  if (
    headers &&
    !process.env.DAVECAL_APP_ORIGIN &&
    process.env.VERCEL !== "1"
  ) {
    const fwdHost = headers.get("x-forwarded-host");
    if (fwdHost && !/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(fwdHost.trim())) {
      return false;
    }
  }

  const allowed = getTrustedOrigins(requestUrl);
  return allowed.has(normalizedOrigin);
}

export function resolveTrustedAppBaseUrl(requestUrl: string): string {
  const configured = process.env.DAVECAL_APP_ORIGIN?.split(",")[0]?.trim();
  if (configured) {
    return new URL(configured).origin;
  }
  if (process.env.VERCEL === "1") {
    const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL;
    if (host) {
      return new URL(host.includes("://") ? host : `https://${host}`).origin;
    }
  }
  const parsed = new URL(requestUrl);
  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
    return parsed.origin;
  }
  return "http://localhost:3141";
}
