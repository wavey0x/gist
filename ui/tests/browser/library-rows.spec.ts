import { test, expect, type BrowserContext, type Page } from "@playwright/test";

const id = "GalleryAudio0001";

test.use({ serviceWorkers: "block", hasTouch: true });

async function seedRecent(page: Page, firstId = id) {
  await page.goto("/");
  await page.evaluate((gistId) => {
    localStorage.setItem("waveygist:recently-viewed:v1", JSON.stringify([
      {
        id: gistId, title: "Long read", author_name: "Field Notes",
        revision_number: 3, viewed_at: new Date().toISOString()
      },
      {
        id: "OtherGist0000001", title: "Second read", author_name: "Field Notes",
        revision_number: 1, viewed_at: new Date(Date.now() - 60_000).toISOString()
      }
    ]));
  }, firstId);
  await page.reload();
}

async function swipe(context: BrowserContext, page: Page, from: number, to: number, y: number) {
  const cdp = await context.newCDPSession(page);
  const send = (type: string, x?: number) =>
    cdp.send("Input.dispatchTouchEvent", {
      type: type as "touchStart",
      touchPoints: x === undefined ? [] : [{ x, y }]
    });
  await send("touchStart", from);
  const steps = 8;
  for (let step = 1; step <= steps; step += 1) {
    await send("touchMove", from + ((to - from) * step) / steps);
    await page.waitForTimeout(16);
  }
  // Hold still, so the release is judged on distance and not on speed.
  await page.waitForTimeout(120);
  await send("touchEnd");
}

function offsetOf(page: Page) {
  return page.locator(".library-item").first().locator(".swipe-row-content").evaluate(
    (node) => new DOMMatrix(getComputedStyle(node).transform).m41
  );
}

