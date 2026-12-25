import type * as ExpoSecureStore from "expo-secure-store";
import { computeOriginHash, STANDALONE_NAMESPACE } from "../storage/migrations";
import { sha256Hex } from "../storage/sha256";
import { AsyncMutex } from "../storage/sqliteDriver";

export const INSTALL_ID_SECURE_KEY = "davecal.install_id.v1";
export const CREDENTIAL_INDEX_SECURE_KEY = "davecal.credential_index.v1";

const VALID_SECURE_STORE_KEY_RE = /^[A-Za-z0-9._-]+$/;
const MAX_SECURE_STORE_KEY_LENGTH = 200;
const DEFAULT_AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 1;

export interface SecureStoreWriteOptions {
  keychainAccessible?: number;
}

export interface SecureStoreAdapter {
  readonly afterFirstUnlockThisDeviceOnly: number;
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string, options?: SecureStoreWriteOptions): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

export class KeychainUnavailableError extends Error {
  constructor(message: string, readonly causeError?: unknown) {
    super(message);
    this.name = "KeychainUnavailableError";
  }
}

export function assertValidSecureStoreKey(key: string): void {
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > MAX_SECURE_STORE_KEY_LENGTH ||
    !VALID_SECURE_STORE_KEY_RE.test(key)
  ) {
    throw new Error(
      `Invalid SecureStore key "${key}". Keys must be 1..200 chars matching [A-Za-z0-9._-] (never ":" or "/").`,
    );
  }
}

function createDefaultExpoSecureStoreAdapter(): SecureStoreAdapter {
  const mod = require("expo-secure-store") as typeof ExpoSecureStore;
  const accessible =
    typeof mod.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY === "number"
      ? mod.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY
      : DEFAULT_AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY;
  return {
    afterFirstUnlockThisDeviceOnly: accessible,
    getItemAsync(key: string): Promise<string | null> {
      assertValidSecureStoreKey(key);
      return mod.getItemAsync(key);
    },
    setItemAsync(key: string, value: string, options?: SecureStoreWriteOptions): Promise<void> {
      assertValidSecureStoreKey(key);
      return mod.setItemAsync(key, value, {
        keychainAccessible: options?.keychainAccessible ?? accessible,
      });
    },
    deleteItemAsync(key: string): Promise<void> {
      assertValidSecureStoreKey(key);
      return mod.deleteItemAsync(key);
    },
  };
}

export interface CredentialIndexEntry {
  key: string;
  kind: "google_oauth" | "cloud_owner_secret";
  namespace: string;
  accountId?: string;
  providerSub?: string;
  oauthClientId?: string;
  cloudOrigin?: string;
  updatedAt: string;
}

interface CredentialIndexPayload {
  v: 1;
  entries: Record<string, CredentialIndexEntry>;
}

interface InstallIdPayload {
  v: 1;
  installId: string;
  createdAt: string;
}

export interface StoredGoogleOAuthCredential {
  v: 1;
  provider: "google";
  namespace: string;
  accountId: string;
  providerSub: string;
  oauthClientId: string;
  refreshToken: string;
  scope: string;
  tokenVersion: number;
  updatedAt: string;
}

export interface StoredCloudOwnerSecret {
  v: 1;
  origin: string;
  ownerSecret: string;
  updatedAt: string;
}

export interface VaultReconcileResult {
  installId: string;
  reinstalled: boolean;
  purgedOrphanKeys: string[];
  missingCredentialAccountIds: string[];
}

export function buildGoogleCredentialKey(namespace: string, accountId: string): string {
  const safeNs = /^[A-Za-z0-9._-]+$/.test(namespace)
    ? namespace
    : `ns_${sha256Hex(namespace).slice(0, 24)}`;
  const safeAcct = /^[A-Za-z0-9_-]{1,64}$/.test(accountId)
    ? accountId
    : `id_${sha256Hex(accountId).slice(0, 32)}`;
  const key = `davecal.acct.${safeNs}.${safeAcct}.v1`;
  assertValidSecureStoreKey(key);
  return key;
}

export function buildCloudOwnerSecretKey(canonicalOrigin: string): string {
  const originHash = computeOriginHash(canonicalOrigin);
  const key = `davecal.cloud_secret.${originHash}.v1`;
  assertValidSecureStoreKey(key);
  return key;
}

