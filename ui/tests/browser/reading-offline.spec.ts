import { test, expect } from "@playwright/test";
import { offlineOrigin } from "./offline-origin";

test("a saved table stays scrollable by keyboard without a network connection", async ({ page, context, browserName }) => {
  const { origin, close } = await offlineOrigin();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/GalleryReading01`);
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await expect.poll(() => page.evaluate(async () => {
      const cache = await caches.open("waveygist-content-v1");
      return (await cache.keys()).some((request) => request.url.includes("GalleryReading01"));
    })).toBe(true);
    await close();
    if (browserName !== "webkit") await context.setOffline(true);
    await page.reload();
    await expect(page.locator("body.offline-shell")).toBeVisible();
    await expect(page.locator(".table-scroll")).toHaveCount(1);
    const table = page.getByRole("region", { name: "Table (scroll horizontally for more columns)" });
    await table.scrollIntoViewIfNeeded();
    await table.focus();
    await page.keyboard.press("ArrowRight", { delay: 50 });
    await expect.poll(() => table.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    expect(await page.evaluate(async () => {
      const cache = await caches.open("waveygist-content-v1");
      const key = (await cache.keys()).find((request) => request.url.includes("GalleryReading01"))!;
      const payload = await (await cache.match(key))!.json();
      return (payload.files["README.md"].rendered_html.match(/class="table-scroll"/g) ?? []).length;
    })).toBe(1);
    await page.reload();
    await expect(page.locator(".table-scroll")).toHaveCount(1);
  } finally {
    await close();
    await context.setOffline(false);
  }
});
