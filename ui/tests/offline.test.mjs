import { buildWorker } from "../scripts/prepare-worker.mjs";
import { stylesheets } from "../scripts/reader-styles.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const workerSource = await buildWorker();
const shellName = /const SHELL_CACHE = "([^"]+)"/.exec(workerSource)[1];
const shellHtml = await readFile(
  new URL("../public/offline-shell.html", import.meta.url),
  "utf8"
);
const shellScript = await readFile(
  new URL("../public/offline-shell.js", import.meta.url),
  "utf8"
);
const shellStyles = await readFile(
  new URL("../public/offline-shell.css", import.meta.url),
  "utf8"
);
const rootLayout = await readFile(
  new URL("../app/layout.tsx", import.meta.url),
  "utf8"
);

function workerHarness(fetchImpl) {
  const listeners = new Map();
  const stores = new Map();
  const revisions = new Set();
  const succeed = result => {
    const request = { result };
    queueMicrotask(() => request.onsuccess());
    return request;
  };
  const entries = {
    getAllKeys(range, count) {
      assert.ok(range.lower.startsWith("gist:"));
      return succeed([...revisions].filter(key =>
        key >= range.lower && key <= range.upper
      ).slice(0, count ?? revisions.size));
    }
  };
  const addedAssets = [];
  const addedCacheModes = [];
  let skipWaitingCalls = 0;

  function storeFor(name) {
    let store = stores.get(name);
    if (!store) {
      store = new Map();
      stores.set(name, store);
    }
    return store;
  }

  const caches = {
    async open(name) {
      const store = storeFor(name);
      return {
        async addAll(assets) {
          for (const asset of assets) {
            const request =
              typeof asset === "string"
                ? new Request(new URL(asset, "https://gist.wavey.info"))
                : asset;
            const url = new URL(request.url);
            const path = `${url.pathname}${url.search}`;
            assert.match(request.integrity, /^sha256-/);
            addedAssets.push(path);
            addedCacheModes.push(request.cache);
            store.set(request.url, new Response(`cached:${path}`));
          }
        },
        async delete(value) {
          const key = typeof value === "string" ? value : value.url;
          return store.delete(new URL(key, "https://gist.wavey.info").href);
        },
        async keys() {
          return [...store.keys()].map((url) => new Request(url));
        },
        async match(value, options = {}) {
          const key = typeof value === "string" ? value : value.url;
          const url = new URL(key, "https://gist.wavey.info");
          if (options.ignoreSearch) {
            for (const [stored, response] of store) {
              const candidate = new URL(stored);
              if (candidate.origin === url.origin && candidate.pathname === url.pathname) return response.clone();
            }
          }
          return store.get(url.href)?.clone();
        },
        async put(value, response) {
          const key = typeof value === "string" ? value : value.url;
          const saved = /gists\/(\w+)\/revisions\/(\d+)\/render$/.exec(key);
          if (saved) revisions.add(`gist:${saved[1]}:${saved[2]}`);
          store.set(
            new URL(key, "https://gist.wavey.info").href,
            response.clone()
          );
        }
      };
    },
    async delete(name) {
      return stores.delete(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async match(value) {
      const key = typeof value === "string" ? value : value.url;
      const url = new URL(key, "https://gist.wavey.info").href;
      for (const store of stores.values()) {
        const response = store.get(url);
        if (response) {
          return response.clone();
        }
      }
      return undefined;
    }
  };

  const context = vm.createContext({
    indexedDB: {
      open() {
        return succeed({
          transaction: () => ({ objectStore: () => entries }),
          close() {}
        });
      }
    },
    IDBKeyRange: { bound: (lower, upper) => ({ lower, upper }) },
    AbortController,
    ArrayBuffer,
    Headers,
    Request,
    ReadableStream,
    TextEncoder,
    Response,
    setTimeout,
    clearTimeout,
    Set,
    Uint8Array,
    URL,
    caches,
    fetch:
      fetchImpl ??
      (async () => {
        throw new TypeError("offline");
      }),
    self: {
      skipWaiting: async () => {
        skipWaitingCalls += 1;
      },
      clients: {
        claim: async () => undefined
      },
      location: { origin: "https://gist.wavey.info" },
      addEventListener(type, listener) {
        listeners.set(type, listener);
      }
    }
  });
  new vm.Script(workerSource, { filename: "sw.js" }).runInContext(context);
  return {
    addedAssets,
    addedCacheModes,
    caches,
    context,
    listeners,
    get skipWaitingCalls() {
      return skipWaitingCalls;
    }
  };
}

test("the static offline shell has syntax-valid external assets", () => {
  assert.doesNotThrow(
    () => new vm.Script(shellScript, { filename: "offline-shell.js" })
  );
  assert.match(shellHtml, /href="\/github-markdown\.css"/);
  assert.match(shellHtml, /href="\/markdown-theme\.css"/);
  assert.match(shellHtml, /href="\/app\.css"/);
  assert.match(shellHtml, /href="\/syntax\.css"/);
  assert.match(shellHtml, /href="\/offline-shell\.css"/);
  assert.match(shellHtml, /src="\/offline-shell\.js"/);
  assert.doesNotMatch(shellHtml, /[?&]v=/);
  assert.doesNotMatch(rootLayout, /STYLE_VERSION|\.css\?v=/);
  assert.doesNotMatch(workerSource, /SHELL_VERSION|SHELL_QUERY|[?&]v=/);
  assert.doesNotMatch(shellHtml, /<script(?![^>]*\bsrc=)/);
});

test("online and offline readers share product styles and player markup", () => {
  assert.match(rootLayout, /reader-styles.generated.json/);
  const offline = [...shellHtml.matchAll(/href="\/(.+?\.css)"/g)];
  assert.deepEqual(
    stylesheets,
    offline.map(match => match[1]).filter(name => name !== "offline-shell.css")
  );
  assert.doesNotMatch(shellStyles, /\.article-audio-overlay\s*\{/);
  assert.doesNotMatch(shellStyles, /\.app-header\s*\{/);
  assert.doesNotMatch(shellStyles, /:root(?:\[[^\]]+\])?\s*\{/);
  assert.doesNotMatch(shellScript, /\.controls\s*=\s*true/);
  assert.match(shellScript, /className: "article-audio-overlay"/);
  assert.match(shellScript, /className\s*=\s*"article-audio-engine"/);
  assert.match(shellScript, /className: "page-header page-header-no-brand"/);
});

test("offline controls preserve every cache-supported reader interaction", () => {
  assert.match(shellScript, /function codeCopyControl\(/);
  assert.match(shellScript, /className: "history-control"/);
  assert.match(shellScript, /className: "gist-file-actions"/);
  assert.match(shellScript, /"gist-file-action gist-file-copy"/);
  assert.match(shellScript, /View raw file/);
  assert.match(shellScript, /View rendered file/);
  assert.match(shellScript, /function wrapButton\(/);
  assert.match(shellScript, /function addMarkdownWrapControls\(/);
  assert.match(shellScript, /This revision isn’t saved offline/);
  assert.match(shellScript, /Diff requires a connection/);
  assert.match(shellScript, /article-audio-overlay-docked/);
  assert.match(shellScript, /Audio could not be played\./);
  assert.match(shellHtml, /class="app-nav" aria-label="Site"/);
});

test("reconnection is verified and never interrupts active audio", () => {
  assert.match(shellScript, /method: "HEAD"/);
  assert.match(shellScript, /cache: "no-store"/);
  assert.match(shellScript, /!pullingRefresh && !audioIsPlaying\(\) && Date\.now\(\) - lastReload/);
  assert.match(shellHtml, /class="app-offline-status offline-status"[^>]*disabled/);
});

test("install precaches the complete canonical shell", async () => {
  const harness = workerHarness();
  let completion;
  harness.listeners.get("install")({
    waitUntil(value) {
      completion = value;
    }
  });
  await completion;

  assert.deepEqual(harness.addedAssets, [
    "/offline-shell.html",
    "/offline-shell.css",
    "/offline-shell.js",
    "/gallery-viewer.mjs",
    "/standalone-navigation.mjs",
    "/pull-refresh.mjs",
    "/icons/icon-192.png",
    "/icons/icon-512.png",
    "/github-markdown.css",
    "/markdown-theme.css",
    "/app.css",
    "/syntax.css",
    "/gallery-model.mjs",
    "/code-lines.mjs",
    "/map-block.mjs",
    "/offline-table-migration.mjs",
    "/gallery-viewer.css",
    "/vendor/photoswipe/photoswipe.esm.js",
    "/vendor/photoswipe/photoswipe.css"
  ]);
  assert.deepEqual(
    harness.addedCacheModes,
    harness.addedAssets.map(() => "reload")
  );
  assert.equal(harness.skipWaitingCalls, 1);
});

test("activation keeps only the canonical shell cache", async () => {
  const harness = workerHarness();
  await harness.caches.open(shellName);
  await harness.caches.open("waveygist-shell-stale");
  await harness.caches.open("waveygist-content-v1");
  await harness.caches.open("waveygist-audio-v1");

  let completion;
  harness.listeners.get("activate")({
    waitUntil(value) {
      completion = value;
    }
  });
  await completion;

  assert.deepEqual((await harness.caches.keys()).sort(), [
    "waveygist-audio-v1",
    "waveygist-content-v1",
    shellName
  ]);
});

test("offline gist navigation falls back to the cached shell", async () => {
  const harness = workerHarness();
  let installCompletion;
  harness.listeners.get("install")({
    waitUntil(value) {
      installCompletion = value;
    }
  });
  await installCompletion;

  let responsePromise;
  let refreshCompletion;
  harness.listeners.get("fetch")({
    request: {
      method: "GET",
      mode: "navigate",
      url: "https://gist.wavey.info/AbCdEf0123456789"
    },
    respondWith(value) {
      responsePromise = value;
    },
    waitUntil(value) {
      refreshCompletion = value;
    }
  });

  const response = await responsePromise;
  await refreshCompletion;
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "cached:/offline-shell.html");
});

test("a stalled navigation opens a saved gist from the shell", async () => {
  const harness = workerHarness();
  let installCompletion;
  harness.listeners.get("install")({
    waitUntil(value) {
      installCompletion = value;
    }
  });
  await installCompletion;
  const content = await harness.context.caches.open("waveygist-content-v1");
  await content.put(
    "https://gist.wavey.info/api/gists/AbCdEf0123456789/revisions/1/render",
    new Response("{}")
  );
  harness.context.fetch = () => new Promise(() => {});

  let responsePromise;
  harness.listeners.get("fetch")({
    request: {
      method: "GET",
      mode: "navigate",
      url: "https://gist.wavey.info/AbCdEf0123456789"
    },
    respondWith(value) {
      responsePromise = value;
    },
    waitUntil() {}
  });

  const response = await responsePromise;
  assert.equal(await response.text(), "cached:/offline-shell.html");
});

test("offline Raw preserves the requested file and revision without app framing", async () => {
  const harness = workerHarness();
  const cache = await harness.caches.open("waveygist-content-v1");
  const id = "AbCdEf0123456789";
  for (const revision of [1, 2, 10]) {
    await cache.put(`/api/gists/${id}/revisions/${revision}/render`, new Response(JSON.stringify({
      primary_file: "README.md",
      files: {
        "README.md": { content: `# Revision ${revision}\n` },
        "data sample.json": { content: `{"revision":${revision}}\n` }
      }
    })));
  }
  async function navigate(path) {
    let response;
    harness.listeners.get("fetch")({
      request: { method: "GET", mode: "navigate", url: `https://gist.wavey.info/${id}${path}` },
      respondWith(value) { response = value; },
      waitUntil() {}
    });
    return response;
  }
  const pinned = await navigate("/revisions/2/raw/data%20sample.json");
  assert.equal(pinned.status, 200);
  assert.equal(pinned.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(pinned.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await pinned.text(), '{"revision":2}\n');
  assert.equal(await (await navigate("/raw")).text(), "# Revision 10\n");
  assert.equal((await navigate("/revisions/3/raw")).status, 503);
  assert.equal((await navigate("/raw/missing.json")).status, 404);
  assert.equal((await navigate("/raw/__proto__")).status, 404);
});

test("only saved latest documents get the streaming hint", async () => {
  const harness = workerHarness(async (_request, options) =>
    new Response(options?.headers.get("x-wg-saved") ?? "none")
  );
  const id = "AbCdEf0123456789";
  const content = await harness.caches.open("waveygist-content-v1");
  await content.put(`/api/gists/${id}/revisions/2/render`, new Response("{}"));
  async function hint(path) {
    let response;
    harness.listeners.get("fetch")({
      request: { method: "GET", mode: "navigate", url: `https://gist.wavey.info/${path}` },
      respondWith(value) { response = value; },
      waitUntil() {}
    });
    return (await response).text();
  }
  assert.equal(await hint(id), "1");
  assert.equal(await hint("OtherGist0000001"), "none");
  assert.equal(await hint(`${id}/revisions/2`), "none");
  assert.equal(await hint(`${id}/diff/1..2`), "none");
});

test("controlled navigations do not download the shell again", async () => {
  const harness = workerHarness(async () => new Response("online"));
  let responsePromise;
  let refreshCompletion;
  harness.listeners.get("fetch")({
    request: {
      method: "GET",
      mode: "navigate",
      url: "https://gist.wavey.info/AbCdEf0123456789"
    },
    respondWith(value) {
      responsePromise = value;
    },
    waitUntil(value) {
      refreshCompletion = value;
    }
  });

  assert.equal(await (await responsePromise).text(), "online");
  await refreshCompletion;
  assert.deepEqual(harness.addedAssets, []);
});

test("an incomplete shell never activates over the last working install", async () => {
  const harness = workerHarness();
  const previous = await harness.caches.open("waveygist-shell-old");
  await previous.put("/offline-shell.html", new Response("working"));
  const open = harness.caches.open;
  harness.caches.open = async name => {
    const cache = await open(name);
    if (name === shellName) cache.addAll = async () => { throw new Error("incomplete"); };
    return cache;
  };
  let installed;
  harness.listeners.get("install")({ waitUntil(promise) { installed = promise; } });
  await assert.rejects(installed, /incomplete/);
  assert.equal(harness.skipWaitingCalls, 0);
  assert.equal(await (await previous.match("/offline-shell.html")).text(), "working");
});

test("the saved reader can boot while requests are hanging", async () => {
  const assetUrl = "https://gist.wavey.info/app.css";
  const harness = workerHarness(async () => new Response("fresh"));
  const shellCache = await harness.caches.open(shellName);
  await shellCache.put(assetUrl, new Response("cached"));

  let responsePromise;
  harness.listeners.get("fetch")({
    request: new Request(assetUrl),
    respondWith(value) {
      responsePromise = value;
    }
  });
  assert.equal(await (await responsePromise).text(), "cached");
  assert.equal(await (await shellCache.match(assetUrl)).text(), "cached");

  harness.context.fetch = async () => {
    throw new TypeError("offline");
  };
  harness.listeners.get("fetch")({
    request: new Request(assetUrl),
    respondWith(value) {
      responsePromise = value;
    }
  });
  assert.equal(await (await responsePromise).text(), "cached");
});

test("saved immutable images open offline with author query strings", async () => {
  const harness = workerHarness();
  const url = "https://gist.wavey.info/api/images/img_1234567890abcdef";
  const cache = await harness.caches.open("waveygist-content-v1");
  await cache.put(url, new Response("image bytes"));
  let responsePromise;
  harness.listeners.get("fetch")({
    request: new Request(`${url}?source=report`),
    respondWith(value) { responsePromise = value; }
  });
  assert.equal(await (await responsePromise).text(), "image bytes");
});

test("cached audio supports normal, open, suffix, and invalid ranges", async () => {
  const harness = workerHarness();
  const audioUrl =
    "https://gist.wavey.info/api/gists/AbCdEf0123456789/revisions/1/narration/audio";
  const audioCache = await harness.caches.open("waveygist-audio-v1");
  await audioCache.put(
    audioUrl,
    new Response(Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), {
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": "10",
        "Accept-Ranges": "bytes",
        ETag: '"audio-1"'
      }
    })
  );

  async function cached(range, method = "GET") {
    harness.context.testRequest = {
      headers: new Headers(range ? { Range: range } : undefined),
      method,
      url: audioUrl
    };
    return vm.runInContext(
      "cachedAudioResponse(testRequest)",
      harness.context
    );
  }

  const complete = await cached(null);
  assert.equal(complete.status, 200);
  assert.equal(complete.headers.get("content-length"), "10");
  assert.equal(complete.headers.get("accept-ranges"), "bytes");
  assert.equal(complete.headers.get("etag"), '"audio-1"');
  assert.deepEqual(new Uint8Array(await complete.arrayBuffer()),
    Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

  const open = await cached("bytes=4-");
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-range"), "bytes 4-9/10");
  assert.deepEqual(new Uint8Array(await open.arrayBuffer()),
    Uint8Array.from([4, 5, 6, 7, 8, 9]));

  const suffix = await cached("bytes=-3");
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), "bytes 7-9/10");
  assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()),
    Uint8Array.from([7, 8, 9]));

  const invalid = await cached("bytes=12-20");
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */10");

  const head = await cached("bytes=2-5", "HEAD");
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-length"), "4");
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const fullHead = await cached(null, "HEAD");
  assert.equal(fullHead.status, 200);
  assert.equal(fullHead.headers.get("content-length"), "10");
  assert.equal((await fullHead.arrayBuffer()).byteLength, 0);

  const probe = await cached("bytes=0-1");
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get("content-range"), "bytes 0-1/10");
  assert.deepEqual(new Uint8Array(await probe.arrayBuffer()), Uint8Array.from([0, 1]));

  const clipped = await cached("bytes=8-99");
  assert.equal(clipped.status, 206);
  assert.equal(clipped.headers.get("content-range"), "bytes 8-9/10");
  assert.deepEqual(new Uint8Array(await clipped.arrayBuffer()), Uint8Array.from([8, 9]));

  const multiple = await cached("bytes=0-1,4-5");
  assert.equal(multiple.status, 416);
  assert.equal(multiple.headers.get("content-range"), "bytes */10");
});

test("cached audio avoids full-file JavaScript buffers and unnecessary body reads", async (t) => {
  const harness = workerHarness();
  for (const [method, range, readsBody] of [
    ["GET", null, false],
    ["HEAD", null, false],
    ["HEAD", "bytes=0-1", false],
    ["GET", "bytes=20-", false],
    ["GET", "bytes=0-1", true]
  ]) {
    const source = new Response("0123456789", {
      headers: { "Content-Length": "10", "Content-Type": "audio/mpeg" }
    });
    t.mock.method(source, "arrayBuffer", () => assert.fail("Full-file buffer allocated"));
    harness.context.caches = { open: async () => ({ match: async () => source }) };
    harness.context.testRequest = new Request("https://gist.wavey.info/audio", {
      method,
      headers: range ? { Range: range } : undefined
    });
    const response = await vm.runInContext("cachedAudioResponse(testRequest)", harness.context);
    assert.equal(source.bodyUsed, readsBody, `${method} ${range}`);
    if (!range && method === "GET") assert.equal(response, source);
  }
});

test("native playback can stream while a next-track download is pending", async () => {
  const url = "https://gist.wavey.info/api/gists/AbCdEf0123456789/revisions/1/narration/audio";
  const requests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const harness = workerHarness(async request => {
    const range = request.headers.get("range");
    requests.push(range);
    if (range) return new Response("a", { status: 206 });
    await gate;
    return new Response("ab", { headers: { "content-type": "audio/mpeg" } });
  });
  function request(headers) {
    return new Promise(resolve => harness.listeners.get("fetch")({
      request: new Request(url, { headers }),
      respondWith: resolve
    }));
  }

  const prefetch = request({ Accept: "audio/mpeg" });
  const streaming = request({ Range: "bytes=0-0" });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [null, "bytes=0-0"]);
  } finally {
    release();
  }
  assert.equal(await (await streaming).text(), "a");
  assert.equal(await (await prefetch).text(), "ab");
});
