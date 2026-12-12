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
  await makeSyncStale(page);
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

  // Once the padding is removed, the evicted recording can be saved immediately.
  await page.evaluate(async () => {
    const cache = await caches.open("waveygist-content-v1");
    await cache.delete("/api/images/img_BudgetPadding00001");
    window.dispatchEvent(new Event("online"));
  });
  const restored = await syncSettled(page, warmStats.manifests + 11);
  expect(savedRecordings(restored)).toEqual([1, 2, 3, 4, 5].map(recording));
  expect((await audioStats()).downloads.GalleryAudioBudget04).toBe(2);
});

test("tabs that sync together fetch each recording once", async ({ page, context }) => {
  const second = await context.newPage();
  await Promise.all([page.goto("/me"), second.goto("/me")]);
  const library = await syncSettled(page, 1);
  await Promise.all([page.reload(), second.reload()]);
  await expect(second.locator(".offline-settings-status")).toContainText("5 gists available");
  expect((await audioStats()).manifests).toBe(1);
  expect(savedRecordings(library)).toEqual([1, 2, 3, 4].map(recording));
  expect((await audioStats()).downloads).toEqual(
    Object.fromEntries([1, 2, 3, 4].map((number) => [`GalleryAudioBudget0${number}`, 1]))
  );
});

test("a throttled download defers the whole library across reloads", async ({ page }) => {
  let requests = 0;
  await page.exposeFunction("recordThrottledAudio", () => { requests++; });
  await page.addInitScript(() => {
    const fetchAudio = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input).endsWith("/narration/audio")) {
        await (window as unknown as { recordThrottledAudio(): Promise<void> }).recordThrottledAudio();
        return new Response(null, { status: 429, headers: { "Retry-After": "300" } });
      }
      return fetchAudio(input, init);
    };
  });
  await page.goto("/me");
  expect(savedRecordings(await syncSettled(page, 1))).toEqual([]);
  await page.reload();
  expect(savedRecordings(await syncSettled(page, 2))).toEqual([]);
  expect(requests).toBe(1);
});

test("a failed audio save backs off across syncs", async ({ page }) => {
  await page.addInitScript(() => {
    const put = Cache.prototype.put;
    Cache.prototype.put = function(key, response) {
      if (String(key).includes("GalleryAudioBudget01/revisions/1/narration/audio")) {
        return Promise.reject(new DOMException("Storage is full", "QuotaExceededError"));
      }
      return put.call(this, key, response);
    };
  });
  await page.goto("/me");
  expect(savedRecordings(await syncSettled(page, 1))).toEqual([2, 3, 4].map(recording));
  await page.reload();
  expect(savedRecordings(await syncSettled(page, 2))).toEqual([2, 3, 4].map(recording));
  expect((await audioStats()).downloads.GalleryAudioBudget01).toBe(1);
});

test("a second tab preserves a recording between the cache and index writes", async ({ page, context }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let writing = false;
  await page.exposeFunction("holdRecordingWrite", () => { writing = true; return gate; });
  await page.addInitScript(() => {
    const put = Cache.prototype.put;
    Cache.prototype.put = async function(key, response) {
      await put.call(this, key, response);
      if (String(key).includes("GalleryAudioBudget01/revisions/1/narration/audio")) {
        await (window as unknown as { holdRecordingWrite(): Promise<void> }).holdRecordingWrite();
      }
    };
  });
  try {
    await page.goto("/me");
    await expect.poll(() => writing).toBe(true);
    const second = await context.newPage();
    await second.goto("/me");
    // Wait until the second tab has finished initialization and queued its sync.
    await expect.poll(() => second.evaluate(async () =>
      (await navigator.locks.query()).pending?.some(lock => lock.name === "waveygist:offline-sync")
    )).toBe(true);
  } finally { release(); }
  expect(savedRecordings(await syncSettled(page, 1))).toEqual([1, 2, 3, 4].map(recording));
  await expect.poll(() => page.evaluate(async () =>
    (await navigator.locks.query()).held?.some(lock => lock.name === "waveygist:offline-sync")
  )).toBe(false);
  expect((await audioStats()).manifests).toBe(1);
  expect((await audioStats()).downloads.GalleryAudioBudget01).toBe(1);
});

test.describe("before the service worker takes control", () => {
  test.use({ serviceWorkers: "block" });

  test("opening the player joins an ongoing offline download", async ({ page }) => {
    await fetch(`${fixture}/audio-budget/hold`);
    try {
      await page.goto("/GalleryAudioBudget01/revisions/1");
      await expect.poll(async () => (await audioStats()).downloads.GalleryAudioBudget01).toBe(1);
      await page.getByRole("button", { name: "Play article audio" }).click();
    } finally {
      await fetch(`${fixture}/audio-budget/release`);
    }
    const audio = page.locator("audio");
    await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentSrc)).toMatch(/^blob:/);
    await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentTime)).toBeGreaterThan(0);
    expect(savedRecordings(await syncSettled(page, 1))).toContain(recording(1));
    expect((await audioStats()).downloads.GalleryAudioBudget01).toBe(1);
  });
});

test("playback in a second tab shares the origin download", async ({ page, context }) => {
  await page.goto("/me");
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await syncSettled(page, 1);
  await fetch(`${fixture}/audio-budget/narrations?count=5`);
  let player: Page;
  await fetch(`${fixture}/audio-budget/hold`);
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(async () => (await audioStats()).downloads.GalleryAudioBudget05).toBe(1);
    player = await context.newPage();
    await player.goto("/GalleryAudioBudget05/revisions/1");
    await Promise.all([
      player.waitForRequest(request =>
        request.url().endsWith("/narration/audio") && request.headers().accept === "audio/mpeg"
      ),
      player.getByRole("button", { name: "Play article audio" }).click()
    ]);
  } finally {
    await fetch(`${fixture}/audio-budget/release`);
  }
  await expect.poll(() => player.locator("audio").evaluate((node: HTMLAudioElement) => node.currentTime)).toBeGreaterThan(0);
  expect((await audioStats()).downloads.GalleryAudioBudget05).toBe(1);
});

test("fresh syncs retry after a failed reconnect, a change of account or a 401", async ({ page, context }) => {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (resource, options) => {
      if (sessionStorage.getItem("failManifest") && String(resource).endsWith("/offline-manifest")) {
        throw new TypeError("connection lost");
      }
      return original(resource, options);
    };
  });
  await page.goto("/me");
  const first = await syncSettled(page, 1);
  await page.evaluate(() => {
    sessionStorage.setItem("failManifest", "1");
    window.dispatchEvent(new Event("online"));
  });
  await expect(page.locator(".offline-settings-status")).toContainText("Couldn’t update");
  expect(savedRecordings((await readLibrary(page))!)).toEqual(savedRecordings(first));
  await page.evaluate(() => sessionStorage.removeItem("failManifest"));
  await page.reload();
  await syncSettled(page, 2);

  // Both fixtures use the same display name and different account markers.
  await context.addCookies([{ name: "wg_session", value: "audio-test", url: app }]);
  await page.reload();
  await expect.poll(async () => savedRecordings((await readLibrary(page))!))
    .toEqual(["audio:GalleryAudioOffline01:1"]);
  await context.clearCookies();
  await page.goto("/");
  await expect.poll(async () => savedRecordings((await readLibrary(page))!)).toEqual([]);
});
