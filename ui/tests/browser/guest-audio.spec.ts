import { expect, test } from "@playwright/test";

const id = "GalleryAudioGuest01";
const api = "http://127.0.0.1:4311";
const narration = `${api}/api/v1/gists/${id}/revisions/1/narration`;

test("guests generate once and play the shared recording without a playlist", async ({ page, request }) => {
  await request.post(`${api}/guest-audio/reset`);
  const posts: string[] = [];
  const queue: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url() === narration) posts.push(req.url());
    if (req.url().includes("/api/me/listen-queue")) queue.push(req.method());
  });

  await page.goto(`/${id}`);
  const listen = page.getByRole("button", { name: "Listen to article" });
  await expect(listen).toBeEnabled();
  expect(posts).toHaveLength(0);
  await listen.click();
  await expect(page.getByRole("button", { name: "Preparing article audio" })).toBeVisible();
  const play = page.getByRole("button", { name: "Play article audio" });
  await expect(play).toBeEnabled();
  await play.click();
  const audio = page.locator("audio");
  await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentTime)).toBeGreaterThan(0);
  await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.currentSrc)).toMatch(/^blob:/);

  await page.goto(`/${id}/revisions/1`);
  await expect(play).toBeEnabled();
  expect(posts).toHaveLength(1);
  expect(queue).toEqual([]);
});

test("guests see the generation limit and can still play existing recordings", async ({ page, request }) => {
  await request.post(`${api}/guest-audio/reset?limited`);
  await page.goto(`/${id}`);
  await page.getByRole("button", { name: "Listen to article" }).click();
  await expect(page.getByText(/3 new recordings.*24 hours/)).toBeVisible();
  await request.post(`${api}/guest-audio/reset?limited&ready`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Play article audio" })).toBeEnabled();
});
