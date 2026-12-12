// Run against the production build with the Playwright fixture server running.
// PERF_CASES is a JSON object mapping safe labels to paths on PERF_ORIGIN.
// PERF_AUTH=1 reads one session cookie from stdin. Output is JSON Lines with
// labels and measurements only. Use click, hover or focus for library cases.
// PERF_PROFILE=local adds 40 ms latency at 25 Mbps. With the fixture server,
// PERF_REOPEN=saved or fresh times a library click to each supplied article.
import { readFileSync } from "node:fs";
import { chromium } from "@playwright/test";

const origin = new URL(process.env.PERF_ORIGIN || "http://127.0.0.1:4310").origin;
const cases = Object.entries(JSON.parse(process.env.PERF_CASES || JSON.stringify({
  home: "/", image: "/GalleryRaster001", diagram: "/GalleryMermaid01",
  text: "/GalleryReading01"
})));
const cookie = process.env.PERF_AUTH ? readFileSync(0, "utf8").trim() : "";
const mobile = Boolean(process.env.PERF_MOBILE);
const reopen = process.env.PERF_REOPEN;
if (reopen && (!["saved", "fresh"].includes(reopen) || new URL(origin).hostname !== "127.0.0.1")) {
  throw Error("Reopen tests use the local fixture server");
}
const rounds = Number(process.env.PERF_ROUNDS || 7);
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function trial(browser, label, path, round) {
  const url = new URL(path, origin);
  if (url.origin !== origin || !/^[\w-]+$/.test(label)) throw Error("Invalid benchmark case");
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
    : { viewport: { width: 1365, height: 900 } });
  if (cookie) await context.addCookies([{ name: "wg_session", value: cookie, url: origin, httpOnly: true }]);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  if (mobile) {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: 100, downloadThroughput: 625000, uploadThroughput: 250000
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  if (!mobile && process.env.PERF_PROFILE === "local") {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency: 40, downloadThroughput: 3125000, uploadThroughput: 1250000
    });
  }
  if (reopen === "saved") {
    await page.goto(url.href);
    await page.locator("main:not([aria-busy]) article").first().waitFor({ timeout: 10000 });
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.waitForFunction(async id => {
      if (!navigator.serviceWorker.controller) return false;
      const cache = await caches.open("waveygist-content-v1");
      if (!(await cache.keys()).some(request => new URL(request.url).pathname.startsWith("/api/gists/" + id + "/"))) return false;
      return new Promise(resolve => {
        const open = indexedDB.open("waveygist-offline");
        open.onupgradeneeded = () => open.transaction.abort();
        open.onerror = () => resolve(false);
        open.onsuccess = () => {
          const keys = open.result.transaction("entries").objectStore("entries").getAllKeys();
          keys.onsuccess = () => resolve(keys.result.some(key => key.startsWith("gist:" + id + ":")));
          open.result.close();
        };
      });
    }, url.pathname.slice(1), { timeout: 10000, polling: 100 });
  } else if (reopen === "fresh") {
    await page.addInitScript(id => localStorage.setItem("waveygist:recently-viewed:v1", JSON.stringify([{
      id, title: "Timing fixture", author_name: "Test", revision_number: 1, viewed_at: new Date().toISOString()
    }])), url.pathname.slice(1));
  }
  const images = new Map();
  let requests = 0;
  let start;
  cdp.on("Network.requestWillBeSent", e => {
    start ??= e.timestamp;
    requests++;
    if (/^\/api\/(?:v1\/)?images\//.test(new URL(e.request.url).pathname)) {
      images.set(e.requestId, { type: e.type, start: Math.round(1000 * (e.timestamp - start)) });
    }
  });
  cdp.on("Network.responseReceived", e => {
    const img = images.get(e.requestId);
    if (img) img.cache = e.response.headers["x-vercel-cache"] || (e.response.fromServiceWorker ? "worker" : null);
  });
  cdp.on("Network.loadingFinished", e => {
    const img = images.get(e.requestId);
    if (img) Object.assign(img, { bytes: e.encodedDataLength, end: Math.round(1000 * (e.timestamp - start)) });
  });
  await page.addInitScript(() => {
    const m = window.measurements = { shift: 0 };
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) {
        m.lcp = Math.round(e.startTime);
        m.element = e.element?.tagName;
      }
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) m.shift += e.value;
    }).observe({ type: "layout-shift", buffered: true });
    addEventListener("click", () => { m.clicked = performance.now(); }, { capture: true, once: true });
    const frame = () => {
      const now = Math.round(performance.now());
      const article = document.querySelector("main:not([aria-busy]) :is(article.markdown-body,.gist-code-view,.gist-files)");
      const target = article || document.querySelector(".home-intro,.home-shell-authenticated .library-link,.settings-title");
      if (!m.visible && target?.getBoundingClientRect().height) m.visible = now;
      if (!m.preview && document.querySelector('main[aria-busy] :is(article,.gist-code-view,.gist-files)')?.getClientRects().length) m.preview = now;
      if (!m.article && article?.getBoundingClientRect().height) m.article = now;
      if (!m.diagram && document.querySelector(".js-mermaid-render-output svg")) m.diagram = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.goto(reopen ? origin : url.href, { timeout: 25000 });
  if (reopen || ["click", "hover", "focus"].includes(label)) {
    const link = page.locator(".library-link").nth(Number(process.env.PERF_ROW || 0));
    await link.waitFor({ timeout: 5000 });
    await delay(580);
    if (!reopen && label !== "click") {
      if (label === "focus") await link.focus();
      else await link.hover();
      await delay(450);
    }
    if (label === "focus" && !reopen) await link.press("Enter");
    else if (mobile) await link.tap({ timeout: 5000 });
    else await link.click({ timeout: 5000 });
    await page.waitForFunction(() => window.measurements.article, null, { timeout: 6000 });
  }
  await delay(mobile ? 4000 : ["diagram", "image"].includes(label) ? 1900 : 850);
  const metrics = await page.evaluate(() => {
    const m = window.measurements;
    const nav = performance.getEntriesByType("navigation")[0];
    const resources = performance.getEntriesByType("resource");
    const bytes = ext => resources.filter(r => new URL(r.name).pathname.endsWith(ext))
      .reduce((sum, r) => sum + r.encodedBodySize, 0);
    const route = resources.filter(r => new URL(r.name).pathname === location.pathname);
    return {
      ...m, shift: +m.shift.toFixed(4), signed: !!document.querySelector(".app-identity-link"),
      ttfb: Math.round(nav.responseStart), end: Math.round(nav.responseEnd),
      fcp: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      html: nav.encodedBodySize, js: bytes(".js"), css: bytes(".css"),
      ...(m.clicked && {
        clickToArticle: Math.round(m.article - m.clicked),
        clickToPreview: m.preview ? Math.round(m.preview - m.clicked) : null,
        routeEnds: route.map(r => Math.round(r.responseEnd - m.clicked))
      })
    };
  });
  if (cookie && !metrics.signed) throw Error("Missing session");
  return { label, round, mobile, reopen, ...metrics, requests, images: [...images.values()] };
}

for (let i = 0; i < rounds; i++) {
  for (let j = 0; j < cases.length; j++) {
    const [label, path] = cases[(j + i) % cases.length];
    const browser = await chromium.launch();
    try {
      console.log(JSON.stringify(await trial(browser, label, path, i + 1)));
    } catch (error) {
      console.error("Measurement failed", label, i + 1, error.name);
      process.exitCode = 1;
    } finally {
      await browser.close();
    }
  }
}
