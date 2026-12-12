import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import postcss from "postcss";

// Preserve the offline reader's cascade. The first paint is a subset of
// these rules, so its typography, colors and breakpoints cannot drift.
export const stylesheets = [
  "github-markdown.css",
  "markdown-theme.css",
  "app.css",
  "syntax.css",
  "vendor/photoswipe/photoswipe.css",
  "gallery-viewer.css"
];

// Only the global chrome, reader layout and ordinary Markdown need to block
// a first paint. Leave interactive and specialty rules in the full sheet.
const reader = /^(?:\*|html|body|a|button|:root|\.(?:app-|brand-mark|page-|toolbar|article-audio-toolbar|gist-|markdown-body|history-control|icon-button|theme-|standalone-|loading-|code-|pull-refresh|sr-only))/;
const extra = /:hover|:focus|\.(?:map-|eth-|mermaid-|pl-|footnotes|octicon|markdown-alert|gist-list|gist-sort|pull-refresh-|code-block-actions)/;

export async function prepareReaderStyles() {
  const dir = new URL("../public/", import.meta.url);
  const sources = await Promise.all(stylesheets.map(name => readFile(new URL(name, dir), "utf8")));
  const bundle = postcss.parse(sources.join("\n"));
  bundle.walkComments(comment => {
    if (!/license|copyright|^!/i.test(comment.text)) comment.remove();
  });
  bundle.walk(node => { node.raws.before = ""; node.raws.after = ""; });
  const full = bundle.toString();
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 16);
  const href = `/reader-${hash}.css`;
  const critical = postcss.parse(sources.slice(0, 3).join("\n"));
  critical.walkRules(rule => {
    if (!rule.selectors.some(selector => reader.test(selector) && !extra.test(selector))) rule.remove();
  });
  critical.walkDecls(/^--(?:color-prettylights|diagram-|syntax-)/, decl => decl.remove());
  critical.walkComments(comment => comment.remove());
  critical.walkAtRules(rule => { if (!rule.nodes?.length) rule.remove(); });
  critical.walk(node => { node.raws.before = ""; node.raws.after = ""; });
  const css = critical.toString();
  if (/<\/style/i.test(css)) throw new Error("Invalid inline reader CSS");
  await writeFile(new URL(href.slice(1), dir), full);
  await writeFile(new URL("../lib/reader-styles.generated.json", import.meta.url), JSON.stringify({ href, css }));
}
