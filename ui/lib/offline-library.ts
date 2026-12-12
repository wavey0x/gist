"use client";

import {
  normalizePublicGistPayload,
  validateGistId,
  type PublicGistPayload
} from "./gists";
import {
  audioAttemptAllowed,
  nextAudioAttempt,
  planSavedAudio,
  type AudioAttempt,
  type AudioCandidate
} from "./offline-audio-plan";
import { AudioRetryAfter, withNarrationDownload } from "./narration-download";
import { galleryOptions, prepareGalleryImages } from "../public/gallery-model.mjs";
import { migrateSavedTables } from "../public/offline-table-migration.mjs";

export const OFFLINE_DB_NAME = "waveygist-offline";
export const OFFLINE_DB_VERSION = 1;
export const OFFLINE_CONTENT_CACHE = "waveygist-content-v1";
export const OFFLINE_AUDIO_CACHE = "waveygist-audio-v1";
export const OFFLINE_LIBRARY_EVENT = "waveygist:offline-library-changed";
export const OFFLINE_CONNECTIVITY_EVENT = "waveygist:connectivity-changed";
export const OFFLINE_IDENTITY_STORAGE_KEY = "waveygist:offline-identity:v1";

export const OFFLINE_BYTE_LIMITS = [
  250 * 1024 * 1024,
  500 * 1024 * 1024,
  1024 * 1024 * 1024
] as const;
export const DEFAULT_OFFLINE_BYTE_LIMIT = OFFLINE_BYTE_LIMITS[1];

const SETTINGS_KEY = "library";
const AUDIO_ATTEMPTS_KEY = "audio-attempts";
const SYNC_LOCK = "waveygist:offline-sync";
const STALE_RECONCILIATION_MS = 5 * 60 * 1000;
const SHA256_RE = /^[a-f0-9]{64}$/;

type OfflineEntryKind = "gist" | "image" | "audio";

export type OfflineSettingsRecord = {
  key: typeof SETTINGS_KEY;
  enabled: boolean;
  byteLimit: number;
  accountMarker: string | null;
  syncComplete: boolean;
  lastReconciledAt: string | null;
  targetCount: number;
};

export type OfflineEntry = {
  key: string;
  kind: OfflineEntryKind;
  cacheKey: string;
  gistId: string;
  revisionNumber: number;
  owned: boolean;
  recentlyViewed: boolean;
  accountRequested: boolean;
  identity: string;
  byteSize: number;
  displayTitle?: string;
  authorName?: string;
  authorAvatarUrl?: string;
  updatedAt?: string;
  lastViewedAt?: string;
  lastPlayedAt?: string;
  parents?: string[];
  imageIds?: string[];
  // A recording's place in the saved set; the highest number is dropped first.
  rank?: number;
};

export type OfflineLibrarySummary = {
  supported: boolean;
  enabled: boolean;
  byteLimit: number;
  byteSize: number;
  availableCount: number;
  targetCount: number;
  lastReconciledAt: string | null;
  syncing: boolean;
  completed: number;
  total: number;
  storageFull: boolean;
  audioLeftOut: number;
  error: "update" | "clear" | null;
};

type ManifestNarration = {
  etag: string;
  byte_size: number;
};

type ManifestGist = {
  id: string;
  revision_number: number;
  owned: boolean;
  snapshot_sha256: string;
  display_title: string;
  author_name: string;
  author_avatar_url?: string;
  updated_at: string;
  narration: ManifestNarration | null;
};

type OfflineManifest = {
  account_marker: string;
  generated_at: string;
  gists: ManifestGist[];
};

type RuntimeState = {
  syncing: boolean;
  completed: number;
  total: number;
  storageFull: boolean;
  // Recordings the storage limit has no room for.
  audioLeftOut: number;
  error: "update" | "clear" | null;
};

const runtimeState: RuntimeState = {
  syncing: false,
  completed: 0,
  total: 0,
  storageFull: false,
  audioLeftOut: 0,
  error: null
};

let databasePromise: Promise<IDBDatabase> | null = null;
const pendingCacheWrites = new Set<string>();
let reconciliationPromise: Promise<void> | null = null;
let reconciliationController: AbortController | null = null;
let reconciliationRequested = false;

class OfflineStorageFullError extends Error {
  constructor() {
    super("Offline storage limit reached");
  }
}

function offlineSupported() {
  return (
    typeof window !== "undefined" &&
    "indexedDB" in window &&
    "caches" in window &&
    "serviceWorker" in navigator
  );
}

function defaultSettings(): OfflineSettingsRecord {
  return {
    key: SETTINGS_KEY,
    enabled: true,
    byteLimit: DEFAULT_OFFLINE_BYTE_LIMIT,
    accountMarker: null,
    syncComplete: false,
    lastReconciledAt: null,
    targetCount: 0
  };
}

function requestValue<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB error"));
  });
}

function transactionDone(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function openDatabase() {
  if (!offlineSupported()) {
    return Promise.reject(new Error("Offline storage is unsupported"));
  }
  databasePromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("settings")) {
        database.createObjectStore("settings", { keyPath: "key" });
      }
      if (!database.objectStoreNames.contains("entries")) {
        database.createObjectStore("entries", { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error("Could not open offline storage"));
    request.onblocked = () =>
      reject(new Error("Offline storage upgrade is blocked"));
  }).then(async (database) => {
    // A failed repair must not take offline storage down with it; the marker
    // is only written on success, so it runs again on the next open.
    try {
      await migrateSavedTables(database, OFFLINE_CONTENT_CACHE);
    } catch {
      // Saved copies stay as they were.
    }
    return database;
  });
  return databasePromise;
}