export class KeychainVault {
  private readonly store: SecureStoreAdapter;
  private readonly indexMutex = new AsyncMutex();
  private readonly accountMutexes = new Map<string, AsyncMutex>();

  constructor(store?: SecureStoreAdapter) {
    this.store = store ?? createDefaultExpoSecureStoreAdapter();
  }

  private getAccountMutex(lockKey: string): AsyncMutex {
    let mutex = this.accountMutexes.get(lockKey);
    if (!mutex) {
      mutex = new AsyncMutex();
      this.accountMutexes.set(lockKey, mutex);
    }
    return mutex;
  }

  async withAccountLock<T>(namespace: string, accountId: string, fn: () => Promise<T>): Promise<T> {
    return this.getAccountMutex(`${namespace}::${accountId}`).runExclusive(fn);
  }

  private async readRawOrThrow(key: string): Promise<string | null> {
    assertValidSecureStoreKey(key);
    try {
      return await this.store.getItemAsync(key);
    } catch (err) {
      throw new KeychainUnavailableError(
        "iOS Keychain is temporarily unavailable or locked before first unlock.",
        err,
      );
    }
  }

  private async writeRawOrThrow(key: string, value: string): Promise<void> {
    assertValidSecureStoreKey(key);
    try {
      await this.store.setItemAsync(key, value, {
        keychainAccessible: this.store.afterFirstUnlockThisDeviceOnly,
      });
    } catch (err) {
      throw new KeychainUnavailableError("Failed writing credential to iOS Keychain.", err);
    }
  }

  private async deleteRawOrThrow(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    try {
      await this.store.deleteItemAsync(key);
    } catch (err) {
      throw new KeychainUnavailableError("Failed deleting credential from iOS Keychain.", err);
    }
  }

  private async loadIndexLocked(): Promise<CredentialIndexPayload> {
    const raw = await this.readRawOrThrow(CREDENTIAL_INDEX_SECURE_KEY);
    if (raw === null) {
      return { v: 1, entries: {} };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new KeychainUnavailableError("Keychain credential index JSON is unreadable.", err);
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      (parsed as { v?: unknown }).v !== 1 ||
      typeof (parsed as { entries?: unknown }).entries !== "object" ||
      (parsed as { entries?: unknown }).entries === null ||
      Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      throw new KeychainUnavailableError("Keychain credential index has an unexpected version.");
    }
    const entriesCopy: Record<string, CredentialIndexEntry> = {};
    for (const [k, v] of Object.entries(
      (parsed as { entries: Record<string, CredentialIndexEntry> }).entries,
    )) {
      if (v && typeof v === "object" && typeof v.key === "string") {
        assertValidSecureStoreKey(k);
        entriesCopy[k] = { ...v };
      }
    }
    return { v: 1, entries: entriesCopy };
  }

  private async saveIndexLocked(index: CredentialIndexPayload): Promise<void> {
    await this.writeRawOrThrow(CREDENTIAL_INDEX_SECURE_KEY, JSON.stringify(index));
  }

  async listIndexedEntries(): Promise<CredentialIndexEntry[]> {
    return this.indexMutex.runExclusive(async () => {
      const index = await this.loadIndexLocked();
      return Object.values(index.entries);
    });
  }

  private async writeIndexedSecret(
    entry: CredentialIndexEntry,
    secretPayloadJson: string,
  ): Promise<void> {
    assertValidSecureStoreKey(entry.key);
    // Record entry in index BEFORE writing the secret so an interrupted write remains discoverable.
    await this.indexMutex.runExclusive(async () => {
      const index = await this.loadIndexLocked();
      index.entries[entry.key] = entry;
      await this.saveIndexLocked(index);
    });
    await this.writeRawOrThrow(entry.key, secretPayloadJson);
  }

  private async deleteIndexedSecretByKey(key: string): Promise<void> {
    assertValidSecureStoreKey(key);
    // Delete the secret BEFORE pruning its index entry so an interrupted delete never leaves an orphan.
    await this.deleteRawOrThrow(key);
    await this.indexMutex.runExclusive(async () => {
      const index = await this.loadIndexLocked();
      if (key in index.entries) {
        delete index.entries[key];
        await this.saveIndexLocked(index);
      }
    });
  }

