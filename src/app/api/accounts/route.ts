import { NextResponse } from "next/server";
import { requireOwnerAuth } from "../../../server/auth/request";
import { getDb } from "../../../server/db/client";
import { listAccounts, listCalendars } from "../../../server/db/queries";

export async function GET(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const db = await getDb();
  const [accounts, calendars] = await Promise.all([listAccounts(db), listCalendars(db)]);
  return NextResponse.json({ accounts, calendars });
}
