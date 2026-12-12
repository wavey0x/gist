import { expect, test } from "@playwright/test";

const documentHeaders = { "sec-fetch-dest": "document" };
const article = "/GalleryAudio0001";
const loads = async () => (await fetch("http://127.0.0.1:4311/article-loads")).json();

test("a fresh article is readable in the original HTML with bundled styles and share images", async ({ page }) => {
  const response = await page.goto("/GalleryDelay0400");
  expect(response?.ok()).toBe(true);
  const html = await response!.text();
  expect(html).toContain("<h1>Reading</h1>");
  expect(html).not.toMatch(/<main[^>]*aria-busy="true"/);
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

test("the article and metadata share one latest read and skip it on history routes", async ({ request }) => {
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
    expect(html).toMatch(/<main[^>]*aria-busy="true"/);
    expect(html).toContain("<h1>Reading</h1>");
  }
});

test("the first mobile article keeps its theme and layout while the full stylesheet downloads", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("theme", "dark"));
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/reader-*.css", async route => {
    await waiting;
    await route.continue();
  });
  const response = await page.goto("/GalleryDelay0100", { waitUntil: "commit" });
  const geometry = () => page.locator(".app-header, .page-header, article h1, article p:first-of-type")
    .evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height, color: getComputedStyle(node).color };
    }));
  let before;
  try {
    const article = page.locator("article h1");
    await expect(article).toBeVisible();
    await expect(article).toHaveCSS("font-size", "26px");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("body")).toHaveCSS("background-color", "rgb(17, 18, 18)");
    expect(await response?.headerValue("link")).toMatch(/reader-[a-f0-9]+\.css>; rel=preload; as=style/);
    before = await geometry();
  } finally {
    resume();
  }
  await expect(page.locator("#reader-styles")).toHaveAttribute("media", "all");
  expect(await geometry()).toEqual(before);
  await expect(page.locator('link[href*="_next"][href*=".css"]')).toHaveCount(0);
});

test("math still loads the renderer and its styles together", async ({ page }) => {
  await page.goto("/GalleryMath00001");
  await expect(page.locator(".math-render")).toHaveAttribute("data-math-state", "rendered");
  await expect(page.locator(".katex-html")).toBeVisible();
  await expect(page.locator(".katex")).toHaveCSS("font-family", /KaTeX_Main/);
});

test.describe("direct article HTML", () => {
  test.use({ javaScriptEnabled: false });

  test("the reader and header are visible without a script to reveal them", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/GalleryDelay0400");
    await expect(page.getByRole("link", { name: "waveygist home" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Log in" })).toBeVisible();
    const title = page.getByRole("heading", { name: "Reading" });
    await expect(title).toBeVisible();
    await expect(title).toHaveCSS("font-size", "26px");
  });
});
