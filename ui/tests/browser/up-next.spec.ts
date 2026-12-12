import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

test.use({ serviceWorkers: "block" });

const id = "GalleryAudio0001";
const endpoint = `/api/gists/${id}/revisions/1/narration`;
const audio = readFileSync(`${__dirname}/../fixtures/silence.mp3`);

type Item = {
  gist_id: string;
  title: string;
  author_name: string;
  latest_revision_number: number;
  status: "ready" | "pending" | "none";
  revision_number: number | null;
  duration_ms: number | null;
  audio_url: string | null;
  updating: boolean;
  added_at: string;
};

function item(gistId: string, title: string, extra: Partial<Item> = {}): Item {
  return {
    gist_id: gistId,
    title,
    author_name: "Field Notes",
    latest_revision_number: 1,
    status: "ready",
    revision_number: 1,
    duration_ms: 125000,
    audio_url: `/api/gists/${gistId}/revisions/1/narration/audio`,
    updating: false,
    added_at: "2026-10-31T12:00:00Z",
    ...extra
  };
}

// An in-memory stand-in for the account's saved queue.
async function mockQueue(page: Page, initial: Item[]) {
  let items = [...initial];
  const puts: string[][] = [];
  await page.route("**/api/me/listen-queue", async (route) => {
    const request = route.request();
    if (request.method() === "PUT") {
      const { gist_ids } = request.postDataJSON() as { gist_ids: string[] };
      puts.push(gist_ids);
      const known = new Map([...initial, ...items].map((entry) => [entry.gist_id, entry]));
      items = gist_ids.map((gistId) => known.get(gistId) ?? item(gistId, gistId));
    }
    await route.fulfill({ json: { items } });
  });
  return { puts };
}

test.beforeEach(async ({ context, page }) => {
  await context.addCookies([{ name: "wg_session", value: "audio-test", url: "http://127.0.0.1:4310" }]);
  await page.route("**/api/me/offline-manifest", (route) =>
    route.fulfill({ json: { account_marker: "c".repeat(64), generated_at: new Date().toISOString(), gists: [] } })
  );
  await page.route("**/narration/audio", (route) =>
    route.fulfill({ contentType: "audio/mpeg", body: audio })
  );
});

test("up next lists the saved queue with time left and generation states", async ({ page }) => {
  await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Being regenerated", { updating: true, latest_revision_number: 2 }),
    item("QueueThird000001", "Still generating", {
      status: "pending", revision_number: null, duration_ms: null, audio_url: null
    })
  ]);
  await page.goto("/");
  const upNext = page.getByRole("region", { name: "Playlist" });
  await expect(upNext.getByText("First listen")).toBeVisible();
  await expect(upNext.getByText("2:05").first()).toBeVisible();
  await expect(upNext.getByText("Update generating")).toBeVisible();
  await expect(upNext.getByText("Generating audio…")).toBeVisible();
  await expect(upNext.getByRole("button", { name: "Play Still generating" })).toBeDisabled();
  await expect(upNext.locator("header")).toHaveText("Playlist");
});

test("the queue can be reordered from the grip", async ({ page }) => {
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen")
  ]);
  await page.goto("/");
  const upNext = page.getByRole("region", { name: "Playlist" });
  await upNext.getByRole("button", { name: "Reorder First listen" }).press("ArrowDown");
  await expect.poll(() => queue.puts.at(-1)).toEqual(["QueueSecond00001", "QueueFirst000001"]);
  await expect(upNext.locator(".up-next-title").first()).toHaveText("Second listen");
});

test("tapping the grip opens a menu that reorders without dragging", async ({ page }) => {
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen"),
    item("QueueThird000001", "Third listen")
  ]);
  await page.goto("/");
  const upNext = page.getByRole("region", { name: "Playlist" });
  await upNext.getByRole("button", { name: "Reorder Third listen" }).click();
  const menu = upNext.getByRole("menu", { name: "Move Third listen" });
  await expect(menu.getByRole("menuitem", { name: "Move down" })).toBeDisabled();
  await menu.getByRole("menuitem", { name: "Move to top" }).click();
  await expect.poll(() => queue.puts.at(-1)).toEqual([
    "QueueThird000001", "QueueFirst000001", "QueueSecond00001"
  ]);
  await expect(menu).toBeHidden();

  await upNext.getByRole("button", { name: "Reorder First listen" }).click();
  await expect(upNext.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(upNext.getByRole("menu")).toBeHidden();
});

