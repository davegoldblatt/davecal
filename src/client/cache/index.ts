export {
  DAVECAL_IDB_NAME,
  DAVECAL_IDB_VERSION,
  createIdbPersistence,
  type CacheMetaRecord,
  type CachePersistence,
  type ConfirmedRecordChanges,
  type CreateIdbPersistenceOptions,
  type DavecalCacheDbSchema,
  type PersistedCacheSnapshot,
} from "./idbCache";

export {
  CalendarCacheStore,
  calendarCacheStore,
  compareChangeSeq,
  createCalendarCacheStore,
  type AccountPatchServerResult,
  type CalendarCacheFetcher,
  type CalendarCacheSnapshot,
  type CreateCalendarCacheStoreOptions,
  type OptimisticMutationHandle,
} from "./calendarStore";

export {
  applyOptimisticAccountPatch,
  applyOptimisticEventDelete,
  applyOptimisticEventUpsert,
  useCalendarCache,
  type UseCalendarCacheOptions,
  type UseCalendarCacheResult,
} from "./useCalendarCache";
