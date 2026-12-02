import { test, expect, type Page } from "@playwright/test";

const app = "http://127.0.0.1:4310";
const fixture = "http://127.0.0.1:4311";
const recording = (number: number) => `audio:GalleryAudioBudget0${number}:1`;

type AudioStats = {
  manifests: number;
  lastManifestAt: string | null;
  downloads: Record<string, number>;
};

type Library = {
  byteLimit: number;
  lastReconciledAt: string | null;
  entries: { key: string; kind: string; byteSize: number }[];
};

async function audioStats() {
  return (await (await fetch(`${fixture}/audio-budget/stats`)).json()) as AudioStats;
}

function readLibrary(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase | null>((resolve) => {
      const request = indexedDB.open("waveygist-offline");
      // Never create the database on the app's behalf.
      request.onupgradeneeded = () => request.transaction?.abort();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    if (!database) return null;
    try {
      const transaction = database.transaction(["settings", "entries"], "readonly");
      const value = <T,>(request: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const [settings, entries] = await Promise.all([
        value(transaction.objectStore("settings").get("library")),
        value(transaction.objectStore("entries").getAll())
      ]);
      return {
        byteLimit: settings?.byteLimit ?? 0,
        lastReconciledAt: settings?.lastReconciledAt ?? null,
        entries: entries.map(({ key, kind, byteSize }) => ({ key, kind, byteSize }))
      } as Library;
    } finally {
      database.close();
    }
  });
}

// A sync records the manifest it finished with, so this also waits out its downloads.
async function syncSettled(page: Page, manifests: number) {
  await expect.poll(async () => {
    const stats = await audioStats();
    if (stats.manifests < manifests) return false;
    return (await readLibrary(page))?.lastReconciledAt === stats.lastManifestAt;
  }).toBe(true);
  return (await readLibrary(page)) as Library;
}

function savedRecordings(library: Library) {
  return library.entries.filter((entry) => entry.kind === "audio").map((entry) => entry.key).sort();
}

// Stands in for the articles and photos that fill the rest of a real library.
function fillLibrary(page: Page, room: number) {
  return page.evaluate(async (room) => {
    const cacheKey = `${location.origin}/api/images/img_BudgetPadding00001`;
    const cache = await caches.open("waveygist-content-v1");
    await cache.put(cacheKey, new Response("x", { headers: { "Content-Type": "image/png" } }));
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("waveygist-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const transaction = database.transaction(["settings", "entries"], "readwrite");
      const value = <T,>(request: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const entries = transaction.objectStore("entries");
      const settings = await value(transaction.objectStore("settings").get("library"));
      const used = (await value(entries.getAll())).reduce(
        (total: number, entry: { byteSize: number }) => total + entry.byteSize,
        0
      );
      entries.put({
        key: "image:img_BudgetPadding00001",
        kind: "image",
        cacheKey,
        gistId: "",
        revisionNumber: 0,
        owned: false,
        recentlyViewed: false,
        accountRequested: false,
        identity: "padding",
        byteSize: settings.byteLimit - used - room,
        lastViewedAt: new Date().toISOString(),
        parents: ["gist:GalleryAudioBudget01:1"]
      });
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  }, room);
}

function makeSyncStale(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("waveygist-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const transaction = database.transaction("settings", "readwrite");
      const store = transaction.objectStore("settings");
      const settings = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const request = store.get("library");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      store.put({ ...settings, lastReconciledAt: "2026-01-01T00:00:00.000Z" });
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  });
}

test.beforeEach(async ({ context }) => {
  await fetch(`${fixture}/audio-budget/reset?narrations=4`);
  await context.addCookies([{ name: "wg_session", value: "audio-budget", url: app }]);
});

test("a library over its storage limit keeps one set of recordings", async ({ page }) => {
  await page.goto("/me");
  const first = await syncSettled(page, 1);
  expect(savedRecordings(first)).toEqual([1, 2, 3, 4].map(recording));
  const size = first.entries.find((entry) => entry.kind === "audio")!.byteSize;

  // Leave less than one recording of room, then let a fifth recording arrive.
  await fillLibrary(page, Math.floor(size / 2));
  await fetch(`${fixture}/audio-budget/narrations?count=5`);
  await page.reload();
  const warm = await syncSettled(page, 2);
  const warmStats = await audioStats();
  const saved = savedRecordings(warm);
  expect(saved).toHaveLength(4);

  for (let sync = 0; sync < 10; sync++) {
    if (sync % 3 === 0) {
      await page.reload();
    } else if (sync % 3 === 1) {
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    } else {
      await makeSyncStale(page);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    }
    const library = await syncSettled(page, warmStats.manifests + sync + 1);
    expect(savedRecordings(library), `saved set after sync ${sync + 1}`).toEqual(saved);
    const used = library.entries.reduce((total, entry) => total + entry.byteSize, 0);
    expect(used).toBeLessThanOrEqual(library.byteLimit);
  }
  expect((await audioStats()).downloads).toEqual(warmStats.downloads);

  // The newest recording displaced the oldest, and each was fetched once.
  expect(saved).toEqual([1, 2, 3, 5].map(recording));
  expect(warmStats.downloads).toEqual(
    Object.fromEntries([1, 2, 3, 4, 5].map((number) => [`GalleryAudioBudget0${number}`, 1]))
  );
  await expect(page.locator(".offline-settings-status")).toContainText(
    "1 recording over the storage limit"
  );
});

test("tabs that sync together fetch each recording once", async ({ page, context }) => {
  const second = await context.newPage();
  await Promise.all([page.goto("/me"), second.goto("/me")]);
  const library = await syncSettled(page, 2);
  expect(savedRecordings(library)).toEqual([1, 2, 3, 4].map(recording));
  expect((await audioStats()).downloads).toEqual(
    Object.fromEntries([1, 2, 3, 4].map((number) => [`GalleryAudioBudget0${number}`, 1]))
  );
});