test("reorder menu supports click activation, keyboard navigation and focus return", async ({ page }) => {
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen"),
    item("QueueThird000001", "Third listen")
  ]);
  await page.goto("/");
  const grip = page.getByRole("button", { name: "Reorder Second listen" });
  // Assistive activation may dispatch a click without any pointer events.
  await grip.evaluate((node: HTMLButtonElement) => node.click());
  const menu = page.getByRole("menu", { name: "Move Second listen" });
  await expect(menu.getByRole("menuitem", { name: "Move to top" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Move up", exact: true })).toBeFocused();
  expect(queue.puts).toEqual([]);
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Move down" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => queue.puts.at(-1)).toEqual([
    "QueueFirst000001", "QueueThird000001", "QueueSecond00001"
  ]);
  await expect(menu).toBeHidden();
  await expect(grip).toBeFocused();
  await grip.press("Enter");
  await expect(menu.getByRole("menuitem", { name: "Move to top" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem", { name: "Move up", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(grip).toBeFocused();
  // Tab follows the browser's native focus preferences after the handle.
  // Safari may skip buttons unless full keyboard access is enabled.
  await page.keyboard.press("Tab");
  const nextControl = await page.locator(":focus").elementHandle();
  expect(nextControl).not.toBeNull();
  await grip.press("Space");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu).toBeHidden();
  await expect.poll(() => nextControl!.evaluate((node) => node === document.activeElement)).toBe(true);
});

test("moving the last collapsed row down keeps its reorder handle available", async ({ page }) => {
  await mockQueue(page, Array.from({ length: 5 }, (_, index) =>
    item(`QueueItem000000${index}`, `Listen ${index + 1}`)
  ));
  await page.goto("/");
  const grip = page.getByRole("button", { name: "Reorder Listen 4" });
  await grip.click();
  await page.getByRole("menuitem", { name: "Move down" }).click();
  await expect(grip).toBeFocused();
  await expect(page.locator(".up-next-title").last()).toHaveText("Listen 4");
  await expect(page.locator(".up-next-title")).toHaveCount(5);
});

test("playing an article puts it at the front of up next", async ({ page }) => {
  const queue = await mockQueue(page, [item("QueueFirst000001", "First listen")]);
  await page.route(`**${endpoint}`, (route) =>
    route.fulfill({ json: { status: "ready", retryable: false, audio_url: `${endpoint}/audio` } })
  );
  await page.goto(`/${id}`);
  await page.getByRole("button", { name: "Play article audio" }).click();
  await expect.poll(() => queue.puts.at(-1)).toEqual([id, "QueueFirst000001"]);
  await page.locator(".app-brand").click();
  const mini = page.getByRole("complementary", { name: "Now playing" });
  await expect(mini).toBeVisible();
  await expect(mini).not.toContainText("up next");
  const upNext = page.getByRole("region", { name: "Playlist" });
  await expect(upNext.getByRole("button", { name: /^Pause / })).toBeVisible();
});

test("removing an item can be undone", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "Touch screens remove by swiping.");
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen")
  ]);
  await page.goto("/");
  const upNext = page.getByRole("region", { name: "Playlist" });
  await upNext.getByText("First listen").hover();
  await upNext.getByRole("button", { name: "Remove First listen from Playlist" }).click();
  await expect.poll(() => queue.puts.at(-1)).toEqual(["QueueSecond00001"]);
  await upNext.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => queue.puts.at(-1)).toEqual(["QueueFirst000001", "QueueSecond00001"]);
});

test("dragging the grip moves an item down the queue", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "Pointer drag is exercised with a mouse.");
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen"),
    item("QueueThird000001", "Third listen")
  ]);
  await page.goto("/");
  const grip = page.getByRole("button", { name: "Reorder First listen" });
  const box = (await grip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 70, { steps: 5 });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 120, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => queue.puts.at(-1)).toEqual([
    "QueueSecond00001", "QueueThird000001", "QueueFirst000001"
  ]);
});

