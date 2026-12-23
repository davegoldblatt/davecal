import { NextResponse } from "next/server";
import { getDb } from "../../../server/db/client";

const BUILD_ID = process.env.NEXT_PUBLIC_DAVECAL_BUILD_ID?.trim() || "dev";

export async function GET(): Promise<NextResponse> {
  try {
    const db = await getDb();
    await db.query("SELECT 1 AS ok");
    return NextResponse.json(
      {
        ok: true,
        db: "ok",
        driver: db.driver,
        buildId: BUILD_ID,
        serverTimeIso: new Date().toISOString(),
      },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      },
    );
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
