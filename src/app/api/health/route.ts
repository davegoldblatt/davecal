import { NextResponse } from "next/server";
import { getDb } from "../../../server/db/client";

export async function GET(): Promise<NextResponse> {
  try {
    const db = await getDb();
    await db.query("SELECT 1 AS ok");
    return NextResponse.json({
      ok: true,
      db: "ok",
      driver: db.driver,
      serverTimeIso: new Date().toISOString(),
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        db: "error",
        error: err instanceof Error ? err.message : "Database check failed",
      },
      { status: 503 },
    );
  }
}
