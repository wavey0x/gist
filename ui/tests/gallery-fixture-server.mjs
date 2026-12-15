import http from "node:http";
import { readFileSync } from "node:fs";
import sharp from "sharp";

const origin = "http://127.0.0.1:4311";
const audio = readFileSync(new URL("./fixtures/silence.mp3", import.meta.url));
const offlineAudioId = "GalleryAudioOffline01";
const audioPath = `/api/v1/gists/${offlineAudioId}/revisions/1/narration`;
const guestAudioPath = "/api/v1/gists/GalleryAudioGuest01/revisions/1/narration";
let guestAudioRequested = false;
let guestAudioLimited = false;
// An account whose recordings outgrow the offline storage limit. The newest
// gist comes first and only gains its recording when a test asks for it.
const budgetIds = [5, 1, 2, 3, 4].map((number) => `GalleryAudioBudget0${number}`);
const budgetNarrationPath = /^\/api\/v1\/gists\/(GalleryAudioBudget0[1-5])\/revisions\/1\/narration(\/file)?$/;
const sessions = ["wg_session=slow-start", "wg_session=audio-test", "wg_session=audio-budget", "wg_session=settings-parallel"];
const settingsRequests = new Set();
let budgetNarrations = 4;
let pendingAudio;
let releaseAudio;
let audioStats = { manifests: 0, lastManifestAt: null, downloads: {} };
const budgetHasNarration = (id) =>
  budgetNarrations === 5 || id !== budgetIds[0];
const image = (number) =>
  `${origin}/api/v1/images/img_${String(number).padStart(16, "0")}`;
const mark = (
  number,
  fragment = "wg-gallery=album",
  title = `Photo ${number}`
) =>
  `<a href="${image(number)}#${fragment}" title="${title}">${String(number).padStart(2, "0")}</a>`;
const album = `<h1 id="gallery-test">Field notes</h1><p>Read the numbered photo references without leaving the article.</p>${"<p>We followed the path beside the lake and made these notes along the way.</p>".repeat(12)}<p id="references">${mark(1)} · ${mark(2)} · ${mark(3)}</p><p>${mark(2, "wg-gallery=album", "A duplicate title")}</p><p>Individual previews: ${mark(1, "wg-image", "Standalone lake")} · ${mark(2, "wg-image", "Standalone cabin")}</p><p><img src="${image(1)}#wg-gallery=album" alt="Lake at dawn" title="Inline lake" width="320"></p><p><a href="${image(3)}#wg-gallery=album" title="Full-size landscape"><img src="${image(4)}" alt="Landscape thumbnail" width="200"></a></p><p><a href="${image(2)}"><img src="${image(1)}#wg-gallery=album" width="180" alt="Ordinary linked image"></a></p><p><a href="https://images.example.test/external.png#wg-image" title="External image">External</a> · <a href="${image(9)}#wg-image" title="Missing image">Broken</a></p>${"<p>Continue reading the notes here.</p>".repeat(18)}`;
const longCodeValue = "abcdefghij".repeat(35);
const coverAlbum = `<p><a href="#courtyard">See courtyard</a></p>
<h3 id="courtyard">Courtyard <small>★ 4.6 · <a href="https://example.org/map">Map</a></small></h3>
<p id="cover-photos"><a href="${image(1)}#wg-gallery=spa"><img src="/api/images/img_0000000000000001" alt="Courtyard" width="240"></a>
<a href="${image(4)}#wg-gallery=spa" title="Outdoor pool"></a>
<a href="${image(3)}#wg-gallery=spa" title="Cedar sauna"></a>
<a href="${image(4)}#wg-gallery=spa" title="Repeated pool"></a></p>`;
const longCodeLine = `const value = "${longCodeValue}";`;
const highlightedCode = `<div class="highlight highlight-source-js" dir="auto"><pre><span class="pl-k">const</span> value = "${longCodeValue}";\n\n\t&lt;tag&gt; &amp; \`literal\` $(text)\n</pre></div>`;
const longPatchLine = `+MIN_A: constant(uint256) = ${"N_CONS*N_CONS*".repeat(24)}`;
const highlightedPatch = `<div class="highlight highlight-source-diff" dir="auto"><pre>diff --git a/example.vy b/example.vy\n<span class="pl-mi1">${longPatchLine}</span></pre></div>`;
const longParagraph = (figure) =>
  `The lender market holds ${figure} of available cash against outstanding debt, ${"and the remaining allocation stays idle until governance acts on it, ".repeat(6)}which is why the plan starts here.`;
