import { NextResponse } from "next/server";
import { z } from "zod";
import { requireOwnerAuth } from "../../../../server/auth/request";
import { getDb } from "../../../../server/db/client";
import {
  deleteAccountAndInvalidateClients,
  patchAccountSettings,
} from "../../../../server/db/queries";
import { clearCachedGoogleAccessToken } from "../../../../server/google/oauth";

const PatchAccountSchema = z.object({
  shortLabel: z.string().trim().min(1).max(32).optional(),
  colorHex: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  enabled: z.boolean().optional(),
  calendars: z
    .array(
      z.object({
        id: z.string().min(1),
        visible: z.boolean().optional(),
        muted: z.boolean().optional(),
      }),
    )
    .optional(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const guard = await requireOwnerAuth(request);
  if ("response" in guard) {
    return guard.response;
  }

  const { id } = await context.params;
  let bodyRaw: unknown;
  try {
    bodyRaw = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = PatchAccountSchema.safeParse(bodyRaw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid account patch payload", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const db = await getDb();
  const updated = await patchAccountSettings(db, id, parsed.data);
  if (!updated) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }
  return NextResponse.json(updated);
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
  const db = await getDb();
  const deleted = await deleteAccountAndInvalidateClients(db, id);
  if (!deleted) {
    return NextResponse.json({ error: "Account not found" }, { status: 404 });
  }

  clearCachedGoogleAccessToken(id);
  return NextResponse.json({ deleted: true, accountId: id });
}
