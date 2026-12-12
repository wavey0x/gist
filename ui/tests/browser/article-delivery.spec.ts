import { expect, test } from "@playwright/test";

const documentHeaders = { "sec-fetch-dest": "document" };
const article = "/GalleryAudio0001";
const loads = async () => (await fetch("http://127.0.0.1:4311/article-loads")).json();

test("a fresh article is readable in the original HTML with bundled styles and share images", async ({ page }) => {
  const response = await page.goto("/GalleryDelay0400");
  expect(response?.ok()).toBe(true);
  const html = await response!.text();
  expect(html).toContain("<h1>Reading</h1>");
  expect(html).not.toContain('aria-busy="true"');
  await expect(page.locator("article h1")).toBeVisible();
  const styles = page.locator('link[rel="stylesheet"]');
  expect(await styles.count()).toBeGreaterThan(0);
  expect(await styles.count()).toBeLessThanOrEqual(2);
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    "content", /\/GalleryDelay0400\/opengraph-image/
  );
  await expect(page.locator('meta[name="twitter:image"]')).toHaveAttribute(
    "content", /\/GalleryDelay0400\/twitter-image/
  );
});

test("the page, layout and metadata share one latest read and skip it on history routes", async ({ request }) => {
  const before = await loads();
  const response = await request.get(article, { headers: documentHeaders });
  expect(await response.text()).toContain("Audio article");
  expect(await loads()).toBe(before + 1);
  for (const path of ["/revisions/1", "/diff/1..2"]) {
    const history = await request.get(article + path, {
      headers: { ...documentHeaders, "x-wg-article-document": "1" }
    });
    expect(history.ok()).toBe(true);
  }
  expect(await loads()).toBe(before + 1);
});

test("saved, signed-in and non-document requests still stream a loading view", async ({ request }) => {
  for (const headers of [
    { ...documentHeaders, "x-wg-saved": "1" },
    { ...documentHeaders, cookie: "wg_session=audio-test" },
    { "sec-fetch-dest": "empty" }
  ]) {
    const response = await request.get("/GalleryDelay0100", { headers });
    const html = await response.text();
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("<h1>Reading</h1>");
  }
});