async function readSettings() {
  const database = await openDatabase();
  const transaction = database.transaction("settings", "readonly");
  const value = await requestValue(
    transaction.objectStore("settings").get(SETTINGS_KEY)
  );
  await transactionDone(transaction);
  if (!value || typeof value !== "object") {
    return defaultSettings();
  }
  const record = value as Partial<OfflineSettingsRecord>;
  return {
    key: SETTINGS_KEY,
    enabled: typeof record.enabled === "boolean" ? record.enabled : true,
    byteLimit: OFFLINE_BYTE_LIMITS.includes(
      record.byteLimit as (typeof OFFLINE_BYTE_LIMITS)[number]
    )
      ? (record.byteLimit as number)
      : DEFAULT_OFFLINE_BYTE_LIMIT,
    syncComplete: record.syncComplete === true,
    accountMarker:
      typeof record.accountMarker === "string" ? record.accountMarker : null,
    lastReconciledAt:
      typeof record.lastReconciledAt === "string"
        ? record.lastReconciledAt
        : null,
    targetCount:
      typeof record.targetCount === "number" &&
      Number.isInteger(record.targetCount) &&
      record.targetCount >= 0
        ? record.targetCount
        : 0
  } satisfies OfflineSettingsRecord;
}

async function writeSettings(settings: OfflineSettingsRecord) {
  const database = await openDatabase();
  const transaction = database.transaction("settings", "readwrite");
  transaction.objectStore("settings").put(settings);
  await transactionDone(transaction);
}

async function readEntries(range?: IDBKeyRange) {
  const database = await openDatabase();
  const transaction = database.transaction("entries", "readonly");
  const values = await requestValue(transaction.objectStore("entries").getAll(range));
  await transactionDone(transaction);
  return values as OfflineEntry[];
}

async function readEntry(key: string) {
  const database = await openDatabase();
  const transaction = database.transaction("entries", "readonly");
  const value = await requestValue(transaction.objectStore("entries").get(key));
  await transactionDone(transaction);
  return (value as OfflineEntry | undefined) ?? null;
}

async function writeEntry(entry: OfflineEntry) {
  const database = await openDatabase();
  const transaction = database.transaction("entries", "readwrite");
  transaction.objectStore("entries").put(entry);
  await transactionDone(transaction);
}

async function removeEntryRow(key: string) {
  const database = await openDatabase();
  const transaction = database.transaction("entries", "readwrite");
  transaction.objectStore("entries").delete(key);
  await transactionDone(transaction);
}

async function clearEntryRows() {
  const database = await openDatabase();
  const transaction = database.transaction("entries", "readwrite");
  transaction.objectStore("entries").clear();
  await transactionDone(transaction);
}

async function readAudioAttempts() {
  const database = await openDatabase();
  const transaction = database.transaction("settings", "readonly");
  const value = await requestValue(
    transaction.objectStore("settings").get(AUDIO_ATTEMPTS_KEY)
  );
  await transactionDone(transaction);
  const stored = (value as { attempts?: unknown } | undefined)?.attempts;
  const attempts: Record<string, AudioAttempt> = {};
  if (stored && typeof stored === "object") {
    for (const [key, attempt] of Object.entries(
      stored as Record<string, Partial<AudioAttempt> | null>
    )) {
      if (
        attempt &&
        typeof attempt.identity === "string" &&
        typeof attempt.count === "number" &&
        Number.isInteger(attempt.count) &&
        attempt.count > 0 &&
        typeof attempt.lastAt === "number"
      ) {
        attempts[key] = attempt as AudioAttempt;
      }
    }
  }
  return { attempts, retryAt: Number(value?.retryAt) || 0 };
}

async function writeAudioAttempts(attempts: Record<string, AudioAttempt>, retryAt = 0) {
  const database = await openDatabase();
  const transaction = database.transaction("settings", "readwrite");
  transaction.objectStore("settings").put({ key: AUDIO_ATTEMPTS_KEY, attempts, retryAt });
  await transactionDone(transaction);
}

async function clearAudioAttempts() {
  const database = await openDatabase();
  const transaction = database.transaction("settings", "readwrite");
  transaction.objectStore("settings").delete(AUDIO_ATTEMPTS_KEY);
  await transactionDone(transaction);
}

function notifyLibraryChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(OFFLINE_LIBRARY_EVENT));
  }
}

function setRuntimeState(value: Partial<RuntimeState>) {
  Object.assign(runtimeState, value);
  notifyLibraryChanged();
}

function markConnectivity(online: boolean) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(OFFLINE_CONNECTIVITY_EVENT, { detail: { online } })
    );
  }
}

function absoluteUrl(path: string) {
  return new URL(path, window.location.origin).href;
}

function gistEntryKey(gistId: string, revisionNumber: number) {
  return `gist:${gistId}:${revisionNumber}`;
}

function imageEntryKey(imageId: string) {
  return `image:${imageId}`;
}

function audioEntryKey(gistId: string, revisionNumber: number) {
  return `audio:${gistId}:${revisionNumber}`;
}

function gistCacheKey(gistId: string, revisionNumber: number) {
  return absoluteUrl(
    `/api/gists/${encodeURIComponent(gistId)}/revisions/${revisionNumber}/render`
  );
}

function imageCacheKey(imageId: string) {
  return absoluteUrl(`/api/images/${encodeURIComponent(imageId)}`);
}

function audioCacheKey(gistId: string, revisionNumber: number) {
  return absoluteUrl(
    `/api/gists/${encodeURIComponent(gistId)}/revisions/${revisionNumber}/narration/audio`
  );
}

function cacheNameForEntry(entry: OfflineEntry) {
  return entry.kind === "audio"
    ? OFFLINE_AUDIO_CACHE
    : OFFLINE_CONTENT_CACHE;
}

function entryPriority(entry: OfflineEntry) {
  if (entry.kind === "audio") {
    return 1;
  }
  if (entry.kind === "image") {
    return 2;
  }
  return entry.owned ? 4 : 3;
}

function entryAge(entry: OfflineEntry) {
  const value =
    entry.lastPlayedAt ??
    entry.lastViewedAt ??
    entry.updatedAt ??
    "1970-01-01T00:00:00.000Z";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

// Lowest priority first. Recordings go in the reverse of the order the sync
// keeps them in, so making room removes what the next sync would drop anyway.
function compareEviction(left: OfflineEntry, right: OfflineEntry) {
  const priority = entryPriority(left) - entryPriority(right);
  if (priority !== 0) {
    return priority;
  }
  if (left.kind === "audio") {
    const leftRank = left.rank ?? Number.MAX_SAFE_INTEGER;
    const rightRank = right.rank ?? Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) {
      return rightRank - leftRank;
    }
  }
  return entryAge(left) - entryAge(right);
}

