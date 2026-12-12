import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "standalone", { value: true });
    const recent = {
      id: "GalleryAudio0001", title: "From <b>this</b> device", author_name: "Test author",
      revision_number: 1, viewed_at: new Date().toISOString()
    };
    localStorage.setItem("waveygist:recently-viewed:v1", JSON.stringify([
      { ...recent, id: "/elsewhere.example", title: "Invalid link" }, recent
    ]));
    localStorage.setItem("waveygist:offline-identity:v1", JSON.stringify({ name: "Former owner" }));
  });
});

test("a standalone start has usable recent links before any Next scripts run", async ({ page }) => {
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/_next/static/**/*.js*", async route => {
    await waiting;
    await route.continue();
  });
  await page.goto("/", { waitUntil: "commit" });
  try {
    const link = page.locator("[data-recent-preview] a");
    await expect(link.locator(".library-title")).toHaveText("From <b>this</b> device");
    await expect(link).toHaveAttribute("href", "/GalleryAudio0001");
    await expect(link.locator("b")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("Former owner");
  } finally {
    resume();
  }
  await expect(page.locator("[data-recent-preview]")).toHaveCount(0);
  await expect(page.locator(".library-link")).toHaveCount(1);
  await expect(page.locator(".library-title")).toHaveText("From <b>this</b> device");
});

test("a signed-in launch shows only recent history until account verification", async ({ page, context }) => {
  await context.addCookies([{ name: "wg_session", value: "slow-start", url: "http://127.0.0.1:4310" }]);
  await page.goto("/", { waitUntil: "commit" });
  await expect(page.locator(".home-recent .library-link")).toBeVisible();
  await expect(page.locator(".app-identity, .library-tabs")).toHaveCount(0);
  await expect(page.locator(".app-identity")).toHaveText("Audio Test");
  await expect(page.getByRole("button", { name: "Refresh this page" })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "My gists" })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-recent-preview]")).toHaveCount(0);
  await expect(page.locator(".library-link")).toHaveCount(0);
});
