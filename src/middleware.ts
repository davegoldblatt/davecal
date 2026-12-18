import { NextRequest, NextResponse } from "next/server";
import { getValidOwnerSecret } from "./server/auth/config";
import { isTrustedBrowserOrigin } from "./server/auth/origin";
import {
  OAUTH_STATE_COOKIE_NAME,
  parseBearerToken,
  readCookieFromHeader,
  SESSION_COOKIE_NAME,
  verifySecretConstantTime,
  verifySessionToken,
} from "./server/auth/token";

const PUBLIC_PATHS = new Set(["/login", "/api/auth/login", "/api/health"]);
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function buildClearedOAuthCookieResponse(
  request: NextRequest,
  response: NextResponse,
): NextResponse {
  const isHttps =
    process.env.VERCEL === "1" ||
    request.nextUrl.protocol === "https:" ||
    request.headers.get("x-forwarded-proto") === "https";
  response.cookies.set(OAUTH_STATE_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 0,
  });
  return response;
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname, search } = request.nextUrl;

  if (PUBLIC_PATHS.has(pathname)) {
    return NextResponse.next();
  }

  if (pathname === "/api/auth/desktop-handoff" && request.method.toUpperCase() === "GET") {
    return NextResponse.next();
  }

  if (pathname === "/api/sync/cron") {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (!cronSecret) {
      return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
    }
    const bearer = parseBearerToken(request.headers.get("authorization"));
    if (!bearer.present || !bearer.token || !(await verifySecretConstantTime(bearer.token, cronSecret))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.next();
  }

  const ownerConfig = getValidOwnerSecret();
  const isApi = pathname.startsWith("/api/");
  const isOAuthCallback = pathname === "/api/accounts/oauth/callback";
  const isOAuthEndpoint =
    pathname === "/api/accounts/oauth/start" || pathname === "/api/accounts/oauth/callback";

  if (!ownerConfig.ok) {
    if (isApi) {
      const res = NextResponse.json({ error: ownerConfig.error }, { status: 503 });
      return isOAuthCallback ? buildClearedOAuthCookieResponse(request, res) : res;
    }
    const loginUrl = new URL("/login", request.url);
    return NextResponse.redirect(loginUrl);
  }
  const ownerSecret = ownerConfig.secret;

  const bearer = parseBearerToken(request.headers.get("authorization"));
  if (bearer.present) {
    if (!bearer.token || !(await verifySecretConstantTime(bearer.token, ownerSecret))) {
      const res = isApi
        ? NextResponse.json({ error: "Invalid authorization token" }, { status: 401 })
        : NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(pathname + search)}`, request.url));
      return isOAuthCallback ? buildClearedOAuthCookieResponse(request, res) : res;
    }
    if (isOAuthEndpoint) {
      const res = NextResponse.json(
        { error: "Browser session cookie is required for interactive OAuth" },
        { status: 401 },
      );
      return isOAuthCallback ? buildClearedOAuthCookieResponse(request, res) : res;
    }
    return NextResponse.next();
  }

  const cookieValue = readCookieFromHeader(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  const session = await verifySessionToken(cookieValue, ownerSecret);
  if (!session) {
    if (isApi) {
      const res = NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      return isOAuthCallback ? buildClearedOAuthCookieResponse(request, res) : res;
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `${pathname}${search}`);
    return NextResponse.redirect(loginUrl);
  }

  if (isApi && MUTATING_METHODS.has(request.method.toUpperCase())) {
    if (!isTrustedBrowserOrigin(request.headers.get("origin"), request.url, request.headers)) {
      return NextResponse.json({ error: "Forbidden origin" }, { status: 403 });
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