async function deleteEntry(entry: OfflineEntry) {
  const cache = await caches.open(cacheNameForEntry(entry));
  await cache.delete(entry.cacheKey);
  await removeEntryRow(entry.key);

  if (entry.kind !== "gist") {
    return;
  }
  const dependents = (await readEntries()).filter(
    (candidate) => candidate.parents?.includes(entry.key)
  );
  for (const dependent of dependents) {
    const parents = (dependent.parents ?? []).filter(
      (parent) => parent !== entry.key
    );
    if (parents.length === 0) {
      await deleteEntry(dependent);
    } else {
      await writeEntry({ ...dependent, parents });
    }
  }
}

async function ensureCapacity(
  byteSize: number,
  incomingKey: string,
  incomingPriority: number,
  byteLimit: number
) {
  const entries = await readEntries();
  const existing = entries.find((entry) => entry.key === incomingKey);
  let used = entries.reduce((total, entry) => total + entry.byteSize, 0);
  used -= existing?.byteSize ?? 0;
  if (used + byteSize <= byteLimit) {
    return;
  }

  const candidates = entries
    .filter(
      (entry) =>
        entry.key !== incomingKey && entryPriority(entry) <= incomingPriority
    )
    .sort(compareEviction);
  for (const candidate of candidates) {
    const current = await readEntry(candidate.key);
    if (current) {
      await deleteEntry(current);
    }
    const currentEntries = await readEntries();
    const currentIncoming = currentEntries.find(
      (entry) => entry.key === incomingKey
    );
    used =
      currentEntries.reduce((total, entry) => total + entry.byteSize, 0) -
      (currentIncoming?.byteSize ?? 0);
    if (used + byteSize <= byteLimit) {
      return;
    }
  }
  throw new OfflineStorageFullError();
}

function responseFromBytes(
  bytes: ArrayBuffer | Blob,
  headers: HeadersInit
) {
  return new Response(bytes, { status: 200, headers });
}

async function putResponse(
  cacheName: string,
  cacheKey: string,
  bytes: ArrayBuffer | Blob,
  headers: HeadersInit
) {
  const cache = await caches.open(cacheName);
  try {
    await cache.put(cacheKey, responseFromBytes(bytes, headers));
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "QuotaExceededError")) {
      throw error;
    }
    throw new OfflineStorageFullError();
  }
}

async function writeCachedEntry(entry: OfflineEntry, bytes: ArrayBuffer | Blob, headers: HeadersInit) {
  const cacheName = cacheNameForEntry(entry);
  pendingCacheWrites.add(entry.cacheKey);
  try {
    await putResponse(cacheName, entry.cacheKey, bytes, headers);
    try {
      await writeEntry(entry);
    } catch (error) {
      await (await caches.open(cacheName)).delete(entry.cacheKey);
      throw error;
    }
  } finally {
    pendingCacheWrites.delete(entry.cacheKey);
  }
}

function isManifestNarration(value: unknown): value is ManifestNarration {
  if (!value || typeof value !== "object") {
    return false;
  }
  const narration = value as Partial<ManifestNarration>;
  return (
    typeof narration.etag === "string" &&
    SHA256_RE.test(narration.etag) &&
    typeof narration.byte_size === "number" &&
    Number.isInteger(narration.byte_size) &&
    narration.byte_size > 0
  );
}

function isManifestGist(value: unknown): value is ManifestGist {
  if (!value || typeof value !== "object") {
    return false;
  }
  const gist = value as Partial<ManifestGist>;
  return (
    typeof gist.id === "string" &&
    validateGistId(gist.id) &&
    typeof gist.revision_number === "number" &&
    Number.isInteger(gist.revision_number) &&
    gist.revision_number > 0 &&
    typeof gist.owned === "boolean" &&
    typeof gist.snapshot_sha256 === "string" &&
    SHA256_RE.test(gist.snapshot_sha256) &&
    typeof gist.display_title === "string" &&
    gist.display_title.length > 0 &&
    gist.display_title.length <= 500 &&
    typeof gist.author_name === "string" &&
    gist.author_name.length > 0 &&
    gist.author_name.length <= 200 &&
    (gist.author_avatar_url === undefined ||
      typeof gist.author_avatar_url === "string") &&
    typeof gist.updated_at === "string" &&
    (gist.narration === null || isManifestNarration(gist.narration))
  );
}

function normalizeManifest(value: unknown): OfflineManifest {
  if (!value || typeof value !== "object") {
    throw new Error("Invalid offline manifest");
  }
  const manifest = value as Partial<OfflineManifest>;
  if (
    typeof manifest.account_marker !== "string" ||
    !SHA256_RE.test(manifest.account_marker) ||
    typeof manifest.generated_at !== "string" ||
    !Array.isArray(manifest.gists) ||
    manifest.gists.length > 10000 ||
    !manifest.gists.every(isManifestGist)
  ) {
    throw new Error("Invalid offline manifest");
  }
  return manifest as OfflineManifest;
}

function prepareOfflinePayload(gist: PublicGistPayload) {
  const payload = JSON.parse(JSON.stringify(gist)) as PublicGistPayload;
  return prepareGalleryImages(payload, galleryOptions(document), DOMParser);
}

async function cachedGistIsComplete(entry: OfflineEntry) {
  const cache = await caches.open(OFFLINE_CONTENT_CACHE);
  if (!entry.imageIds) {
    // Earlier snapshots discarded image fragments and did not save link-only images.
    const response = await cache.match(entry.cacheKey);
    if (!response) return false;
    const payload = await response.json() as PublicGistPayload;
    return !Object.values(payload.files).some((file) =>
      file.kind === "markdown" && /#wg-(?:gallery|image)/.test(file.content)
    );
  }
  if (!(await cache.keys(entry.cacheKey)).length) return false;
  for (const imageId of entry.imageIds) {
    if (!(await readEntry(imageEntryKey(imageId))) || !(await cache.keys(imageCacheKey(imageId))).length) return false;
  }
  return true;
}

