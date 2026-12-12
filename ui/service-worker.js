// An installed worker keeps the security policy this file was served with,
// and browsers reinstall it only when these bytes change. Raise the revision
// whenever the policy in proxy.ts allows a new host.
// Policy revision: 2 (audio served from the API origin).
// The build embeds SHELL_ASSETS and SHELL_CACHE from the installed files.
const CONTENT_CACHE = "waveygist-content-v1";
const AUDIO_CACHE = "waveygist-audio-v1";
const SHELL_URL = "/offline-shell.html";
// Give the live document a short head start to supply its streaming shell.
// A slow connection still gets the full eight seconds to finish checking.
const SAVED_HEADER_BUDGET_MS = 110;
const NAVIGATION_TIMEOUT_MS = 8000;
// If headers were slow, let the reconnect navigation wait for them normally.
// Store only a short cooldown, never the HTML or credentials from that request.
let reconnecting = null;
const GIST_PATH_RE = /^\/[A-Za-z0-9]{16,64}(?:\/.*)?$/;
const RAW_PATH_RE = /^\/([A-Za-z0-9]{16,64})(?:\/revisions\/([1-9][0-9]*))?\/raw(?:\/([^/]+))?\/?$/;
const IMAGE_PATH_RE = /^\/api\/images\/img_[A-Za-z0-9_-]{16,64}$/;
const AUDIO_PATH_RE =
  /^\/api\/gists\/[A-Za-z0-9]{16,64}\/revisions\/[1-9][0-9]*\/narration\/audio$/;
const SUPPORTED_TYPES = new Set([
  "gist.published",
  "gist.updated",
  "narration.ready"
]);
const FALLBACK_NOTIFICATION = {
  title: "waveygist alert",
  body: "Open waveygist to view the update.",
  path: "/",
  tag: "waveygist-alert"
};

function safePath(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 300 ||
    !value.startsWith("/") ||
    value.startsWith("//")
  ) {
    return null;
  }
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  } catch {
    return null;
  }
}

function safeString(value, maxLength) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength
    ? value
    : null;
}

function notificationFromEvent(event) {
  try {
    const payload = event.data?.json();
    if (
      !payload ||
      typeof payload !== "object" ||
      !SUPPORTED_TYPES.has(payload.type)
    ) {
      return FALLBACK_NOTIFICATION;
    }
    const title = safeString(payload.title, 100);
    const body = safeString(payload.body, 160);
    const path = safePath(payload.path);
    const tag = safeString(payload.tag, 200);
    if (!title || !body || !path || !tag) {
      return FALLBACK_NOTIFICATION;
    }
    return { title, body, path, tag };
  } catch {
    return FALLBACK_NOTIFICATION;
  }
}

function isShellAsset(url) {
  return url.origin === self.location.origin && !url.search && Object.hasOwn(SHELL_ASSETS, url.pathname);
}

async function installShell() {
  const cache = await caches.open(SHELL_CACHE);
  const requests = Object.entries(SHELL_ASSETS).map(([path, integrity]) =>
    new Request(new URL(path, self.location.origin), { cache: "reload", integrity })
  );
  // A failed install must leave the previous worker and all its files usable.
  await cache.addAll(requests);
  await self.skipWaiting();
}

function isOfflineNavigation(url) {
  return (
    url.origin === self.location.origin &&
    (url.pathname === "/" ||
      url.pathname === "/me" ||
      url.pathname === "/login" ||
      GIST_PATH_RE.test(url.pathname))
  );
}

function readRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The existing primary key already groups all revisions of one article.
// Do not create an empty database before the app has created its stores.
async function savedKeys(gistId) {
  const open = indexedDB.open("waveygist-offline");
  open.onupgradeneeded = () => open.transaction.abort();
  const database = await readRequest(open);
  try {
    const store = database.transaction("entries").objectStore("entries");
    const prefix = gistId ? `gist:${gistId}:` : "gist:";
    const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
    return await readRequest(store.getAllKeys(range, gistId ? undefined : 1));
  } finally {
    database.close();
  }
}

async function savedRender(gistId, revision) {
  const cache = await caches.open(CONTENT_CACHE);
  const revisions = revision ? [revision] : (await savedKeys(gistId))
    .map(key => Number(key.split(":")[2])).sort((a, b) => b - a);
  for (const number of revisions) {
    const response = await cache.match(`/api/gists/${gistId}/revisions/${number}/render`);
    if (response) return response;
  }
  return null;
}

async function hasSavedCopy(url) {
  if (!GIST_PATH_RE.test(url.pathname)) return (await savedKeys()).length > 0;
  return Boolean(await savedRender(url.pathname.split("/")[1]));
}

// Keep the early loading shell on a saved article reload. The server can't
// see the device's cache, so send a hint only for the latest article route.
async function fetchNavigation(request, saved) {
  if (await saved) {
    const headers = new Headers(request.headers);
    headers.set("x-wg-saved", "1");
    return fetch(request, { headers });
  }
  return fetch(request);
}

