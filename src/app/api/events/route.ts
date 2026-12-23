import { NextResponse } from "next/server";
import { z } from "zod";
import { requireOwnerAuth } from "../../../server/auth/request";
import { getDb } from "../../../server/db/client";
import { createCalendarEvent, WritebackError } from "../../../server/writeback";

const CreateEventSchema = z
  .object({
    accountId: z.string().trim().min(1),
    subCalendarId: z.string().trim().min(1).optional(),
    title: z.string().trim().min(1).max(1024),
    startIso: z.string().trim().min(1),
    endIso: z.string().trim().min(1),
    isAllDay: z.boolean().optional(),
    timeZone: z.string().trim().min(1).optional(),
    location: z.string().max(1024).optional(),
    description: z.string().max(32_000).optional(),
    attendeeEmails: z.array(z.string().trim().email()).max(200).optional(),
    createMeetLink: z.boolean().optional(),
    videoCallMode: z.enum(["none", "google_meet", "custom_url"]).optional(),
    customConferenceUrl: z.string().trim().max(2048).optional(),
  })
  .refine(
    (val) =>
      val.videoCallMode !== "custom_url" ||
      Boolean(val.customConferenceUrl && val.customConferenceUrl.trim().length > 0),
    {
      message: "customConferenceUrl is required when videoCallMode is 'custom_url'",
      path: ["customConferenceUrl"],
    },
  );

function toErrorResponse(err: unknown): NextResponse {
  if (err instanceof WritebackError) {
    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        ...(err.currentEvent ? { currentEvent: err.currentEvent } : {}),
        ...(err.masterRestored !== undefined ? { masterRestored: err.masterRestored } : {}),
      },
      { status: err.status },
    );
  }
  const message = err instanceof Error ? err.message : "Internal server error";
  return NextResponse.json({ error: message }, { status: 500 });
}

export async function POST(request: Request): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = CreateEventSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid create event payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const idempotencyKey = request.headers.get("idempotency-key");
  const db = await getDb();

  try {
    const result = await createCalendarEvent(db, parsed.data, { idempotencyKey });
    return NextResponse.json(
      { event: result.event, replayed: result.replayed },
      { status: result.replayed ? 200 : 201 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