  private async readGoogleCredentialUnlocked(
    namespace: string,
    accountId: string,
  ): Promise<StoredGoogleOAuthCredential | null> {
    const key = buildGoogleCredentialKey(namespace, accountId);
    const raw = await this.readRawOrThrow(key);
    if (raw === null) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const candidate = parsed as Partial<StoredGoogleOAuthCredential>;
    if (
      candidate.v !== 1 ||
      candidate.provider !== "google" ||
      typeof candidate.refreshToken !== "string" ||
      candidate.refreshToken.length === 0 ||
      typeof candidate.oauthClientId !== "string" ||
      candidate.oauthClientId.length === 0 ||
      typeof candidate.providerSub !== "string" ||
      typeof candidate.tokenVersion !== "number" ||
      !Number.isInteger(candidate.tokenVersion) ||
      candidate.tokenVersion < 1
    ) {
      return null;
    }
    return {
      v: 1,
      provider: "google",
      namespace: typeof candidate.namespace === "string" ? candidate.namespace : namespace,
      accountId: typeof candidate.accountId === "string" ? candidate.accountId : accountId,
      providerSub: candidate.providerSub,
      oauthClientId: candidate.oauthClientId,
      refreshToken: candidate.refreshToken,
      scope: typeof candidate.scope === "string" ? candidate.scope : "",
      tokenVersion: candidate.tokenVersion,
      updatedAt:
        typeof candidate.updatedAt === "string" ? candidate.updatedAt : new Date().toISOString(),
    };
  }

  async getGoogleCredential(
    namespace: string,
    accountId: string,
  ): Promise<StoredGoogleOAuthCredential | null> {
    return this.withAccountLock(namespace, accountId, () =>
      this.readGoogleCredentialUnlocked(namespace, accountId),
    );
  }

  async saveGoogleCredential(params: {
    namespace?: string;
    accountId: string;
    providerSub: string;
    oauthClientId: string;
    refreshToken?: string | null;
    scope?: string;
    nowIso?: string;
  }): Promise<StoredGoogleOAuthCredential> {
    const namespace = params.namespace ?? STANDALONE_NAMESPACE;
    return this.withAccountLock(namespace, params.accountId, async () => {
      const existing = await this.readGoogleCredentialUnlocked(namespace, params.accountId);
      const effectiveRefreshToken = params.refreshToken ?? existing?.refreshToken ?? null;
      if (!effectiveRefreshToken) {
        throw new Error(`Cannot save Google credential for ${params.accountId} without refreshToken`);
      }
      const nextTokenVersion = existing ? existing.tokenVersion + 1 : 1;
      const nowIso = params.nowIso ?? new Date().toISOString();
      const effectiveScope =
        params.scope && params.scope.trim().length > 0
          ? params.scope.trim()
          : (existing?.scope ?? "");

      const record: StoredGoogleOAuthCredential = {
        v: 1,
        provider: "google",
        namespace,
        accountId: params.accountId,
        providerSub: params.providerSub,
        oauthClientId: params.oauthClientId,
        refreshToken: effectiveRefreshToken,
        scope: effectiveScope,
        tokenVersion: nextTokenVersion,
        updatedAt: nowIso,
      };
      const key = buildGoogleCredentialKey(namespace, params.accountId);
      await this.writeIndexedSecret(
        {
          key,
          kind: "google_oauth",
          namespace,
          accountId: params.accountId,
          providerSub: params.providerSub,
          oauthClientId: params.oauthClientId,
          updatedAt: nowIso,
        },
        JSON.stringify(record),
      );
      return record;
    });
  }

