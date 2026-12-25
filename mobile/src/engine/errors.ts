import type { CalendarEventRecord } from "@/types/calendar";

export class AccountNotFoundError extends Error {
  constructor(readonly accountId: string) {
    super(`Account ${accountId} not found.`);
    this.name = "AccountNotFoundError";
  }
}

export type WritebackHttpStatus = 400 | 403 | 404 | 409 | 502;

export class WritebackError extends Error {
  readonly status: WritebackHttpStatus;
  readonly code: string;
  readonly currentEvent?: CalendarEventRecord;
  readonly masterRestored?: boolean;

  constructor(
    status: WritebackHttpStatus,
    code: string,
    message: string,
    extra?: {
      currentEvent?: CalendarEventRecord;
      masterRestored?: boolean;
    },
  ) {
    super(message);
    this.name = "WritebackError";
    this.status = status;
    this.code = code;
    this.currentEvent = extra?.currentEvent;
    this.masterRestored = extra?.masterRestored;
  }
}