const diffTable = (debt) =>
  ["| Market | Debt | Cash |", "| --- | ---: | ---: |", `| cbBTC mint | ${debt} | 48.08m |`, "| sfrxUSD | 4.16m | 1.35m |"].join("\n");
const unchangedLines = Array.from({ length: 12 }, (_, index) => `Unchanged line ${index + 1}.`).join("\n\n");
// One gist whose content differs per revision, to exercise the diff view.
const diffContent = (filename, revision) =>
  filename === "calc.py"
    ? `def total(values):\n    result = 0\n    for value in values:\n        result += ${revision === 1 ? "value" : "value * 2"}\n    return result\n\nLIMIT = "${"x".repeat(revision === 1 ? 200 : 220)}"\n`
    : [
        revision === 1 ? "# Oracle markets: prioritized remediation" : "# Oracle markets: containment and migration",
        longParagraph(revision === 1 ? "1.93m" : "1.88m"),
        revision === 1 ? "Start with the lender exit." : "A freeze stops new principal; it does not repair the oracle at all.",
        unchangedLines,
        diffTable(revision === 1 ? "1.93m" : "1.88m"),
        ...(revision === 3 ? ["Added in the third revision."] : [])
      ].join("\n\n") + "\n";
// A code file for line links: 80 lines with an empty line (5), a docstring
// whose colour span crosses three lines (10 to 12) and one long line (20).
const lineSource = Array.from({ length: 80 }, (_, index) => {
  const n = index + 1;
  if (n === 5) return "";
  if (n === 10) return '"""Docstring opens';
  if (n === 11) return "and continues";
  if (n === 12) return 'then closes."""';
  if (n === 20) return `long_${n} = "${"wide value ".repeat(40)}"`;
  return `value_${n} = ${n} < ${n + 1}`;
});
const lineHtml = lineSource.map((line, index) => {
  const n = index + 1;
  const safe = line.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  if (n === 10) return `<span class="pl-s">${safe}`;
  if (n === 12) return `${safe}</span>`;
  if (n >= 10 && n <= 12) return safe;
  return safe.replace(/^(\w+)/, '<span class="pl-v">$1</span>');
}).join("\n");
const highlightedLines = `<div class="highlight highlight-source-python" dir="auto"><pre>${lineHtml}\n</pre></div>`;
// Mermaid diagrams as the backend wraps them: source in a fallback block,
// rendered in the browser.
const mermaidSources = [
  `flowchart TD
    K["Operator key"] -->|"batch under the role"| R["Roles module"]
    R -->|"role check passes"| S["Safe"]
    S -->|"1. redeem vault shares"| V["Gauntlet USDC Prime"]
    S -->|"2, 3. swap, executor = attacker"| P["ParaSwap router"]
    P -->|"input sent to executor"| A["Attacker's recipient"]
    P -.->|"zero output"| S`,
  `flowchart LR
    S["Safe"]:::info --> P["Router"]:::warn --> A["Attacker"]:::danger
    S --> O["Owners"]`,
  `sequenceDiagram
    participant U as User
    participant R as Router
    U->>R: swapExactAmountIn
    R-->>U: 0 output`,
  `flowchart LR
  subgraph Safe
    A[Owners] --> B[Roles module]
  end
  subgraph DEX
    C[Router] --> D[(Pool)]
  end
  B -->|swap| C
  C -->|output| A`,
  `stateDiagram-v2
    [*] --> Enabled
    Enabled --> Revoked: remove member
    Revoked --> [*]`,
  `pie title Loss
    "USDC" : 4.39
    "syrupUSDC" : 2.05`
];
const mermaidHtml = mermaidSources
  .map(
    (source) =>
      `<div class="mermaid-render js-mermaid-render" dir="auto"><div class="mermaid-render-fallback" dir="auto"><pre lang="mermaid">${source
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")}</pre></div><div class="mermaid-render-output js-mermaid-render-output"></div><div class="mermaid-render-error"></div></div>`
  )
  .join("");
