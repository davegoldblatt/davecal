import { NextResponse } from "next/server";
import { requireOwnerAuth } from "../../../../server/auth/request";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  return NextResponse.json({
    authenticated: true,
    authMethod: guard.auth.method,
    expiresAt: guard.auth.session
      ? new Date(guard.auth.session.exp * 1000).toISOString()
      : null,
  });
}
