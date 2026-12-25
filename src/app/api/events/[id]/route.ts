import { NextResponse } from "next/server";
import { z } from "zod";
import { requireOwnerAuth } from "../../../../server/auth/request";
import { getDb } from "../../../../server/db/client";
import {
  deleteCalendarEvent,
  updateCalendarEvent,
  WritebackError,
} from "../../../../server/writeback";

const UpdateEventSchema = z
  .object({
    title: z.string().trim().min(1).max(1024).optional(),
    startIso: z.string().trim().min(1).optional(),
    endIso: z.string().trim().min(1).optional(),
    isAllDay: z.boolean().optional(),
    location: z.string().max(1024).optional(),
    description: z.string().max(32_000).optional(),
    attendeeEmails: z.array(z.string().trim().email()).max(200).optional(),
    videoCallMode: z.enum(["none", "google_meet", "custom_url"]).optional(),
    customConferenceUrl: z.string().trim().max(2048).optional(),
    scope: z.enum(["single", "following"]).optional(),
  })
  .refine(
    (val) =>
      val.title !== undefined ||
      val.startIso !== undefined ||
      val.endIso !== undefined ||
      val.isAllDay !== undefined ||
      val.location !== undefined ||
      val.description !== undefined ||
      val.attendeeEmails !== undefined ||
      val.videoCallMode !== undefined,
    { message: "At least one updatable field is required" },
  )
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

export async function PATCH(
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

  const parsed = UpdateEventSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid update event payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const disableFuzzyDuplicates =
    request.headers.get("x-davecal-disable-fuzzy-duplicates") === "1";
  const db = await getDb();
  try {
    const result = await updateCalendarEvent(db, id, parsed.data, {
      expectedEtag: request.headers.get("if-match"),
      idempotencyKey: request.headers.get("idempotency-key"),
      disableFuzzyDuplicatePropagation: disableFuzzyDuplicates,
    });
    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const { id } = await context.params;
  const rawScope = new URL(request.url).searchParams.get("scope");
  if (rawScope !== null && rawScope !== "single" && rawScope !== "following") {
    return NextResponse.json(
      { error: "Query parameter 'scope' must be 'single' or 'following'" },
      { status: 400 },
    );
  }

  const disableFuzzyDuplicates =
    request.headers.get("x-davecal-disable-fuzzy-duplicates") === "1";
  const db = await getDb();
  try {
    const result = await deleteCalendarEvent(db, id, {
      expectedEtag: request.headers.get("if-match"),
      scope: rawScope ?? "single",
      disableFuzzyDuplicatePropagation: disableFuzzyDuplicates,
    });
    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