async function cachedSourceRenderingIsCurrent(
  entry: OfflineEntry,
  gist: PublicGistPayload
) {
  // Non-Markdown HTML is stored unchanged; Markdown HTML may be rewritten for galleries.
  const sourceFiles = Object.entries(gist.files).filter(
    ([, file]) => file.kind !== "markdown"
  );
  if (!sourceFiles.length) return true;

  const response = await (await caches.open(OFFLINE_CONTENT_CACHE)).match(entry.cacheKey);
  if (!response) return false;
  try {
    const saved = await response.json() as PublicGistPayload;
    return sourceFiles.every(([filename, file]) =>
      saved.files?.[filename]?.rendered_html === file.rendered_html
    );
  } catch {
    return false;
  }
}

// Serialize saves for the same asset. A follower adds its parent to the
// completed entry, or retries the download if the first save was aborted.
const imageSaves = new Map<string, Promise<void>>();

async function cacheImage(
  imageId: string,
  search: string,
  parentKey: string,
  byteLimit: number,
  signal?: AbortSignal
) {
  const save = () => storeImage(imageId, search, parentKey, byteLimit, signal);
  if ("locks" in navigator) {
    return navigator.locks.request("waveygist:image:" + imageId, { signal }, save);
  }
  const pending = imageSaves.get(imageId);
  const next = pending ? pending.then(save, save) : save();
  imageSaves.set(imageId, next);
  try {
    await next;
  } finally {
    if (imageSaves.get(imageId) === next) imageSaves.delete(imageId);
  }
}

