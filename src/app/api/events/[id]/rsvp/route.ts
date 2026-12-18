import { NextResponse } from "next/server";
import { z } from "zod";
import { requireOwnerAuth } from "../../../../../server/auth/request";
import { getDb } from "../../../../../server/db/client";
import { rsvpCalendarEvent, WritebackError } from "../../../../../server/writeback";

const RsvpEventSchema = z.object({
  accountId: z.string().trim().min(1),
  responseStatus: z.enum(["accepted", "declined", "tentative"]),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const { id } = await context.params;
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = RsvpEventSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid RSVP payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const db = await getDb();
  try {
    const result = await rsvpCalendarEvent(db, id, parsed.data, {
      expectedEtag: request.headers.get("if-match"),
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof WritebackError) {
      return NextResponse.json(
        {
          error: err.message,
          code: err.code,
          ...(err.currentEvent ? { currentEvent: err.currentEvent } : {}),
        },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