for (const width of [1280, 390]) {
  test(`a library row keeps author and date together under the title at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await seedRecent(page);
    const row = page.getByRole("region", { name: "Library" }).locator(".library-link").first();
    const title = (await row.locator(".library-title").boundingBox())!;
    const avatar = (await row.locator(".library-avatar").boundingBox())!;
    const name = (await row.locator(".library-byline-name").boundingBox())!;
    const time = (await row.locator("time").boundingBox())!;
    await expect(row.locator(".library-byline-name")).toHaveText("Field Notes");
    expect(avatar.y).toBeGreaterThanOrEqual(title.y + title.height);
    expect(Math.abs(avatar.x - title.x)).toBeLessThan(2);
    // The date follows the author directly instead of sitting at the far edge.
    expect(time.x).toBeGreaterThan(name.x + name.width);
    expect(time.x - (name.x + name.width)).toBeLessThan(24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("my gists show the author avatar too", async ({ page, context }) => {
  await context.addCookies([{ name: "wg_session", value: "audio-test", url: "http://127.0.0.1:4310" }]);
  await page.route("**/api/me/gists?*", (route) => route.fulfill({ json: {
    query: null,
    gists: [{
      id, url: `/${id}`, title: "Mine", display_title: "Mine",
      author_name: "Review Agent", revision_number: 2, file_count: 1,
      created_at: "2026-11-01T12:00:00Z", updated_at: "2026-11-12T12:00:00Z"
    }],
    pagination: { limit: 20, offset: 0, total: 1, next_offset: null },
    playlist_count: 0,
    stats: { gist_count: 1, revision_count: 2, last_updated_at: "2026-11-12T12:00:00Z" }
  } }));
  await page.goto("/");
  await page.locator(".library-search-toggle").click();
  await page.getByRole("button", { name: "Created" }).click();
  const row = page.locator(".library-link").first();
  await expect(row.locator(".library-avatar")).toBeVisible();
  await expect(row.locator(".library-byline-name")).toHaveText("Review Agent");
});

test("swiping a row reveals Remove and waits for a tap to confirm", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Touch is driven through CDP, which only Chromium has");
  await page.setViewportSize({ width: 390, height: 844 });
  await seedRecent(page);
  const library = page.getByRole("region", { name: "Library" });
  const item = library.locator(".library-item").first();
  const box = (await item.boundingBox())!;
  const y = box.y + box.height / 2;
  const action = item.locator(".swipe-row-action");
  await expect(action).toBeHidden();

  // A long swipe opens the row but removes nothing.
  await swipe(context, page, 340, 60, y);
  await expect(action).toBeVisible();
  await expect.poll(() => offsetOf(page)).toBe(-88);
  await expect(library.locator(".library-item")).toHaveCount(2);

  // Tapping the row itself puts it away and does not open the gist.
  await page.touchscreen.tap(100, y);
  await expect.poll(() => offsetOf(page)).toBe(0);
  await expect(action).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  await expect(library.locator(".library-item")).toHaveCount(2);

  // A short swipe springs back.
  await swipe(context, page, 340, 310, y);
  await expect.poll(() => offsetOf(page)).toBe(0);

  // Swipe, then tap Remove: only now is the row removed.
  await swipe(context, page, 340, 200, y);
  await expect(action).toBeVisible();
  await page.touchscreen.tap(box.x + box.width - 40, y);
  await expect(library.locator(".library-item")).toHaveCount(1);
  await expect(library.getByRole("link", { name: /Long read/ })).toHaveCount(0);
});

test("an open row closes when another part of the page is touched", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Touch is driven through CDP, which only Chromium has");
  await page.setViewportSize({ width: 390, height: 844 });
  await seedRecent(page);
  const item = page.getByRole("region", { name: "Library" }).locator(".library-item").first();
  const box = (await item.boundingBox())!;
  await swipe(context, page, 340, 150, box.y + box.height / 2);
  await expect.poll(() => offsetOf(page)).toBe(-88);
  await page.touchscreen.tap(195, 20);
  await expect.poll(() => offsetOf(page)).toBe(0);
});

async function warmLink(page: Page, gistId: string, intent: "hover" | "focus") {
  const link = page.locator(`.library-link[href="/${gistId}"]`);
  await expect(link).toBeVisible();
  const warm = page.waitForResponse(response =>
    response.request().resourceType() === "script" &&
    new URL(response.url()).pathname.startsWith("/_next/static/")
  );
  await link[intent]();
  await (await warm).finished();
  // Give any follow-up route prefetch time to capture the old article.
  await page.waitForTimeout(450);
  return link;
}

for (const intent of ["hover", "focus"] as const) {
  test(`${intent} warms the reader without recording a view`, async ({ page }) => {
    const recent = () => page.evaluate(() => localStorage.getItem("waveygist:recently-viewed:v1"));
    const loads = async () => (await fetch("http://127.0.0.1:4311/article-loads")).json();
    const initial = await loads();
    let narration = 0;
    page.on("request", request => {
      if (request.url().includes("/narration")) narration++;
    });
    await seedRecent(page);
    const before = await recent();
    expect(await loads()).toBe(initial);
    const link = await warmLink(page, id, intent);
    expect(await loads()).toBe(initial);
    expect(await recent()).toEqual(before);
    expect(narration).toBe(0);
    await expect(page.locator("audio[autoplay]")).toHaveCount(0);
    await link.click();
    await expect(page.locator("main:not([aria-busy]) article h1")).toHaveText("Audio article");
    expect(await loads()).toBe(initial + 1);
    await page.goBack();
    await expect(link).toBeVisible();
  });

  test(`${intent} respects an intervening ${intent === "hover" ? "edit" : "deletion"}`, async ({ page, request }, info) => {
    const gistId = `GalleryIntent${String(info.parallelIndex).padStart(4, "0")}`;
    const setRevision = async (revision: number) => {
      const response = await request.post(`http://127.0.0.1:4311/intent/${gistId}?revision=${revision}`);
      expect(response.ok()).toBe(true);
    };
    await setRevision(1);
    await seedRecent(page, gistId);
    const link = await warmLink(page, gistId, intent);
    if (intent === "hover") {
      await setRevision(2);
      await link.click();
      await expect(page.locator("main:not([aria-busy]) article h1")).toHaveText("Revision 2");
    } else {
      await setRevision(0);
      await link.press("Enter");
      await expect(page.locator("main.not-found")).toBeVisible();
    }
  });
}

test("ignores short hovers, touch, offline and data saving", async ({ page }) => {
  await seedRecent(page);
  const link = page.locator(".library-link").first();
  const requests: string[] = [];
  page.on("request", req => {
    if (req.resourceType() === "script" || new URL(req.url()).pathname === `/${id}`) requests.push(req.url());
  });
  await link.dispatchEvent("pointerover", { pointerType: "mouse" });
  await link.dispatchEvent("pointerout", { pointerType: "mouse" });
  await link.dispatchEvent("pointerover", { pointerType: "touch" });
  await page.waitForTimeout(180);
  await page.evaluate(() => Object.defineProperty(navigator, "onLine", { value: false, configurable: true }));
  await link.hover();
  await page.waitForTimeout(180);
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { value: true });
    Object.defineProperty(navigator, "connection", { value: { saveData: true } });
  });
  await link.focus();
  await page.waitForTimeout(180);
  expect(requests).toEqual([]);
});
