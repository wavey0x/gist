import { offlineOrigin } from "./offline-origin";
import { test, expect, type Locator } from "@playwright/test";

async function geometry(root: Locator) {
  return root.locator(".gist-file-panel, .gist-file-header, article > h1, .gist-code-view").evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    })
  );
}

for (const width of [1280, 390]) {
  test(`saved multi-file content keeps its layout when the live page arrives at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/GalleryLayout001");
    await expect(page.locator("main:not([aria-busy]) .gist-file-panel")).toHaveCount(2);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await expect.poll(() => page.evaluate(async () => {
      const cache = await caches.open("waveygist-content-v1");
      if (!(await cache.keys()).some((key) => key.url.includes("GalleryLayout001"))) return false;
      const database = await new Promise<IDBDatabase>((resolve) => {
        const request = indexedDB.open("waveygist-offline", 1);
        request.onsuccess = () => resolve(request.result);
      });
      const saved = await new Promise<boolean>((resolve) => {
        const request = database.transaction("entries").objectStore("entries").get("gist:GalleryLayout001:1");
        request.onsuccess = () => resolve(Boolean(request.result));
      });
      database.close();
      return saved;
    })).toBe(true);

    await page.reload({ waitUntil: "commit" });
    const checking = page.locator('main[aria-busy="true"]');
    await expect(checking.getByText("Updating…")).toBeVisible();
    await expect(checking.locator(".gist-file-panel")).toHaveCount(2);
    await expect(checking).toHaveAttribute("inert", "");
    await expect(page.locator("main:not([aria-busy]) .gist-file-panel")).toHaveCount(2);
    await expect(checking).toHaveCount(0);

    // A new document clears Next's in-memory route cache while keeping the saved
    // gist. Reopen it from the library with the server response still pending.
    await page.goto("/");
    await page.locator('.library-link[href="/GalleryLayout001"]').click();
    const preview = page.locator('main[aria-busy="true"]');
    await expect(preview.locator(".gist-file-panel")).toHaveCount(2);
    await expect(preview.locator(".gist-single-file")).toHaveCount(0);
    await expect(preview.locator(".gist-file-name")).toHaveText(["README.md", "twocrypto-math.patch"]);
    await expect(preview.locator(".gist-meta time").first()).not.toBeEmpty();
    // Wait for the streaming transition to finish resizing the viewport gutter.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const before = await geometry(preview);

    const live = page.locator("main:not([aria-busy])");
    await expect(live.locator(".gist-file-panel")).toHaveCount(2);
    await expect(live.locator(".gist-meta time").first()).not.toBeEmpty();
    const after = await geometry(live);
    expect(after).toHaveLength(before.length);
    after.forEach((rect, index) => {
      for (const key of ["x", "y", "width", "height"] as const) {
        expect(Math.abs(rect[key] - before[index][key]), `element ${index} ${key}`).toBeLessThanOrEqual(1);
      }
    });
    await live.getByRole("button", { name: "Collapse twocrypto-math.patch" }).click();
    await expect(live.locator('.gist-file-panel[data-gist-filename="twocrypto-math.patch"]')).toHaveAttribute("data-collapsed", "true");
  });
}

test("a saved document checks for edits and discards only a confirmed deletion", async ({ page, request }, info) => {
  const id = `GalleryIntent8${String(info.parallelIndex).padStart(4, "0")}`;
  const setRevision = async (revision: number) => {
    const result = await request.post(`http://127.0.0.1:4311/intent/${id}?revision=${revision}`);
    expect(result.ok()).toBe(true);
  };
  const copies = () => page.evaluate(async id => {
    const cache = await caches.open("waveygist-content-v1");
    return (await cache.keys()).filter(item => item.url.includes(id)).map(item => item.url);
  }, id);
  await setRevision(1);
  await page.goto(`/${id}`);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await expect.poll(copies).not.toHaveLength(0);
  await setRevision(2);
  await page.reload();
  await expect(page.locator("main:not([aria-busy]) article h1")).toHaveText("Revision 2");
  await expect.poll(copies).toContainEqual(expect.stringContaining("/revisions/2/"));
  await setRevision(0);
  await page.reload();
  await expect(page.locator("main.not-found")).toBeVisible();
  await expect(page.locator("article")).toHaveCount(0);
  await expect.poll(copies).toHaveLength(0);
  expect(await page.evaluate(() => localStorage.getItem("waveygist:recently-viewed:v1"))).not.toContain(id);
});

test("a stalled document shows an inert copy before the offline deadline", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium exposes worker requests to routing");
  const path = "/GalleryDelay0400";
  await page.goto(path);
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await expect.poll(() => page.evaluate(async () =>
    (await (await caches.open("waveygist-content-v1")).keys()).some(key => key.url.includes("GalleryDelay0400"))
  )).toBe(true);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await context.route("**" + path, async route => {
    if (!route.request().serviceWorker()) return route.continue();
    await held;
    await route.abort("timedout").catch(() => {});
  });
  try {
    await page.reload({ waitUntil: "commit", timeout: 3000 });
    await expect(page.locator("main[aria-busy] article h1")).toHaveText("Reading", { timeout: 3000 });
    await expect(page.locator("main")).toHaveAttribute("inert", "");
  } finally {
    release();
  }
  await expect(page.locator("body.offline-shell main:not([aria-busy]) article h1")).toHaveText("Reading");
  await expect(page.locator(".offline-status")).toHaveText("Offline");
});

test("offline opening reads only the requested article in a large library", async ({ page, context, browserName }) => {
  const { origin, close } = await offlineOrigin();
  try {
    await page.goto(origin + "/GalleryAudio0001");
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await expect.poll(() => page.evaluate(async () =>
      (await (await caches.open("waveygist-content-v1")).keys()).some(key => key.url.includes("GalleryAudio0001"))
    )).toBe(true);
    await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("waveygist-offline");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const write = db.transaction("entries", "readwrite");
      const entries = write.objectStore("entries");
      for (let i = 0; i < 5000; i++) {
        const gistId = "UnrelatedArticle" + i;
        entries.put({ kind: "gist", key: `gist:${gistId}:1`, gistId, revisionNumber: 1 });
      }
      await new Promise<void>((resolve, reject) => {
        write.oncomplete = () => resolve();
        write.onabort = () => reject(write.error);
      });
      db.close();
    });
    await page.addInitScript(() => {
      const getAll = IDBObjectStore.prototype.getAll;
      IDBObjectStore.prototype.getAll = function (query, count) {
        if (this.name === "entries" &&
            !(query instanceof IDBKeyRange ? query.lower : String(query)).includes("GalleryAudio0001:")) {
          throw new Error("Unexpected library-wide lookup");
        }
        return getAll.call(this, query, count);
      };
    });
    await close();
    if (browserName !== "webkit") await context.setOffline(true);
    await page.reload();
    await expect(page.locator(".offline-shell article h1")).toHaveText("Audio article");
    await expect(page.getByRole("button", { name: "View revision history" })).toBeVisible();
  } finally {
    await close();
    await context.setOffline(false);
  }
});