async function storeImage(
  imageId: string,
  search: string,
  parentKey: string,
  byteLimit: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const entryKey = imageEntryKey(imageId);
  const existing = await readEntry(entryKey);
  const cache = await caches.open(OFFLINE_CONTENT_CACHE);
  if (existing && (await cache.keys(existing.cacheKey)).length) {
    const parents = Array.from(new Set([...(existing.parents ?? []), parentKey]));
    await writeEntry({
      ...existing,
      parents,
      lastViewedAt: new Date().toISOString()
    });
    return;
  }

  const cacheKey = imageCacheKey(imageId);
  const response = await fetch(cacheKey + search, {
    cache: "default",
    credentials: "same-origin",
    headers: { Accept: "image/*" },
    signal
  });
  if (!response.ok) {
    throw new Error(`Image request failed: ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.startsWith("image/")) {
    throw new Error("Invalid offline image response");
  }
  const bytes = await response.arrayBuffer();
  signal?.throwIfAborted();
  if (bytes.byteLength === 0) {
    throw new Error("Empty offline image response");
  }
  const entry: OfflineEntry = {
    key: entryKey,
    kind: "image",
    cacheKey,
    gistId: "",
    revisionNumber: 0,
    owned: false,
    recentlyViewed: false,
    accountRequested: false,
    identity: response.headers.get("etag") ?? `${imageId}:${bytes.byteLength}`,
    byteSize: bytes.byteLength,
    lastViewedAt: new Date().toISOString(),
    parents: [parentKey]
  };
  await ensureCapacity(
    entry.byteSize,
    entry.key,
    entryPriority(entry),
    byteLimit
  );
  await writeCachedEntry(entry, bytes, {
    "Content-Type": contentType,
    ...(response.headers.get("etag")
      ? { ETag: response.headers.get("etag") as string }
      : {}),
    "Content-Length": String(bytes.byteLength)
  });
}

async function storeGist(
  gist: PublicGistPayload,
  flags: {
    owned: boolean;
    recentlyViewed: boolean;
    accountRequested?: boolean;
  },
  byteLimit: number,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const entryKey = gistEntryKey(gist.id, gist.revision_number);
  const existing = await readEntry(entryKey);
  const now = new Date().toISOString();
  if (
    existing?.identity === gist.snapshot_sha256 &&
    await cachedGistIsComplete(existing) &&
    await cachedSourceRenderingIsCurrent(existing, gist)
  ) {
    await writeEntry({
      ...existing,
      owned: existing.owned || flags.owned,
      recentlyViewed: existing.recentlyViewed || flags.recentlyViewed,
      accountRequested:
        existing.accountRequested || Boolean(flags.accountRequested),
      displayTitle: gist.display_title,
      authorName: gist.author_name,
      authorAvatarUrl: gist.author_avatar_url,
      updatedAt: gist.updated_at,
      lastViewedAt: flags.recentlyViewed ? now : existing.lastViewedAt
    });
    return existing;
  }

  const prepared = prepareOfflinePayload(gist);
  const serialized = JSON.stringify(prepared.payload);
  const encoded = new TextEncoder().encode(serialized);
  const bytes = encoded.buffer.slice(
    encoded.byteOffset,
    encoded.byteOffset + encoded.byteLength
  );
  const cacheKey = gistCacheKey(gist.id, gist.revision_number);
  const entry: OfflineEntry = {
    key: entryKey,
    kind: "gist",
    cacheKey,
    gistId: gist.id,
    revisionNumber: gist.revision_number,
    owned: Boolean(existing?.owned || flags.owned),
    recentlyViewed: Boolean(existing?.recentlyViewed || flags.recentlyViewed),
    accountRequested: Boolean(existing?.accountRequested || flags.accountRequested),
    imageIds: prepared.imageIds,
    identity: gist.snapshot_sha256,
    byteSize: bytes.byteLength,
    displayTitle: gist.display_title,
    authorName: gist.author_name,
    authorAvatarUrl: gist.author_avatar_url,
    updatedAt: gist.updated_at,
    lastViewedAt: flags.recentlyViewed ? now : existing?.lastViewedAt
  };
  await ensureCapacity(
    entry.byteSize,
    entry.key,
    entryPriority(entry),
    byteLimit
  );
  await writeCachedEntry(entry, bytes, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(bytes.byteLength),
    "X-Waveygist-Snapshot": gist.snapshot_sha256
  });

  for (const imageId of prepared.imageIds) {
    try {
      await cacheImage(imageId, prepared.imageSearch[imageId], entry.key, byteLimit, signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      if (error instanceof OfflineStorageFullError) {
        runtimeState.storageFull = true;
        break;
      }
      // An image is optional; the article remains readable with alt text.
    }
  }
  return entry;
}

async function fetchAndStoreManifestGist(
  item: ManifestGist,
  byteLimit: number,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const entryKey = gistEntryKey(item.id, item.revision_number);
  const existing = await readEntry(entryKey);
  if (existing?.identity === item.snapshot_sha256 && await cachedGistIsComplete(existing)) {
    await writeEntry({
      ...existing,
      owned: existing.owned || item.owned,
      accountRequested:
        existing.accountRequested || (!item.owned && Boolean(item.narration)),
      displayTitle: item.display_title,
      authorName: item.author_name,
      authorAvatarUrl: item.author_avatar_url,
      updatedAt: item.updated_at
    });
    return;
  }
  const response = await fetch(gistCacheKey(item.id, item.revision_number), {
    cache: "no-store",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal
  });
  if (!response.ok) {
    throw new Error(`Offline gist request failed: ${response.status}`);
  }
  const gist = normalizePublicGistPayload(item.id, await response.json());
  signal.throwIfAborted();
  if (
    gist.revision_number !== item.revision_number ||
    gist.snapshot_sha256 !== item.snapshot_sha256
  ) {
    throw new Error("Offline gist identity mismatch");
  }
  await storeGist(
    gist,
    {
      owned: item.owned,
      recentlyViewed: existing?.recentlyViewed ?? false,
      accountRequested: !item.owned && Boolean(item.narration)
    },
    byteLimit,
    signal
  );
}

type PlannedNarration = AudioCandidate & {
  item: ManifestGist;
  narration: ManifestNarration;
  parentKey: string;
};

type NarrationSyncProgress = {
  planned: (downloads: number) => void;
  fetched: () => void;
};

async function libraryHasRoom(entryKey: string, byteSize: number, byteLimit: number) {
  const used = (await readEntries()).reduce(
    (total, entry) => total + (entry.key === entryKey ? 0 : entry.byteSize),
    0
  );
  return used + byteSize <= byteLimit;
}

async function deviceHasRoom(byteSize: number) {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (
      typeof estimate?.quota !== "number" ||
      typeof estimate.usage !== "number"
    ) {
      return true;
    }
    return estimate.quota - estimate.usage > byteSize;
  } catch {
    return true;
  }
}

async function downloadNarration(
  planned: PlannedNarration,
  rank: number,
  byteLimit: number,
  signal: AbortSignal
) {
  const { item, narration } = planned;
  const cacheKey = audioCacheKey(item.id, item.revision_number);
  await withNarrationDownload(cacheKey, signal, "offline", async ({ blob, etag }) => {
    if (blob.type.split(";", 1)[0] !== "audio/mpeg") {
      throw new Error("Invalid offline audio response");
    }
    if (blob.size !== narration.byte_size) {
      throw new Error("Offline audio size mismatch");
    }
    // An article saved while this was downloading may have taken the room.
    if (!(await libraryHasRoom(planned.key, blob.size, byteLimit))) {
      throw new OfflineStorageFullError();
    }
    const entry: OfflineEntry = {
      key: planned.key,
      kind: "audio",
      cacheKey,
      gistId: item.id,
      revisionNumber: item.revision_number,
      owned: false,
      recentlyViewed: false,
      accountRequested: true,
      identity: narration.etag,
      byteSize: blob.size,
      lastPlayedAt: (await readEntry(planned.key))?.lastPlayedAt,
      parents: [planned.parentKey],
      rank
    };
    signal.throwIfAborted();
    await writeCachedEntry(entry, blob, {
      "Accept-Ranges": "bytes",
      "Content-Length": String(blob.size),
      "Content-Type": "audio/mpeg",
      ...(etag ? { ETag: etag } : {})
    });
  });
}

// Recordings never make room for one another. The set that fits is chosen
// from the manifest's sizes first; only then are missing recordings fetched.
async function syncNarrations(
  manifest: OfflineManifest,
  byteLimit: number,
  signal: AbortSignal,
  progress: NarrationSyncProgress
) {
  const entries = await readEntries();
  const saved = new Map(entries.map((entry) => [entry.key, entry]));
  const candidates: PlannedNarration[] = [];
  for (const item of manifest.gists) {
    const parentKey = gistEntryKey(item.id, item.revision_number);
    if (!item.narration || !saved.has(parentKey)) {
      continue;
    }
    candidates.push({
      key: audioEntryKey(item.id, item.revision_number),
      byteSize: item.narration.byte_size,
      item,
      narration: item.narration,
      parentKey
    });
  }
  const otherBytes = entries.reduce(
    (total, entry) => total + (entry.kind === "audio" ? 0 : entry.byteSize),
    0
  );
  const { keep, leftOut } = planSavedAudio(candidates, byteLimit - otherBytes);

  const kept = new Set(keep.map((planned) => planned.key));
  for (const entry of entries) {
    if (entry.kind === "audio" && !kept.has(entry.key)) {
      await deleteEntry(entry);
    }
  }

  const pending: { planned: PlannedNarration; rank: number }[] = [];
  for (const [rank, planned] of keep.entries()) {
    signal.throwIfAborted();
    const existing = await readEntry(planned.key);
    if (
      existing?.identity !== planned.narration.etag ||
      existing.byteSize !== planned.narration.byte_size
    ) {
      pending.push({ planned, rank });
    } else if (
      existing.rank !== rank ||
      !existing.accountRequested ||
      existing.parents?.length !== 1 ||
      existing.parents[0] !== planned.parentKey
    ) {
      await writeEntry({
        ...existing,
        accountRequested: true,
        parents: [planned.parentKey],
        rank
      });
    }
  }
  progress.planned(pending.length);

  const { attempts: storedAttempts, retryAt } = await readAudioAttempts();
  if (pending.length && Date.now() < retryAt) {
    return { failed: true, storageFull: false, leftOut: leftOut.length };
  }
  const attempts: Record<string, AudioAttempt> = {};
  for (const candidate of candidates) {
    const attempt = storedAttempts[candidate.key];
    // Older clients also recorded successful saves. Retain only outstanding attempts.
    if (attempt && saved.get(candidate.key)?.identity !== attempt.identity) {
      attempts[candidate.key] = attempt;
    }
  }
  if (Object.keys(attempts).length !== Object.keys(storedAttempts).length) {
    await writeAudioAttempts(attempts);
  }

  let failed = false;
  let storageFull = false;
  for (const { planned, rank } of pending) {
    signal.throwIfAborted();
    const { key, narration } = planned;
    try {
      // A recording fetched recently waits before it is fetched again, so no
      // fault in saving it can turn every sync into another download.
      if (audioAttemptAllowed(attempts[key], narration.etag, Date.now())) {
        if (
          !(await libraryHasRoom(key, narration.byte_size, byteLimit)) ||
          !(await deviceHasRoom(narration.byte_size))
        ) {
          throw new OfflineStorageFullError();
        }
        attempts[key] = nextAudioAttempt(attempts[key], narration.etag, Date.now());
        await writeAudioAttempts(attempts);
        await downloadNarration(planned, rank, byteLimit, signal);
        delete attempts[key];
        await writeAudioAttempts(attempts);
      } else {
        failed = true;
      }
    } catch (error) {
      if (error instanceof AudioRetryAfter) {
        delete attempts[key];
        await writeAudioAttempts(attempts, error.until);
        return { failed: true, storageFull, leftOut: leftOut.length };
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      if (error instanceof OfflineStorageFullError) {
        storageFull = true;
      } else {
        failed = true;
      }
    }
    progress.fetched();
  }
  return { failed, storageFull, leftOut: leftOut.length };
}

async function auditOfflineStorage() {
  const entries = await readEntries();
  const indexedCacheKeys = new Set(entries.map((entry) => entry.cacheKey));
  for (const entry of entries) {
    const cache = await caches.open(cacheNameForEntry(entry));
    if (!pendingCacheWrites.has(entry.cacheKey) && !(await cache.keys(entry.cacheKey)).length) {
      await removeEntryRow(entry.key);
    }
  }

  for (const cacheName of [OFFLINE_CONTENT_CACHE, OFFLINE_AUDIO_CACHE]) {
    const cache = await caches.open(cacheName);
    for (const request of await cache.keys()) {
      if (!indexedCacheKeys.has(request.url) && !pendingCacheWrites.has(request.url)) {
        // Saving a viewed article can overlap startup reconciliation. Recheck
        // metadata before treating a newly written response as an orphan.
        const exists = (await readEntries()).some((entry) => entry.cacheKey === request.url);
        if (!exists && !pendingCacheWrites.has(request.url)) await cache.delete(request);
      }
    }
  }
}

async function clearAccountScopedEntries() {
  const entries = await readEntries();
  for (const entry of entries) {
    if (entry.kind === "audio" && entry.accountRequested) {
      await deleteEntry(entry);
      continue;
    }
    if (
      entry.kind !== "gist" ||
      (!entry.owned && !entry.accountRequested)
    ) {
      continue;
    }
    if (entry.recentlyViewed) {
      await writeEntry({
        ...entry,
        owned: false,
        accountRequested: false
      });
    } else {
      await deleteEntry(entry);
    }
  }
  await clearAudioAttempts();
  const settings = await readSettings();
  await writeSettings({ ...settings, accountMarker: null, syncComplete: false, targetCount: 0 });
}

async function removeSupersededAccountEntries(manifest: OfflineManifest) {
  const desiredGists = new Set(
    manifest.gists.map((item) => gistEntryKey(item.id, item.revision_number))
  );
  // Recordings are settled afterwards, by syncNarrations.
  for (const entry of await readEntries()) {
    if (
      entry.kind !== "gist" ||
      (!entry.owned && !entry.accountRequested) ||
      desiredGists.has(entry.key)
    ) {
      continue;
    }
    if (entry.recentlyViewed) {
      await writeEntry({
        ...entry,
        owned: false,
        accountRequested: false
      });
    } else {
      await deleteEntry(entry);
    }
  }
}

function manifestTargetCount(
  manifest: OfflineManifest,
  entries: OfflineEntry[]
) {
  const targets = new Set(
    manifest.gists.map((item) => gistEntryKey(item.id, item.revision_number))
  );
  for (const entry of entries) {
    if (entry.kind === "gist" && entry.recentlyViewed) {
      targets.add(entry.key);
    }
  }
  return targets.size;
}

async function refreshIncompleteSavedGists(byteLimit: number, signal: AbortSignal) {
  for (const entry of await readEntries()) {
    if (entry.kind !== "gist" || !entry.recentlyViewed || await cachedGistIsComplete(entry)) continue;
    signal.throwIfAborted();
    const response = await fetch(entry.cacheKey, { cache: "no-store", signal });
    if (!response.ok) continue;
    const gist = normalizePublicGistPayload(entry.gistId, await response.json());
    await storeGist(gist, {
      owned: entry.owned,
      recentlyViewed: true,
      accountRequested: entry.accountRequested
    }, byteLimit, signal);
  }
}

function isFresh(settings: OfflineSettingsRecord) {
  if (!settings.syncComplete || !settings.lastReconciledAt) return false;
  const age = Date.now() - Date.parse(settings.lastReconciledAt);
  return age >= 0 && age < STALE_RECONCILIATION_MS;
}

async function performReconciliation(signal: AbortSignal, startupMarker: string | null) {
  const settings = await readSettings();
  if (!settings.enabled || signal.aborted) {
    return;
  }

  // Read inside the cross-tab lock. Another tab may have just finished.
  if (startupMarker && settings.accountMarker === startupMarker && isFresh(settings)) {
    notifyLibraryChanged();
    return;
  }

  setRuntimeState({
    syncing: true,
    completed: 0,
    total: 0,
    storageFull: false,
    error: null
  });
  let reachedServer = false;
  try {
    // A closed tab or a failed update must leave the next startup retryable.
    if (settings.syncComplete) await writeSettings({ ...settings, syncComplete: false });
    await auditOfflineStorage();
    signal.throwIfAborted();
    const response = await fetch("/api/me/offline-manifest", {
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal
    });
    reachedServer = true;
    markConnectivity(true);
    if (response.status === 401) {
      await clearAccountScopedEntries();
      runtimeState.audioLeftOut = 0;
      await refreshIncompleteSavedGists(settings.byteLimit, signal);
      await writeSettings({
        ...(await readSettings()),
        syncComplete: true,
        lastReconciledAt: new Date().toISOString(),
        targetCount: (await readEntries()).filter(
          (entry) => entry.kind === "gist" && entry.recentlyViewed
        ).length
      });
      return;
    }
    if (!response.ok) {
      throw new Error(`Offline manifest request failed: ${response.status}`);
    }
    const manifest = normalizeManifest(await response.json());
    signal.throwIfAborted();

    if (
      settings.accountMarker &&
      settings.accountMarker !== manifest.account_marker
    ) {
      await clearAccountScopedEntries();
    }
    signal.throwIfAborted();

    const refreshedSettings = await readSettings();
    if (refreshedSettings.accountMarker !== manifest.account_marker) {
      await writeSettings({ ...refreshedSettings, accountMarker: manifest.account_marker });
    }
    const targetCount = manifestTargetCount(manifest, await readEntries());
    setRuntimeState({ total: manifest.gists.length });
    let completed = 0;
    let updateFailed = false;
    for (const item of manifest.gists) {
      signal.throwIfAborted();
      try {
        await fetchAndStoreManifestGist(
          item,
          refreshedSettings.byteLimit,
          signal
        );
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
          throw error;
        }
        if (error instanceof OfflineStorageFullError) {
          runtimeState.storageFull = true;
        } else {
          updateFailed = true;
        }
      }
      completed += 1;
      setRuntimeState({ completed });
    }

    signal.throwIfAborted();
    await refreshIncompleteSavedGists(refreshedSettings.byteLimit, signal);
    await removeSupersededAccountEntries(manifest);
    // Recordings come last, once every article and image has its space.
    const audio = await syncNarrations(
      manifest,
      refreshedSettings.byteLimit,
      signal,
      {
        planned: (downloads) =>
          setRuntimeState({ total: manifest.gists.length + downloads }),
        fetched: () => {
          completed += 1;
          setRuntimeState({ completed });
        }
      }
    );
    if (audio.storageFull) {
      runtimeState.storageFull = true;
    }
    await auditOfflineStorage();
    signal.throwIfAborted();
    const entries = await readEntries();
    const keys = new Set(entries.map(entry => entry.key));
    const incomplete = entries.some(entry =>
      entry.imageIds?.some(id => !keys.has(imageEntryKey(id)))
    );
    await writeSettings({
      ...(await readSettings()),
      accountMarker: manifest.account_marker,
      syncComplete: !updateFailed && !audio.failed && !runtimeState.storageFull &&
        !audio.leftOut && !incomplete && entries.filter(entry => entry.kind === "gist").length >= targetCount,
      lastReconciledAt: manifest.generated_at,
      targetCount
    });
    setRuntimeState({
      audioLeftOut: audio.leftOut,
      error: updateFailed || audio.failed ? "update" : null
    });
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) {
      if (!reachedServer) {
        markConnectivity(false);
      }
      setRuntimeState({ error: "update" });
    }
  } finally {
    setRuntimeState({ syncing: false });
  }
}

// Tabs share one library, so only one of them syncs it at a time. A tab that
// waited its turn finds the recordings already saved and fetches nothing.
async function withSyncLock(signal: AbortSignal, sync: () => Promise<void>) {
  let started = false;
  const run = () => {
    started = true;
    return sync();
  };
  if (!("locks" in navigator)) {
    await run();
    return;
  }
  try {
    await navigator.locks.request(SYNC_LOCK, { signal }, run);
  } catch (error) {
    if (signal.aborted) {
      return;
    }
    if (started) {
      throw error;
    }
    // The browser refused the lock itself; syncing unguarded beats not syncing.
    await run();
  }
}

export function reconcileOfflineLibrary(startupMarker: string | null = null) {
  if (!offlineSupported()) {
    return Promise.resolve();
  }
  reconciliationRequested = true;
  if (!reconciliationPromise) {
    const controller = new AbortController();
    reconciliationController = controller;
    reconciliationPromise = (async () => {
      do {
        reconciliationRequested = false;
        await withSyncLock(controller.signal, () =>
          performReconciliation(controller.signal, startupMarker)
        );
        // An explicit request during a startup check always gets a full pass.
        startupMarker = null;
      } while (reconciliationRequested && !controller.signal.aborted);
    })().finally(
      () => {
        if (reconciliationController === controller) {
          reconciliationController = null;
        }
        reconciliationPromise = null;
      }
    );
  }
  return reconciliationPromise;
}

async function stopActiveReconciliation() {
  reconciliationRequested = false;
  reconciliationController?.abort();
  await reconciliationPromise?.catch(() => undefined);
}

export async function initializeOfflineLibrary(accountMarker: string | null) {
  if (!offlineSupported()) {
    return;
  }
  const settings = await readSettings();
  notifyLibraryChanged();
  if (settings.enabled) {
    void navigator.storage?.persist?.().catch(() => false);
    await reconcileOfflineLibrary(accountMarker);
  }
}

export async function reconcileIfStale() {
  if (!offlineSupported()) {
    return;
  }
  const settings = await readSettings();
  if (settings.enabled && !isFresh(settings) && !reconciliationPromise) {
    await reconcileOfflineLibrary();
  }
}

export async function saveRecentlyViewedGist(gist: PublicGistPayload) {
  if (!offlineSupported()) {
    return;
  }
  const settings = await readSettings();
  if (!settings.enabled) {
    return;
  }
  try {
    await storeGist(
      gist,
      { owned: false, recentlyViewed: true },
      settings.byteLimit
    );
    notifyLibraryChanged();
  } catch (error) {
    if (error instanceof OfflineStorageFullError) {
      setRuntimeState({ storageFull: true });
    } else {
      setRuntimeState({ error: "update" });
    }
  }
}

export async function narrationIsCached(
  gistId: string,
  revisionNumber: number
) {
  if (!offlineSupported()) {
    return false;
  }
  const entry = await readEntry(audioEntryKey(gistId, revisionNumber));
  if (!entry) {
    return false;
  }
  // Cache.match retrieves the recording body even when only checking availability.
  const cache = await caches.open(OFFLINE_AUDIO_CACHE);
  return (await cache.keys(entry.cacheKey)).length > 0;
}

function savedRevisions(gistId: string) {
  const prefix = `gist:${gistId}:`;
  return readEntries(IDBKeyRange.bound(prefix, prefix + "\uffff"));
}

// Only the unpinned article's confirmed 404 invalidates every saved revision.
export async function discardDeletedGist(gistId: string) {
  if (!offlineSupported() || !validateGistId(gistId)) return;
  for (const entry of await savedRevisions(gistId)) {
    if (entry.kind === "gist" && entry.gistId === gistId) await deleteEntry(entry);
  }
  notifyLibraryChanged();
}

export async function readSavedGist(
  gistId: string,
  revisionNumber: number | null
) {
  if (!offlineSupported()) {
    return null;
  }
  const entries = revisionNumber === null
    ? (await savedRevisions(gistId)).sort((a, b) => b.revisionNumber - a.revisionNumber)
    : [await readEntry(gistEntryKey(gistId, revisionNumber))];
  const cache = await caches.open(OFFLINE_CONTENT_CACHE);
  for (const entry of entries) {
    if (!entry || entry.kind !== "gist" || entry.gistId !== gistId) continue;
    const response = await cache.match(entry.cacheKey);
    if (!response) continue;
    const gist = normalizePublicGistPayload(gistId, await response.json());
    if (gist.revision_number === entry.revisionNumber) return gist;
  }
  return null;
}

export async function cachedNarrationBlob(
  gistId: string,
  revisionNumber: number
) {
  if (!offlineSupported()) {
    return null;
  }
  const cache = await caches.open(OFFLINE_AUDIO_CACHE);
  const response = await cache.match(audioCacheKey(gistId, revisionNumber));
  return response ? response.blob() : null;
}

export async function markNarrationPlayed(
  gistId: string,
  revisionNumber: number
) {
  if (!offlineSupported()) {
    return;
  }
  const entry = await readEntry(audioEntryKey(gistId, revisionNumber));
  if (entry) {
    await writeEntry({ ...entry, lastPlayedAt: new Date().toISOString() });
  }
}

export async function getOfflineLibrarySummary(): Promise<OfflineLibrarySummary> {
  if (!offlineSupported()) {
    return {
      supported: false,
      enabled: true,
      byteLimit: DEFAULT_OFFLINE_BYTE_LIMIT,
      byteSize: 0,
      availableCount: 0,
      targetCount: 0,
      lastReconciledAt: null,
      ...runtimeState
    };
  }
  const [settings, entries] = await Promise.all([readSettings(), readEntries()]);
  const gistEntries = entries.filter((entry) => entry.kind === "gist");
  return {
    supported: true,
    enabled: settings.enabled,
    byteLimit: settings.byteLimit,
    byteSize: entries.reduce((total, entry) => total + entry.byteSize, 0),
    availableCount: gistEntries.length,
    targetCount: Math.max(settings.targetCount, gistEntries.length),
    lastReconciledAt: settings.lastReconciledAt,
    ...runtimeState
  };
}

export async function setOfflineLibraryEnabled(enabled: boolean) {
  if (!offlineSupported()) {
    return;
  }
  const settings = await readSettings();
  await writeSettings({ ...settings, enabled });
  if (!enabled) {
    await stopActiveReconciliation();
  }
  notifyLibraryChanged();
  if (enabled) {
    void navigator.storage?.persist?.().catch(() => false);
    void reconcileOfflineLibrary();
  }
}

async function enforceCurrentLimit(byteLimit: number) {
  let entries = await readEntries();
  let used = entries.reduce((total, entry) => total + entry.byteSize, 0);
  const candidates = [...entries].sort(compareEviction);
  for (const candidate of candidates) {
    if (used <= byteLimit) {
      break;
    }
    await deleteEntry(candidate);
    used = (await readEntries()).reduce(
      (total, entry) => total + entry.byteSize,
      0
    );
  }
  entries = await readEntries();
  if (entries.reduce((total, entry) => total + entry.byteSize, 0) > byteLimit) {
    throw new OfflineStorageFullError();
  }
}

export async function setOfflineByteLimit(byteLimit: number) {
  if (
    !offlineSupported() ||
    !OFFLINE_BYTE_LIMITS.includes(
      byteLimit as (typeof OFFLINE_BYTE_LIMITS)[number]
    )
  ) {
    return;
  }
  await stopActiveReconciliation();
  const settings = await readSettings();
  await writeSettings({ ...settings, byteLimit });
  await enforceCurrentLimit(byteLimit);
  notifyLibraryChanged();
  if (settings.enabled) {
    void reconcileOfflineLibrary();
  }
}

export async function clearOfflineContent() {
  if (!offlineSupported()) {
    return;
  }
  setRuntimeState({ error: null });
  const settings = await readSettings();
  await writeSettings({
    ...settings,
    enabled: false,
    lastReconciledAt: null,
    targetCount: 0
  });
  await stopActiveReconciliation();
  try {
    await Promise.all([
      caches.delete(OFFLINE_CONTENT_CACHE),
      caches.delete(OFFLINE_AUDIO_CACHE)
    ]);
    await clearEntryRows();
    await clearAudioAttempts();
    setRuntimeState({
      completed: 0,
      total: 0,
      storageFull: false,
      audioLeftOut: 0,
      error: null
    });
  } catch (error) {
    setRuntimeState({ error: "clear" });
    throw error;
  } finally {
    notifyLibraryChanged();
  }
}

export async function clearOfflineAccountData() {
  if (!offlineSupported()) {
    return;
  }
  await stopActiveReconciliation();
  await clearAccountScopedEntries();
  await auditOfflineStorage();
  notifyLibraryChanged();
}
