import { NextResponse } from "next/server";
import { requireOwnerAuth } from "../../../server/auth/request";
import { getDb } from "../../../server/db/client";
import { getDeltasState } from "../../../server/db/queries";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const since = new URL(request.url).searchParams.get("since") ?? "0";
  if (!/^\d+$/.test(since)) {
    return NextResponse.json(
      { error: "Query parameter 'since' must be a non-negative integer cursor" },
      { status: 400 },
    );
  }

  const db = await getDb();
  const payload = await getDeltasState(db, since);
  return NextResponse.json(payload);
}