// A trip gist with a ```map fence, as the API renders it (a plain code block).
const mapFence = readFileSync(new URL("./fixtures/map-santa-fe.md", import.meta.url), "utf8");
const mapSource = mapFence.replace(/^```map\n|```\n?$/g, "");
const mapHtml = `<h1 id="santa-fe">Santa Fe · things to do, eat &amp; drink</h1><p><strong>November 21–24, 2026</strong><br><strong>Hotel:</strong> Residence Inn Santa Fe · 1698 Galisteo St.</p><pre><code class="language-map">${mapSource
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")}</code></pre><h2 id="activities">Activities</h2>${"<p>Plenty to do downtown, all within a short walk of the Plaza.</p>".repeat(4)}<h3 id="2-meow-wolf--house-of-eternal-return--475--20996--google-maps--exhibit-tickets">2. Meow Wolf</h3><p>Immersive art.</p>${"<p>More notes.</p>".repeat(30)}`;
const filesFor = (id) =>
  id === "GalleryMap000001"
    ? { "README.md": mapHtml }
    : id === "GalleryDiff00001"
    ? { "README.md": "<h1>Oracle markets</h1><p>Diff fixture.</p>", "calc.py": "<pre>def total(values): ...</pre>" }
    : id === "GalleryDiffProse1"
    ? { "README.md": "<h1>Oracle markets</h1><p>Diff fixture.</p>" }
    : id === "GalleryTable0001"
    ? {
        "README.md": '<h1>Priority actions</h1><div class="table-scroll"><table><thead><tr><th>Priority</th><th>Market</th><th>Metrics</th><th>Recommended steps, in order</th></tr></thead><tbody>' +
          [1, 2, 3].map((n) => `<tr><td>${n}</td><td><a href="#m${n}">sUSDe-long-v2 — protocol LLv1</a></td><td><strong>Debt:</strong> 1.93m<br><strong>Liq:</strong> $48.07m<br><strong>Oracle:</strong> $1.32m</td><td><strong>1. eDAO:</strong> Set the mint ceiling to zero, burning unused allocation.<br><strong>2. DAO governance, with engineering:</strong> Approve a reviewed replacement addressing pricing, after rechecking feed health and the peg, and monitor independent prices and feed freshness because the bound can mask a depeg.</td></tr>`).join("") +
          "</tbody></table></div>"
      }
    : id === "GalleryKeyFacts01"
    ? {
        "README.md": '<h1>Key facts</h1><div class="table-scroll"><table><thead><tr><th></th><th></th></tr></thead><tbody>' +
          "<tr><td>Verdict</td><td>Exploit · permission misconfiguration and likely key compromise</td></tr>" +
          "<tr><td>Root cause</td><td>Role allowed swaps without constraining the executor, input token, input amount, or minimum output</td></tr>" +
          "<tr><td>Attacker proceeds</td><td>$6.44M at receipt; nothing borrowed or repaid</td></tr>" +
          "</tbody></table></div>"
      }
    : id === "GalleryRaster001"
    ? {
        "README.md": `<h1>Landscape</h1><p><img alt="Horizon" src="${image(1)}?size=full&amp;v=1#wg-gallery" loading="lazy" decoding="async"></p><a href="${image(1)}?size=full&amp;v=1#wg-gallery">Same view</a>`,
        "second.md": `<p><img alt="Detail" src="${image(2)}" height="125" loading="lazy"></p>`
      }
    : id === "GalleryDeferred01"
    ? {
        "README.md": `<h1>Reader</h1><p><a href="#diagram">Jump to chart</a></p>${"<p>Read the rest of the section.</p>".repeat(85)}<h2 id="diagram">Chart</h2>${mermaidHtml}`,
        "notes.md": mermaidHtml
      }
    : id === "GalleryMath00001"
    ? { "README.md": '<p><span class="math-render js-math-render math-inline"><span class="math-render-fallback">$x^2$</span><span class="math-render-output"></span></span></p>' }
    : id.startsWith("GalleryDelay")
    ? { "README.md": "<h1>Reading</h1>" + "<p>Timing fixture.</p>".repeat(40) }
    : id === "GalleryMermaid01"
    ? { "README.md": `<h1>Diagrams</h1>${mermaidHtml}` }
    : id === "GalleryLines00001"
    ? { "vault.py": highlightedLines }
    : id === "GalleryMdLines001"
    ? { "README.md": "<h1>Markdown lines</h1>" + "<p>Rendered paragraph.</p>".repeat(30) }
    : id === "GalleryLinesMulti1"
    ? {
        "README.md": '<h1>Line links</h1><p><a href="#file-vault-py-L3-L4">The check</a></p>' + "<p>Filler paragraph.</p>".repeat(40),
        "notes.py": "<pre><code class=\"language-text\">first note\nsecond note\nthird note\n</code></pre>",
        "vault.py": highlightedLines
      }
    : id === "GalleryRawFiles01"
    ? {
        "README.md": '<h1>Raw files</h1><p><a href="/GalleryRawFiles01/revisions/1/raw/data%20sample.json">JSON source</a></p>',
        "data sample.json": '<pre>{"message":"Raw stays raw"}</pre>'
      }
    : id === "GalleryReading01"
    ? { "README.md": readFileSync(new URL("./fixtures/reading.html", import.meta.url), "utf8") }
    : id.startsWith("GalleryIntent")
    ? { "README.md": "<h1>Article</h1>" }
    : id.startsWith("GalleryAudio")
    ? { "README.md": `<h1>Audio article</h1>${"<p>Keep reading this article while its narration plays.</p>".repeat(100)}` }
    : id === "GalleryCodeWrap01"
    ? { "README.md": `<h1>Code wrapping</h1>${highlightedCode}<pre><code>${longCodeLine}</code></pre>` }
    : id === "GalleryCodePatch01"
    ? { "twocrypto-math.patch": highlightedPatch }
    : id === "GalleryCodePanel01" || id === "GalleryLayout001"
    ? {
        "README.md": `<h1>Code wrapping</h1>${highlightedCode}`,
        "twocrypto-math.patch": highlightedPatch
      }
    : id === "GalleryLongText1"
    ? {
        "README.md": `<h1>Long caption</h1><p>${mark(1, "wg-image", "Lake at dawn. ".repeat(75))}</p>`
      }
    : id === "GallerySingle001"
      ? {
          "README.md": `<h1>Photo references</h1><p>${mark(1, "wg-image", "Standalone lake")} · ${mark(2, "wg-image", "Standalone cabin")}</p>`
        }
      : id === "GalleryOffline01"
        ? {
            "README.md": `<h1>Saved album</h1><p>${mark(1)} · ${mark(2)} · ${mark(3)}</p><p>${mark(1, "wg-image", "Standalone lake")}</p>${coverAlbum}`
          }
        : {
            "README.md": album,
            "appendix.md": `<h1>Separate file</h1><p>${mark(5, "wg-gallery=album", "Separate photo")}</p>`
          };
