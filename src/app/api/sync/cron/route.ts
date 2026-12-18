import { NextResponse } from "next/server";
import { requireCronAuth } from "../../../../server/auth/request";
import { getDb } from "../../../../server/db/client";
import { syncAllAccounts } from "../../../../server/sync/engine";

async function handleCronSync(request: Request): Promise<NextResponse> {
  const guard = await requireCronAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const db = await getDb();
  const results = await syncAllAccounts(db);
  return NextResponse.json({
    ok: results.every((r) => r.status !== "partial_error"),
    results,
    syncedAt: new Date().toISOString(),
  });
}

export async function GET(request: Request): Promise<NextResponse> {
  return handleCronSync(request);
}

export async function POST(request: Request): Promise<NextResponse> {
  return handleCronSync(request);
}
