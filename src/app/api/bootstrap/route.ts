import { NextResponse } from "next/server";
import { requireOwnerAuth } from "../../../server/auth/request";
import { getDb } from "../../../server/db/client";
import { getBootstrapState } from "../../../server/db/queries";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const db = await getDb();
  const payload = await getBootstrapState(db);
  return NextResponse.json(payload);
}