const markdownLineSource =
  "# Markdown lines\n\n" +
  Array.from({ length: 58 }, (_, index) => `Row ${index + 3} has <b>markup</b> & an ampersand.`).join("\n") +
  "\n";

export function fixture(id, revision = 1) {
  const files = Object.fromEntries(
    Object.entries(filesFor(id)).map(([filename, rendered_html]) => [
      filename,
      {
        filename,
        kind: /\.(patch|json|py)$/.test(filename) ? "source" : "markdown",
        language: filename.endsWith(".patch") ? "diff" : filename.endsWith(".json") ? "json" : "markdown",
        content: id.startsWith("GalleryDiff") ? diffContent(filename, revision) :
          filename.endsWith(".json") ? '{"message":"Raw stays raw"}\n' :
          id === "GalleryMdLines001" ? markdownLineSource :
          filename === "vault.py" ? lineSource.join("\n") + "\n" :
          filename === "notes.py" ? "first note\nsecond note\nthird note\n" :
          filename.endsWith(".patch") ? `diff --git a/example.vy b/example.vy\n${longPatchLine}\n` :
          id === "GalleryCodeWrap01" ? `# Code wrapping\n\n\`\`\`js\n${longCodeLine}\n\`\`\`` :
          `# Gallery\n\n[Photo](${image(1)}#wg-gallery=album)`,
        rendered_html,
        content_sha256: "b".repeat(64),
        byte_size: 100,
        raw_url: `/${id}/revisions/${revision}/raw/${encodeURIComponent(filename)}`
      }
    ])
  );
  for (const file of Object.values(files))
    file.byte_size = Buffer.byteLength(file.content);
  return {
    id,
    url: `http://127.0.0.1:4310/${id}`,
    title: "Field notes",
    display_title: "Field notes",
    author_name: "Field Notes",
    primary_file: Object.keys(files)[0],
    snapshot_sha256: "a".repeat(64),
    revision_number: revision,
    latest_revision_number: id.startsWith("GalleryDiff") ? 3 : 2,
    created_at: "2026-09-01T12:00:00Z",
    updated_at: "2026-09-02T12:00:00Z",
    files,
    raster_dimensions: Object.fromEntries([1,2,3,4].map(n => [image(n).split("/").pop(), [1600,1000]])),
    history: (id.startsWith("GalleryDiff") ? [3, 2, 1] : [2, 1]).map((revision_number) => ({
      revision_number,
      created_at: "2026-09-01T12:00:00Z",
      author_name: "Field Notes",
      snapshot_sha256: "a".repeat(64),
      file_count: Object.keys(files).length,
      is_latest: revision_number === (id.startsWith("GalleryDiff") ? 3 : 2),
      url: `/${id}/revisions/${revision_number}`
    }))
  };
}
const colors = ["#84b7c8", "#bd9a77", "#6c8f79", "#c3b998", "#9288b6"];
const images = await Promise.all(
  colors.map((color, index) =>
    sharp(
      Buffer.from(
        `<svg width="1600" height="1000" xmlns="http://www.w3.org/2000/svg"><rect width="1600" height="1000" fill="${color}"/><path d="M0 900L400 200 850 800 1150 400 1600 850V1000H0" fill="#344755"/><text x="100" y="140" font-family="sans-serif" font-size="70" fill="white">Photo ${index + 1}</text></svg>`
      )
    )
      .png()
      .toBuffer()
  )
);
let failedImage = 0;
const imageCounts = {};
let articleLoads = 0;
const intentArticles = new Map();
http
  .createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const respond = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/article-loads") return respond(200, articleLoads);
    const intent = /^\/intent\/(GalleryIntent\d+)$/.exec(url.pathname);
    if (intent) {
      if (req.method === "POST") intentArticles.set(intent[1], Number(url.searchParams.get("revision")));
      return respond(200, {});
    }
    if (url.pathname === "/image-counts") return respond(200, imageCounts);
    if (url.pathname === "/health") return respond(200, { ok: true });
    const playlist = /^wg_session=playlist-(disabled|0|1|4|6)$/.exec(req.headers.cookie ?? "")?.[1];
    const signedIn = sessions.includes(req.headers.cookie) || playlist !== undefined;
    const parallel = req.headers.cookie === "wg_session=settings-parallel";
    if (parallel && req.method === "GET") {
      if (url.pathname === "/api/v1/me/gists" && url.searchParams.get("limit") === "1") settingsRequests.add("totals");
      if (url.pathname === "/api/v1/me/notification-settings") settingsRequests.add("notifications");
      if (url.pathname === "/api/v1/auth/session") {
        // Fail a serial settings load without relying on UI timing.
        for (let i = 0; i < 100 && settingsRequests.size < 2; i++) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        if (settingsRequests.size !== 2) return respond(503, {});
        settingsRequests.clear();
      }
    }
    if (url.pathname === "/audio-budget/hold") {
      pendingAudio = new Promise(resolve => { releaseAudio = resolve; });
      return respond(200, { ok: true });
    }
    if (url.pathname === "/audio-budget/release" || url.pathname === "/audio-budget/reset") {
      releaseAudio?.();
      pendingAudio = undefined;
      if (url.pathname === "/audio-budget/release") return respond(200, { ok: true });
    }
    if (url.pathname === "/audio-budget/reset") {
      budgetNarrations = Number(url.searchParams.get("narrations") || 4);
      audioStats = { manifests: 0, lastManifestAt: null, downloads: {} };
      return respond(200, { ok: true });
    }
    if (url.pathname === "/audio-budget/narrations") {
      budgetNarrations = Number(url.searchParams.get("count"));
      return respond(200, { ok: true });
    }
    if (url.pathname === "/audio-budget/stats") return respond(200, audioStats);
    if (url.pathname === "/api/v1/me/notification-settings" && signedIn) {
      return respond(200, { available: false, new_gist: false, edited_gist: false });
    }
    if (url.pathname === "/api/v1/auth/session" && signedIn) {
      if (req.headers.cookie === "wg_session=slow-start") {
        await new Promise(resolve => setTimeout(resolve, 1400));
      }
      return respond(200, {
        name: "Audio Test", key: "test-key", key_prefix: "test",
        account_marker: (req.headers.cookie === "wg_session=audio-budget" ? "e" : "c").repeat(64),
        can_generate_audio: playlist !== "disabled"
      });
    }
    if (url.pathname === "/api/v1/me/gists" && signedIn) {
      return respond(200, {
        query: null,
        playlist_count: Number(playlist) || 0,
        gists: [],
        pagination: { limit: parallel ? 1 : 20, offset: 0, total: parallel ? 42 : 0, next_offset: null },
        stats: { gist_count: parallel ? 42 : 0, revision_count: parallel ? 65 : 0, last_updated_at: null }
      });
    }
    if (url.pathname === "/api/v1/me/offline-manifest" && req.headers.cookie === "wg_session=audio-budget") {
      audioStats.manifests += 1;
      audioStats.lastManifestAt = new Date().toISOString();
      return respond(200, {
        account_marker: "e".repeat(64), generated_at: audioStats.lastManifestAt,
        gists: budgetIds.map((id) => ({
          id, revision_number: 1, owned: true,
          snapshot_sha256: "a".repeat(64), display_title: "Audio article",
          author_name: "Field Notes", updated_at: "2026-09-02T12:00:00Z",
          narration: budgetHasNarration(id)
            ? { etag: "d".repeat(64), byte_size: audio.length }
            : null
        }))
      });
    }
    if (url.pathname === "/guest-audio/reset") {
      guestAudioRequested = url.searchParams.has("ready");
      guestAudioLimited = url.searchParams.has("limited");
      return respond(200, {});
    }
    if (url.pathname.includes("/narration") && /^http:\/\/127\.0\.0\.1:\d+$/.test(req.headers.origin ?? "")) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    }
    if (url.pathname.startsWith(guestAudioPath)) {
      if (req.headers.cookie) return respond(403, {});
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
      if (req.method === "POST") {
        if (req.headers["content-type"] !== "application/json") return respond(400, {});
        if (guestAudioLimited) return respond(429, { error: { code: "daily_limit" } });
        guestAudioRequested = true;
        return respond(202, { status: "pending", retryable: false });
      }
      if (!guestAudioRequested) return respond(404, {});
      if (url.pathname === guestAudioPath) {
        return respond(200, {
          status: "ready", retryable: false,
          audio_url: `${origin}${guestAudioPath}/audio`
        });
      }
    }
    // The frontend receives a redirect. The browser reads the bytes here,
    // on the fixture API's separate origin, just as it does in production.
    if (url.pathname.endsWith("/narration/audio")) {
      if (!signedIn && !url.pathname.startsWith(guestAudioPath)) return respond(401, {});
      res.writeHead(307, { location: `${origin}${url.pathname.replace(/audio$/, "file")}?ticket=fixture` });
      return res.end();
    }
    if (url.pathname.endsWith("/narration/file")) {
      if (url.searchParams.get("ticket") !== "fixture") return respond(403, {});
      res.setHeader("Access-Control-Allow-Headers", "Range, If-Range, X-Offline-Save");
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
    }
    const budgetNarration = budgetNarrationPath.exec(url.pathname);
    if (budgetNarration && budgetHasNarration(budgetNarration[1])) {
      const [, id, wantsAudio] = budgetNarration;
      if (!wantsAudio) {
        return respond(200, {
          status: "ready", retryable: false,
          audio_url: `/api/gists/${id}/revisions/1/narration/audio`
        });
      }
      if (req.method === "GET" && !req.headers.range) {
        audioStats.downloads[id] = (audioStats.downloads[id] ?? 0) + 1;
        if (pendingAudio) await pendingAudio;
      }
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": audio.length });
      return res.end(req.method === "HEAD" ? undefined : audio);
    }
    if (url.pathname === "/api/v1/me/offline-manifest" && req.headers.cookie === "wg_session=audio-test") {
      return respond(200, {
        account_marker: "c".repeat(64), generated_at: new Date().toISOString(),
        gists: [{
          id: offlineAudioId, revision_number: 1, owned: true,
          snapshot_sha256: "a".repeat(64), display_title: "Audio article",
          author_name: "Field Notes", updated_at: "2026-09-02T12:00:00Z",
          narration: { etag: "d".repeat(64), byte_size: audio.length }
        }]
      });
    }
    if (url.pathname === audioPath) {
      return respond(200, {
        status: "ready", retryable: false,
        audio_url: `/api/gists/${offlineAudioId}/revisions/1/narration/audio`
      });
    }
    if (url.pathname === `${audioPath}/file` || url.pathname === `${guestAudioPath}/file`) {
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": audio.length });
      return res.end(audio);
    }
    if (url.pathname === "/fail-next-image") {
      failedImage = Number(url.searchParams.get("id"));
      return respond(200, { ok: true });
    }
    const match = url.pathname.match(/^\/api\/v1\/images\/img_(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      imageCounts[n] = (imageCounts[n] ?? 0) + 1;
      if (n === failedImage) {
        failedImage = 0;
        return respond(503, { error: "temporary" });
      }
      const bytes = images[n - 1];
      if (!bytes) return respond(404, {});
      res.writeHead(200, {
        "content-type": "image/png",
        "cache-control": "public, max-age=3600"
      });
      res.end(bytes);
      return;
    }
    const gist = url.pathname.match(
      /^\/api\/v1\/gists\/(Gallery[A-Za-z0-9]+)(?:\/revisions\/(\d+))?\/render$/
    );
    if (gist) {
      if (gist[1] === "GalleryAudio0001" && !gist[2]) articleLoads++;
      if (intentArticles.has(gist[1]) && !gist[2]) {
        const revision = intentArticles.get(gist[1]);
        if (!revision) return respond(404, {});
        const article = fixture(gist[1], revision);
        article.files["README.md"].rendered_html = `<h1>Revision ${revision}</h1>`;
        return respond(200, article);
      }
      const delay = /^GalleryDelay0(100|200|400)$/.exec(gist[1]);
      if (delay) await new Promise(resolve => setTimeout(resolve, Number(delay[1])));
      // Let the saved preview paint before the live response in layout tests.
      if (gist[1] === "GalleryLayout001") await new Promise((resolve) => setTimeout(resolve, 2500));
      return respond(200, fixture(gist[1], Number(gist[2] || 1)));
    }
    if (url.pathname.includes("/narration")) return respond(404, {});
    respond(401, { error: { code: "unauthorized", message: "Log in" } });
  })
  .listen(4311, "127.0.0.1");
