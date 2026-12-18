import { NextResponse } from "next/server";
import { clearSessionCookie, requireOwnerAuth } from "../../../../server/auth/request";

export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const response = NextResponse.json({ authenticated: false });
  clearSessionCookie(response, request);
  return response;
}
