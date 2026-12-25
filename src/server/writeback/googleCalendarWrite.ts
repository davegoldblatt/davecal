import type { DbClient } from "../db/client";
import { GoogleApiError } from "../google/calendar-api";
import {
  clearCachedGoogleAccessToken,
  getValidGoogleAccessToken,
} from "../google/oauth";

export {
  deleteGoogleEvent,
  fetchGoogleEventById,
  insertGoogleEvent,
  listGoogleEventInstances,
  patchGoogleEvent,
  type GoogleConferencePayload,
  type GoogleEventWithRecurrence,
  type GoogleEventWritePayload,
  type GoogleEventsListResult,
} from "../google/calendar-write-api";

export interface GoogleWriteContext {
  db: DbClient;
  accountId: string;
  fetchFn?: typeof fetch;
  envelopeKey?: string;
  clientId?: string;
  clientSecret?: string;
}

declare global {
  var __davecalWritebackFetch: typeof fetch | undefined;
}

export function resolveWritebackFetch(override?: typeof fetch): typeof fetch {
  return override ?? globalThis.__davecalWritebackFetch ?? fetch;
}

export async function withAccountGoogleToken<T>(
  ctx: GoogleWriteContext,
  operation: (accessToken: string, fetchFn: typeof fetch) => Promise<T>,
): Promise<T> {
  const fetchFn = resolveWritebackFetch(ctx.fetchFn);
  let accessToken = await getValidGoogleAccessToken(ctx.db, ctx.accountId, {
    fetchFn,
    envelopeKey: ctx.envelopeKey,
    clientId: ctx.clientId,
    clientSecret: ctx.clientSecret,
  });

  try {
    return await operation(accessToken, fetchFn);
  } catch (err) {
    if (err instanceof GoogleApiError && err.status === 401) {
      clearCachedGoogleAccessToken(ctx.accountId);
      accessToken = await getValidGoogleAccessToken(ctx.db, ctx.accountId, {
        forceRefresh: true,
        fetchFn,
        envelopeKey: ctx.envelopeKey,
        clientId: ctx.clientId,
        clientSecret: ctx.clientSecret,
      });
      return operation(accessToken, fetchFn);
    }
    throw err;
  }
}