test("an empty playlist takes no room", async ({ page }) => {
  await mockQueue(page, []);
  await page.goto("/");
  await expect(page.getByRole("region", { name: "Library" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Playlist" })).toHaveCount(0);
});

for (const count of [0, 1, 4, 6]) {
  test(`slow playlist with ${count} entries keeps the library stationary`, async ({ page, context }) => {
    await context.addCookies([{ name: "wg_session", value: `playlist-${count}`, url: "http://127.0.0.1:4310" }]);
    const items = Array.from({ length: count }, (_, i) => item(`GalleryPlaylist${i}`, `Episode ${i}`));
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/me/listen-queue", async route => {
      await held;
      await route.fulfill({ json: { items } });
    });
    const requested = page.waitForRequest("**/api/me/listen-queue");
    await page.goto("/");
    await requested;
    const top = () => page.locator(".library-bar").evaluate(el => el.getBoundingClientRect().top);
    const before = await top();
    const response = page.waitForResponse("**/api/me/listen-queue");
    try {
      await expect(page.locator(".up-next-row[aria-hidden]")).toHaveCount(Math.min(count, 4));
      await expect(page.locator(".up-next")).toHaveCount(count ? 1 : 0);
    } finally {
      release();
    }
    await response;
    await expect(page.locator(".up-next-text")).toHaveCount(Math.min(count, 4));
    expect(await top()).toBe(before);
  });
}

test("disabled audio leaves no playlist or placeholder", async ({ page, context }) => {
  await context.addCookies([{ name: "wg_session", value: "playlist-disabled", url: "http://127.0.0.1:4310" }]);
  await mockQueue(page, [item(id, "Unavailable")]);
  await page.goto("/");
  await expect(page.locator(".library-tabs")).toBeVisible();
  await expect(page.locator(".up-next")).toHaveCount(0);
});

test("a pending reorder without an owner cannot replace the signed-in playlist", async ({ page }) => {
  await page.addInitScript((pending) => {
    localStorage.setItem("waveygist:listen-queue:v1", JSON.stringify({ items: [pending] }));
    localStorage.setItem("waveygist:listen-queue-dirty:v1", "1");
  }, item("QueueOldItem0001", "Unverified item"));
  const queue = await mockQueue(page, [item("QueueOther000001", "Current account")]);
  const request = page.waitForRequest("**/api/me/listen-queue");
  await page.goto("/");
  expect((await request).method()).toBe("GET");
  await expect(page.locator(".up-next-title")).toHaveText(["Current account"]);
  expect(queue.puts).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("waveygist:listen-queue-dirty:v1"))).toBeNull();
});

test("the live playlist still works if storage cannot save its owner", async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "waveygist:listen-queue-account:v1") throw new DOMException("Full", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen")
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: "Reorder First listen" }).press("ArrowDown");
  await expect.poll(() => queue.puts).toEqual([["QueueSecond00001", "QueueFirst000001"]]);
  expect(await page.evaluate(() => localStorage.getItem("waveygist:listen-queue:v1"))).toBeNull();
});

test("only the same account restores a pending offline reorder", async ({ page, context }) => {
  const queue = await mockQueue(page, [
    item("QueueFirst000001", "First listen"),
    item("QueueSecond00001", "Second listen")
  ]);
  await page.goto("/");
  await expect(page.locator(".up-next-title").first()).toHaveText("First listen");
  await page.route("**/api/me/listen-queue", route =>
    route.request().method() === "PUT" ? route.abort() : route.fallback()
  );
  await page.getByRole("button", { name: "Reorder First listen" }).press("ArrowDown");
  await page.reload();
  await expect(page.locator(".up-next-title").first()).toHaveText("Second listen");
  await context.addCookies([{ name: "wg_session", value: "audio-budget", url: "http://127.0.0.1:4310" }]);
  await page.unroute("**/api/me/listen-queue");
  const other = await mockQueue(page, [item("QueueOther000001", "Other account")]);
  await page.reload();
  await expect(page.locator(".up-next-title")).toHaveText(["Other account"]);
  expect(other.puts).toEqual([]);
  expect(queue.puts).toEqual([]);
});
