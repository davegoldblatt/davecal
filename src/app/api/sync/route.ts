import { NextResponse } from "next/server";
import { z } from "zod";
import { requireOwnerAuth } from "../../../server/auth/request";
import { getDb } from "../../../server/db/client";
import { AccountNotFoundError, syncAllAccounts } from "../../../server/sync/engine";

const SyncRequestSchema = z
  .object({
    accountId: z.string().min(1).optional(),
  })
  .optional();

export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  let accountId: string | undefined;
  const contentLength = request.headers.get("content-length");
  if (contentLength !== "0") {
    const rawText = await request.text();
    if (rawText.trim().length > 0) {
      let jsonBody: unknown;
      try {
        jsonBody = JSON.parse(rawText);
      } catch {
        return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
      }
      const parsed = SyncRequestSchema.safeParse(jsonBody);
      if (!parsed.success) {
        return NextResponse.json({ error: "Invalid sync parameters" }, { status: 400 });
      }
      accountId = parsed.data?.accountId;
    }
  }

  const db = await getDb();
  try {
    const results = await syncAllAccounts(db, { accountId });
    return NextResponse.json({
      ok: results.every((r) => r.status !== "partial_error"),
      results,
      syncedAt: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof AccountNotFoundError) {
      return NextResponse.json({ error: err.message }, { status: 404 });
    }
    throw err;
  }
}