async function savedRawResponse(url) {
  const [, gistId, revision, encodedFilename] = RAW_PATH_RE.exec(url.pathname);
  const headers = {
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store"
  };
  try {
    const response = await savedRender(gistId, revision);
    if (response) {
      const payload = await response.json();
      const filename = encodedFilename ? decodeURIComponent(encodedFilename) : payload.primary_file;
      const file = Object.hasOwn(payload.files, filename) ? payload.files[filename] : null;
      if (!file || typeof file.content !== "string") {
        return new Response("Not found\n", { status: 404, headers });
      }
      return new Response(file.content, { headers: {
        ...headers,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(filename)}`
      } });
    }
  } catch { /* Keep unavailable Raw pages plain text too. */ }
  return new Response("This file is not saved offline. Reconnect and try again.\n", {
    status: 503, headers
  });
}

// No live headers yet. Stream only the trusted static shell, then a signal
// when the live request settles. Never cache or splice in personalized HTML.
// Closing the stream releases DOMContentLoaded and the offline controls.
async function checkingResponse(shell, result, url) {
  const html = await shell.text();
  const encoder = new TextEncoder();
  const headers = new Headers(shell.headers);
  for (const name of ["Content-Length", "Content-Encoding", "ETag"]) headers.delete(name);
  headers.set("Cache-Control", "no-store");
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(html.split("</body>")[0]
        .replace('<body class="offline-shell">', '<body class="offline-shell" data-checking>')
        .replace('<script defer ', '<script async ')
        .replace('disabled>Offline<', 'disabled>Updating…<')));
      const response = await result.catch(() => null);
      if (response?.ok || response?.status === 404) {
        reconnecting = { path: url.pathname, until: Date.now() + NAVIGATION_TIMEOUT_MS };
        controller.enqueue(encoder.encode('<template id="live-ready"></template>'));
      }
      void response?.body?.cancel().catch(() => {});
      controller.close();
    }
  });
  return new Response(body, { headers });
}

async function navigationResponse(networkResponse, url, saved) {
  const fallbackResponse = async () => RAW_PATH_RE.test(url.pathname)
    ? savedRawResponse(url)
    : (await caches.open(SHELL_CACHE)).match(SHELL_URL);
  let timer, headerTimer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS);
  });
  try {
    if (self.navigator?.onLine === false && (await saved || await hasSavedCopy(url))) {
      const offline = await fallbackResponse();
      if (offline) {
        return offline;
      }
    }
    const result = Promise.race([networkResponse, timedOut]);
    const retry = reconnecting?.path === url.pathname && Date.now() < reconnecting.until;
    if (retry) reconnecting = null;
    if (await saved && !retry) {
      const budget = new Promise(resolve => {
        headerTimer = setTimeout(() => resolve(null), SAVED_HEADER_BUDGET_MS);
      });
      const early = await Promise.race([result, budget]);
      if (early) return early;
      const shell = await fallbackResponse();
      if (shell) {
        const deadline = timer;
        timer = undefined;
        return await checkingResponse(shell, result.finally(() => clearTimeout(deadline)), url);
      }
    }
    const response = await result;
    if (response) {
      return response;
    }
    const fallback = (await hasSavedCopy(url)) ? await fallbackResponse() : null;
    return fallback ?? (await networkResponse);
  } catch {
    return (await fallbackResponse()) ?? Response.error();
  } finally {
    clearTimeout(headerTimer);
    clearTimeout(timer);
  }
}

function copyMediaHeaders(response, length) {
  const headers = new Headers();
  for (const name of ["content-type", "etag", "last-modified"]) {
    const value = response.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(length));
  return headers;
}

function parseSingleRange(value, size) {
  if (
    typeof value !== "string" ||
    !value.startsWith("bytes=") ||
    value.includes(",")
  ) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) {
    return null;
  }
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return null;
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      start >= size
    ) {
      return null;
    }
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

async function cachedAudioResponse(request) {
  const cache = await caches.open(AUDIO_CACHE);
  const response = await cache.match(request.url);
  if (!response) {
    return null;
  }
  return mediaResponse(request, response);
}

async function mediaResponse(request, response) {
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader && request.method === "GET") {
    return response;
  }
  // The cache writer saves the verified size, so HEAD needs no body read.
  const size = Number(response.headers.get("content-length"));
  if (!rangeHeader) {
    return new Response(null, {
      status: 200,
      headers: copyMediaHeaders(response, size)
    });
  }
  const range = parseSingleRange(rangeHeader, size);
  if (!range) {
    const headers = copyMediaHeaders(response, 0);
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const length = range.end - range.start + 1;
  const headers = copyMediaHeaders(response, length);
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  return new Response(
    request.method === "HEAD"
      ? null
      : (await response.blob()).slice(range.start, range.end + 1),
    { status: 206, headers }
  );
}

// Controlled tabs and the native media element can join a full-file fetch
// already in progress. Ordinary media requests still stream directly.
const audioDownloads = new Map();

async function networkAudio(request) {
  if (request.credentials === "omit" || request.headers.has("authorization") ||
      request.headers.has("if-range") || request.headers.has("if-none-match") ||
      request.headers.has("if-modified-since")) {
    return fetch(request);
  }
  const fullDownload = request.method === "GET" && !request.headers.has("range") &&
    request.headers.get("accept") === "audio/mpeg";
  let download = audioDownloads.get(request.url);
  // Native playback can stream immediately during next-track prefetch.
  // Only an offline save takes over a simultaneous native media request.
  if (!fullDownload && !download?.offline) return fetch(request);
  if (!download) {
    const controller = new AbortController();
    const result = fetch(request, { signal: controller.signal }).then(async response => {
      const body = response.body ? await response.blob() : null;
      const headers = new Headers(response.headers);
      if (body && !headers.has("content-length")) headers.set("Content-Length", String(body.size));
      return { body, headers, status: response.status };
    });
    download = { controller, result, readers: 0, offline: request.headers.has("x-offline-save") };
    audioDownloads.set(request.url, download);
  }

  download.readers++;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    if (--download.readers === 0) {
      if (audioDownloads.get(request.url) === download) audioDownloads.delete(request.url);
      download.controller.abort();
    }
  }
  request.signal.addEventListener("abort", release, { once: true });
  try {
    if (request.signal.aborted) release();
    const { body, headers, status } = await download.result;
    request.signal.throwIfAborted();
    const response = new Response(request.method === "HEAD" ? null : body, { headers, status });
    return status === 200 ? mediaResponse(request, response) : response;
  } finally {
    request.signal.removeEventListener("abort", release);
    release();
  }
}

async function networkWithCachedFallback(request, cacheName, ignoreSearch = false) {
  try {
    return await fetch(request);
  } catch (error) {
    const cached = await (await caches.open(cacheName)).match(request.url, { ignoreSearch });
    if (cached) {
      return cached;
    }
    throw error;
  }
}

async function currentShellAsset(request) {
  const cache = await caches.open(SHELL_CACHE);
  // The reader must boot even if the network is hanging, not just offline.
  const local = await cache.match(request);
  if (local) return local;
  const integrity = SHELL_ASSETS[new URL(request.url).pathname];
  const response = await fetch(new Request(request, { cache: "no-cache", integrity }));
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(installShell());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("waveygist-shell") && name !== SHELL_CACHE) {
          await caches.delete(name);
        }
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);

  if (request.method === "POST" && url.origin === self.location.origin &&
      (url.pathname === "/logout" || url.pathname === "/api/auth/session")) {
    audioDownloads.clear();
  }

  if (
    request.method === "GET" &&
    request.mode === "navigate" &&
    isOfflineNavigation(url)
  ) {
    const saved = /^\/[A-Za-z0-9]{16,64}$/.test(url.pathname)
      ? hasSavedCopy(url).catch(() => false) : false;
    const networkResponse = fetchNavigation(request, saved);
    event.respondWith(navigationResponse(networkResponse, url, saved));
    // Offline mode may select the shell before the fetch rejects.
    void networkResponse.catch(() => {});
    return;
  }

  if (request.method === "GET" && isShellAsset(url)) {
    event.respondWith(currentShellAsset(request));
    return;
  }

  if (
    (request.method === "GET" || request.method === "HEAD") &&
    url.origin === self.location.origin &&
    AUDIO_PATH_RE.test(url.pathname)
  ) {
    event.respondWith(
      cachedAudioResponse(request).then((response) => response ?? networkAudio(request))
    );
    return;
  }

  if (
    request.method === "GET" &&
    url.origin === self.location.origin &&
    IMAGE_PATH_RE.test(url.pathname)
  ) {
    event.respondWith(networkWithCachedFallback(request, CONTENT_CACHE, true));
  }
});

self.addEventListener("push", (event) => {
  const notification = notificationFromEvent(event);
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(notification.title, {
        body: notification.body,
        tag: notification.tag,
        icon: "/icons/icon-192.png",
        data: { path: notification.path }
      });
      const unread = await self.registration.getNotifications();
      await self.navigator.setAppBadge?.(unread.length).catch(() => undefined);
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = safePath(event.notification.data?.path) ?? "/";
  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(async (windowClients) => {
        const targetUrl = new URL(path, self.location.origin).href;
        const target = windowClients.find(
          (windowClient) => windowClient.url === targetUrl
        );
        if (target) {
          return target.focus();
        }
        const existing = windowClients[0];
        if (existing && "navigate" in existing) {
          try {
            const navigated = await existing.navigate(targetUrl);
            if (navigated) {
              return navigated.focus();
            }
          } catch {
            // Opening a new window is the fallback.
          }
        }
        return self.clients.openWindow(targetUrl);
      })
  );
});
