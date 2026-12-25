import type {
  AccountRecord,
  CalendarEventRecord,
  CreateEventRequest,
  PatchAccountRequest,
  RsvpEventRequest,
  SubCalendarRecord,
  UpdateEventRequest,
} from "@/types/calendar";
import {
  CloudAuthRejectedError,
  CloudConnectionError,
  type CloudFetchLike,
  listCloudAccounts,
  patchCloudAccount,
  requestCloudJson,
} from "../auth/cloudConnection";
import type {
  ConnectionController,
  ConnectionControllerState,
  ConnectionScope,
} from "../storage/connectionController";
import { WritebackError } from "./errors";

export interface CloudSyncAccountSummary {
  accountId: string;
  status: string;
  error?: string;
}

export interface CloudTriggerSyncResult {
  ok: boolean;
  results: CloudSyncAccountSummary[];
  syncedAt: string;
}

export interface CloudMutationOptions {
  idempotencyKey?: string | null;
  expectedEtag?: string | null;
  timeoutMs?: number;
}

export class CloudCalendarRepository {
  private readonly controller: ConnectionController;
  private readonly fetchOverride?: CloudFetchLike;
  private readonly defaultTimeoutMs?: number;

  constructor(params: {
    controller: ConnectionController;
    fetchImpl?: CloudFetchLike;
    timeoutMs?: number;
  }) {
    this.controller = params.controller;
    this.fetchOverride = params.fetchImpl;
    this.defaultTimeoutMs = params.timeoutMs;
  }

  private getEffectiveFetch(): CloudFetchLike | undefined {
    return this.fetchOverride ?? this.controller.getFetchImpl();
  }

  private requireCloudScope(): {
    scope: ConnectionScope;
    origin: string;
  } {
    const scope = this.controller.getActiveScope();
    if (!scope || scope.target.mode !== "cloud") {
      throw new Error("Cloud repository operation requires an active Cloud connection.");
    }
    return {
      scope,
      origin: scope.target.origin,
    };
  }

  private async resolveOwnerSecretOrInvalidate(
    scope: ConnectionScope,
    origin: string,
  ): Promise<string> {
    const stored = await this.controller.vault.getCloudOwnerSecret(origin);
    if (!stored) {
      if (scope.isCurrentConnection()) {
        this.controller.bumpCloudResetEpoch();
        await scope.db.invalidateCloudSnapshot("missing_cloud_secret");
        await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
      }
      throw new CloudConnectionError("Cloud Owner Secret is missing on this device.");
    }
    return stored.ownerSecret;
  }