  async rotateGoogleRefreshTokenCas(params: {
    namespace?: string;
    accountId: string;
    expectedTokenVersion: number;
    newRefreshToken: string;
    scope?: string;
    nowIso?: string;
  }): Promise<{ rotated: boolean; credential: StoredGoogleOAuthCredential | null }> {
    const namespace = params.namespace ?? STANDALONE_NAMESPACE;
    return this.withAccountLock(namespace, params.accountId, async () => {
      const current = await this.readGoogleCredentialUnlocked(namespace, params.accountId);
      if (!current) {
        return { rotated: false, credential: null };
      }
      if (current.tokenVersion !== params.expectedTokenVersion) {
        return { rotated: false, credential: current };
      }
      if (current.refreshToken === params.newRefreshToken) {
        return { rotated: false, credential: current };
      }
      const nowIso = params.nowIso ?? new Date().toISOString();
      const updated: StoredGoogleOAuthCredential = {
        ...current,
        refreshToken: params.newRefreshToken,
        scope:
          params.scope && params.scope.trim().length > 0 ? params.scope.trim() : current.scope,
        tokenVersion: current.tokenVersion + 1,
        updatedAt: nowIso,
      };
      const key = buildGoogleCredentialKey(namespace, params.accountId);
      await this.writeIndexedSecret(
        {
          key,
          kind: "google_oauth",
          namespace,
          accountId: params.accountId,
          providerSub: updated.providerSub,
          oauthClientId: updated.oauthClientId,
          updatedAt: nowIso,
        },
        JSON.stringify(updated),
      );
      return { rotated: true, credential: updated };
    });
  }

  async restoreGoogleCredentialSnapshot(
    record: StoredGoogleOAuthCredential,
  ): Promise<void> {
    return this.withAccountLock(record.namespace, record.accountId, async () => {
      const key = buildGoogleCredentialKey(record.namespace, record.accountId);
      await this.writeIndexedSecret(
        {
          key,
          kind: "google_oauth",
          namespace: record.namespace,
          accountId: record.accountId,
          providerSub: record.providerSub,
          oauthClientId: record.oauthClientId,
          updatedAt: record.updatedAt,
        },
        JSON.stringify(record),
      );
    });
  }

  async deleteGoogleCredential(namespace: string, accountId: string): Promise<void> {
    return this.withAccountLock(namespace, accountId, async () => {
      const key = buildGoogleCredentialKey(namespace, accountId);
      await this.deleteIndexedSecretByKey(key);
    });
  }

  async getCloudOwnerSecret(canonicalOrigin: string): Promise<StoredCloudOwnerSecret | null> {
    const key = buildCloudOwnerSecretKey(canonicalOrigin);
    return this.getAccountMutex(`cloud::${key}`).runExclusive(async () => {
      const raw = await this.readRawOrThrow(key);
      if (raw === null) {
        return null;
      }
      try {
        const parsed = JSON.parse(raw) as Partial<StoredCloudOwnerSecret>;
        if (
          parsed &&
          parsed.v === 1 &&
          typeof parsed.origin === "string" &&
          typeof parsed.ownerSecret === "string" &&
          parsed.ownerSecret.length > 0
        ) {
          return {
            v: 1,
            origin: parsed.origin,
            ownerSecret: parsed.ownerSecret,
            updatedAt:
              typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
          };
        }
      } catch {
        // Treat malformed secret entry as missing.
      }
      return null;
    });
  }

  async saveCloudOwnerSecret(
    canonicalOrigin: string,
    ownerSecret: string,
    nowIso = new Date().toISOString(),
  ): Promise<StoredCloudOwnerSecret> {
    const key = buildCloudOwnerSecretKey(canonicalOrigin);
    const originHash = computeOriginHash(canonicalOrigin);
    const namespace = `cloud_${originHash}`;
    return this.getAccountMutex(`cloud::${key}`).runExclusive(async () => {
      const record: StoredCloudOwnerSecret = {
        v: 1,
        origin: canonicalOrigin,
        ownerSecret,
        updatedAt: nowIso,
      };
      await this.writeIndexedSecret(
        {
          key,
          kind: "cloud_owner_secret",
          namespace,
          cloudOrigin: canonicalOrigin,
          updatedAt: nowIso,
        },
        JSON.stringify(record),
      );
      return record;
    });
  }

  async deleteCloudOwnerSecret(canonicalOrigin: string): Promise<void> {
    const key = buildCloudOwnerSecretKey(canonicalOrigin);
    return this.getAccountMutex(`cloud::${key}`).runExclusive(async () => {
      await this.deleteIndexedSecretByKey(key);
    });
  }

  async reconcileVaultOnStartup(params: {
    localInstallId: string | null;
    persistLocalInstallId: (installId: string) => Promise<void>;
    generateInstallId: () => Promise<string> | string;
    activeNamespace?: string | null;
    activeStandaloneAccountIds?: readonly string[];
  }): Promise<VaultReconcileResult> {
    // Probe both well-known Keychain markers first; throws KeychainUnavailableError without mutation if locked.
    const { keychainInstallId, snapshotEntries } = await this.indexMutex.runExclusive(async () => {
      const rawInstall = await this.readRawOrThrow(INSTALL_ID_SECURE_KEY);
      let parsedInstallId: string | null = null;
      if (rawInstall !== null) {
        try {
          const parsed = JSON.parse(rawInstall) as Partial<InstallIdPayload>;
          if (parsed && parsed.v === 1 && typeof parsed.installId === "string" && parsed.installId) {
            parsedInstallId = parsed.installId;
          }
        } catch (err) {
          throw new KeychainUnavailableError("Keychain installation marker is unreadable.", err);
        }
      }
      const index = await this.loadIndexLocked();
      return {
        keychainInstallId: parsedInstallId,
        snapshotEntries: Object.values(index.entries),
      };
    });

    const purgedOrphanKeys: string[] = [];

    // Fresh install or post-uninstall reinstall: SQLite container was wiped (localInstallId === null)
    // or disagrees with Keychain's surviving installation marker.
    if (params.localInstallId === null || params.localInstallId !== keychainInstallId) {
      const hadPriorKeychainState =
        params.localInstallId === null &&
        (keychainInstallId !== null || snapshotEntries.length > 0);

      if (params.localInstallId === null) {
        for (const entry of snapshotEntries) {
          await this.deleteRawOrThrow(entry.key);
          purgedOrphanKeys.push(entry.key);
        }
        await this.indexMutex.runExclusive(async () => {
          await this.saveIndexLocked({ v: 1, entries: {} });
        });
      }

      const nextInstallId =
        params.localInstallId !== null
          ? params.localInstallId
          : await params.generateInstallId();
      const installPayload: InstallIdPayload = {
        v: 1,
        installId: nextInstallId,
        createdAt: new Date().toISOString(),
      };
      await this.indexMutex.runExclusive(async () => {
        await this.writeRawOrThrow(INSTALL_ID_SECURE_KEY, JSON.stringify(installPayload));
      });
      await params.persistLocalInstallId(nextInstallId);

      return {
        installId: nextInstallId,
        reinstalled: hadPriorKeychainState,
        purgedOrphanKeys,
        missingCredentialAccountIds: [],
      };
    }

    // Same installation: prune dangling index entries and orphaned credentials for the active namespace.
    const activeSet = params.activeStandaloneAccountIds
      ? new Set(params.activeStandaloneAccountIds)
      : null;

    for (const entry of snapshotEntries) {
      const rawValue = await this.readRawOrThrow(entry.key);
      if (rawValue === null) {
        // Interrupted write recorded index entry before secret landed; clean dangling pointer.
        await this.indexMutex.runExclusive(async () => {
          const live = await this.loadIndexLocked();
          delete live.entries[entry.key];
          await this.saveIndexLocked(live);
        });
        continue;
      }

      if (
        entry.kind === "google_oauth" &&
        params.activeNamespace === STANDALONE_NAMESPACE &&
        entry.namespace === STANDALONE_NAMESPACE &&
        activeSet !== null &&
        entry.accountId &&
        !activeSet.has(entry.accountId)
      ) {
        await this.deleteGoogleCredential(entry.namespace, entry.accountId);
        purgedOrphanKeys.push(entry.key);
      }
    }

    const missingCredentialAccountIds: string[] = [];
    if (params.activeNamespace === STANDALONE_NAMESPACE && activeSet) {
      for (const accountId of activeSet) {
        const cred = await this.getGoogleCredential(STANDALONE_NAMESPACE, accountId);
        if (!cred) {
          missingCredentialAccountIds.push(accountId);
        }
      }
    }

    return {
      installId: params.localInstallId,
      reinstalled: false,
      purgedOrphanKeys,
      missingCredentialAccountIds,
    };
  }
}