  private async handleCloudError(
    scope: ConnectionScope,
    err: unknown,
    expectedMinValidSeq?: string,
  ): Promise<never> {
    if (err instanceof CloudAuthRejectedError) {
      await this.controller.invalidateActiveCloudForAuthRejection(scope.connectionEpoch);
      throw err;
    }
    if (err instanceof WritebackError && err.status === 409 && err.currentEvent) {
      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          upsertEvents: [err.currentEvent],
          expectedMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch).catch(() => {});
          void this.controller
            .syncActiveCloudConnection({
              forceBootstrap: true,
              allowCursorRegression: true,
              isResetRecovery: true,
            })
            .catch(() => {});
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
        }
      }
      throw err;
    }
    throw err;
  }

  private scheduleBackgroundDeltaCatchup(
    scope: ConnectionScope,
    options?: { forceBootstrap?: boolean },
  ): void {
    if (!scope.isCurrentCloudTimeline()) {
      return;
    }
    void this.controller
      .syncActiveCloudConnection(
        options?.forceBootstrap ? { forceBootstrap: true } : undefined,
      )
      .catch(() => {
        // Never convert an already-confirmed Cloud mutation into an error on trailing catchup failure.
      });
  }

  /**
   * Synchronizes the Cloud connection:
   * - Optionally triggers `POST /api/sync` on the Cloud server (where per-account Google `partial_error`
   *   returns HTTP 200 and updates `account.syncError` via delta pull without invalidating the Cloud cache,
   *   whereas HTTP 401 Owner Secret rejection immediately invalidates and wipes the Cloud SQLite cache).
   * - Then pulls `/api/deltas?since=` (or `/api/bootstrap` on `resetRequired` / uninitialized / regressed cursor).
   */
  async syncNow(options?: {
    triggerServerSync?: boolean;
    accountId?: string;
    forceBootstrap?: boolean;
  }): Promise<{
    state: ConnectionControllerState;
    serverSync: CloudTriggerSyncResult | null;
  }> {
    const { scope, origin } = this.requireCloudScope();
    let serverSync: CloudTriggerSyncResult | null = null;

    if (options?.triggerServerSync) {
      const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
      try {
        const raw = await requestCloudJson<{
          ok?: unknown;
          results?: unknown;
          syncedAt?: unknown;
        }>({
          origin,
          path: "/api/sync",
          ownerSecret,
          method: "POST",
          body: options.accountId ? { accountId: options.accountId } : undefined,
          fetchImpl: this.getEffectiveFetch(),
          timeoutMs: this.defaultTimeoutMs,
        });
        const results: CloudSyncAccountSummary[] = Array.isArray(raw.results)
          ? raw.results
              .filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item) && typeof item === "object",
              )
              .map((item) => ({
                accountId: typeof item.accountId === "string" ? item.accountId : "",
                status: typeof item.status === "string" ? item.status : "unknown",
                ...(typeof item.error === "string" ? { error: item.error } : {}),
              }))
              .filter((r) => r.accountId.length > 0)
          : [];
        serverSync = {
          ok: Boolean(raw.ok),
          results,
          syncedAt:
            typeof raw.syncedAt === "string" ? raw.syncedAt : new Date().toISOString(),
        };
      } catch (err) {
        return this.handleCloudError(scope, err);
      }
    }

    if (!scope.isCurrentConnection()) {
      return { state: this.controller.getState(), serverSync };
    }

    const state = await this.controller.syncActiveCloudConnection({
      forceBootstrap: options?.forceBootstrap,
    });
    return { state, serverSync };
  }

  async listAccounts(): Promise<{
    accounts: AccountRecord[];
    calendars: SubCalendarRecord[];
  }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    try {
      const fresh = await listCloudAccounts({
        origin,
        ownerSecret,
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: this.defaultTimeoutMs,
      });
      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          accounts: fresh.accounts,
          calendars: fresh.calendars,
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          if (applied.lostVisibility) {
            this.scheduleBackgroundDeltaCatchup(scope, { forceBootstrap: true });
          }
        }
      }
      return fresh;
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }

  async patchAccount(
    accountId: string,
    patch: PatchAccountRequest,
  ): Promise<{ account: AccountRecord; calendars: SubCalendarRecord[] }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    try {
      const result = await patchCloudAccount({
        origin,
        ownerSecret,
        accountId,
        patch,
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: this.defaultTimeoutMs,
      });
      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          accounts: [result.account],
          calendars: result.calendars,
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          this.scheduleBackgroundDeltaCatchup(
            scope,
            applied.lostVisibility ? { forceBootstrap: true } : undefined,
          );
        }
      }
      return result;
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }

  async createEvent(
    request: CreateEventRequest,
    options: CloudMutationOptions = {},
  ): Promise<{ event: CalendarEventRecord; replayed: boolean }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    try {
      const raw = await requestCloudJson<{
        event?: unknown;
        replayed?: unknown;
      }>({
        origin,
        path: "/api/events",
        ownerSecret,
        method: "POST",
        headers: {
          ...(options.idempotencyKey?.trim()
            ? { "idempotency-key": options.idempotencyKey.trim() }
            : {}),
        },
        body: request as unknown as Record<string, unknown>,
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      });

      if (!raw.event || typeof raw.event !== "object") {
        throw new CloudConnectionError("Cloud server returned an invalid event creation payload.");
      }
      const event = raw.event as CalendarEventRecord;
      const replayed = Boolean(raw.replayed);

      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          upsertEvents: [event],
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          this.scheduleBackgroundDeltaCatchup(scope);
        }
      }

      return { event, replayed };
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }

  async updateEvent(
    eventId: string,
    request: UpdateEventRequest,
    options: CloudMutationOptions = {},
  ): Promise<{
    event: CalendarEventRecord | null;
    updatedEvents: CalendarEventRecord[];
    deletedEventIds: string[];
    deletedChangeSeq?: string;
  }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    try {
      const raw = await requestCloudJson<{
        event?: unknown;
        updatedEvents?: unknown;
        deletedEventIds?: unknown;
        deletedChangeSeq?: unknown;
      }>({
        origin,
        path: `/api/events/${encodeURIComponent(eventId)}`,
        ownerSecret,
        method: "PATCH",
        headers: {
          "x-davecal-disable-fuzzy-duplicates": "1",
          ...(options.expectedEtag ? { "if-match": options.expectedEtag } : {}),
          ...(options.idempotencyKey?.trim()
            ? { "idempotency-key": options.idempotencyKey.trim() }
            : {}),
        },
        body: request as unknown as Record<string, unknown>,
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      });

      const event =
        raw.event && typeof raw.event === "object"
          ? (raw.event as CalendarEventRecord)
          : null;
      const updatedEvents = Array.isArray(raw.updatedEvents)
        ? (raw.updatedEvents as CalendarEventRecord[])
        : event
          ? [event]
          : [];
      const deletedEventIds = Array.isArray(raw.deletedEventIds)
        ? (raw.deletedEventIds as string[])
        : [];
      const deletedChangeSeq =
        typeof raw.deletedChangeSeq === "string" ? raw.deletedChangeSeq : undefined;

      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          upsertEvents: updatedEvents,
          deletedEventIds,
          deletedChangeSeq,
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          this.scheduleBackgroundDeltaCatchup(scope);
        }
      }

      return {
        event,
        updatedEvents,
        deletedEventIds,
        deletedChangeSeq,
      };
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }

  async deleteEvent(
    eventId: string,
    options: CloudMutationOptions & { scope?: "single" | "following" } = {},
  ): Promise<{ deletedEventIds: string[]; changeSeq: string }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    const deleteScope = options.scope ?? "single";
    try {
      const raw = await requestCloudJson<{
        deletedEventIds?: unknown;
        changeSeq?: unknown;
      }>({
        origin,
        path: `/api/events/${encodeURIComponent(eventId)}?scope=${encodeURIComponent(deleteScope)}`,
        ownerSecret,
        method: "DELETE",
        headers: {
          "x-davecal-disable-fuzzy-duplicates": "1",
          ...(options.expectedEtag ? { "if-match": options.expectedEtag } : {}),
        },
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      });

      const deletedEventIds = Array.isArray(raw.deletedEventIds)
        ? (raw.deletedEventIds as string[])
        : [eventId];
      const changeSeq =
        typeof raw.changeSeq === "string" && /^\d+$/.test(raw.changeSeq)
          ? raw.changeSeq
          : "0";

      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          deletedEventIds,
          deletedChangeSeq: changeSeq,
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          this.scheduleBackgroundDeltaCatchup(scope);
        }
      }

      return { deletedEventIds, changeSeq };
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }

  async rsvpEvent(
    eventId: string,
    request: RsvpEventRequest,
    options: CloudMutationOptions = {},
  ): Promise<{ event: CalendarEventRecord }> {
    const { scope, origin } = this.requireCloudScope();
    const ownerSecret = await this.resolveOwnerSecretOrInvalidate(scope, origin);
    const startMinValidSeq = (await scope.db.getSyncMeta()).minValidSeq;
    try {
      const raw = await requestCloudJson<{ event?: unknown }>({
        origin,
        path: `/api/events/${encodeURIComponent(eventId)}/rsvp`,
        ownerSecret,
        method: "POST",
        headers: {
          ...(options.expectedEtag ? { "if-match": options.expectedEtag } : {}),
        },
        body: request as unknown as Record<string, unknown>,
        fetchImpl: this.getEffectiveFetch(),
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      });

      if (!raw.event || typeof raw.event !== "object") {
        throw new CloudConnectionError("Cloud server returned an invalid RSVP payload.");
      }
      const event = raw.event as CalendarEventRecord;

      if (scope.isCurrentCloudTimeline()) {
        this.controller.bumpSnapshotGeneration();
        const applied = await scope.db.applyCloudConfirmedChanges({
          upsertEvents: [event],
          expectedMinValidSeq: startMinValidSeq,
        });
        if (applied.resetRequired) {
          this.controller.bumpCloudResetEpoch();
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          await this.controller.syncActiveCloudConnection({
            forceBootstrap: true,
            allowCursorRegression: true,
            isResetRecovery: true,
          });
        } else if (applied.applied) {
          await this.controller.refreshActiveSnapshot(scope.connectionEpoch);
          this.scheduleBackgroundDeltaCatchup(scope);
        }
      }

      return { event };
    } catch (err) {
      return this.handleCloudError(scope, err, startMinValidSeq);
    }
  }
}
