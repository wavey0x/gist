import { cache } from "react";
import { notFound } from "next/navigation";
import { parseFragment, serializeOuter, type DefaultTreeAdapterMap } from "parse5";
import { resolveApiBaseUrl } from "./api-base";
import type { SessionIdentity } from "./auth";
import { fetchPublicGistPayload, PublicGistNotFoundError, type PublicGistPayload } from "./gists";

type Element = DefaultTreeAdapterMap["element"];
type Node = DefaultTreeAdapterMap["childNode"];

export type NarrationAccess = { guest: boolean; endpoint: string };

export function narrationFor(gist: PublicGistPayload, session: SessionIdentity | null): NarrationAccess | null {
  if (session && !session.can_generate_audio) return null;
  // Guests contact the API directly so quotas use the visitor's IP.
  // Account requests stay on the frontend origin with the session cookie.
  const base = session ? "/api" : resolveApiBaseUrl().replace(/\/$/, "") + "/api/v1";
  return {
    guest: !session,
    endpoint: `${base}/gists/${gist.id}/revisions/${gist.revision_number}/narration`
  };
}

function setAttribute(node: Element, name: string, value: string) {
  const attr = node.attrs.find(a => a.name === name);
  if (attr) attr.value = value;
  else node.attrs.push({ name, value });
}

// Only reserialize changed img tags. In particular, preserve the exact source
// of code, math and diagrams. This parser stays on the server.
function displayImages(
  html: string,
  sizes: NonNullable<PublicGistPayload["raster_dimensions"]>,
  primary: boolean
) {
  const base = resolveApiBaseUrl().replace(/\/$/, "") + "/api/v1/images/";
  if (!html.includes(base)) return html;
  const root = parseFragment(html, { sourceCodeLocationInfo: true });
  const edits: { start: number; end: number; tag: string }[] = [];
  let opening = primary;
  let characters = 0;
  function visit(node: Node) {
    if (node.nodeName === "#text" && "value" in node) characters += node.value.trim().length;
    if (!("tagName" in node)) return;
    if (node.tagName !== "img") {
      if (!/^(h1|p|em|strong|span|a|small|br|code)$/.test(node.tagName)) opening = false;
      node.childNodes.forEach(visit);
      return;
    }
    const early = opening && characters <= 240;
    opening = false;
    const location = node.sourceCodeLocation?.startTag;
    const src = node.attrs.find(a => a.name === "src")?.value;
    if (!location || !src?.startsWith(base)) return;
    const match = /^(img_[A-Za-z0-9_-]{16,64})([?#].*)?$/.exec(src.slice(base.length));
    if (!match) return;
    const size = sizes[match[1]];
    if (!Array.isArray(size) || size.length !== 2 ||
        !size.every(n => Number.isSafeInteger(n) && n > 0)) return;
    const [w, h] = size;
    const width = Number(node.attrs.find(a => a.name === "width")?.value);
    const height = Number(node.attrs.find(a => a.name === "height")?.value);
    const displayWidth = width || (height ? Math.max(1, Math.round(height * w / h)) : w);
    const displayHeight = height || (width ? Math.max(1, Math.round(width * h / w)) : h);
    setAttribute(node, "src", "/api/images/" + match[1] + (match[2] || ""));
    setAttribute(node, "width", String(displayWidth));
    setAttribute(node, "height", String(displayHeight));
    if (!width || !height) setAttribute(node, "class", "gist-raster");
    if (early && displayWidth >= 320 && displayHeight >= 120) {
      setAttribute(node, "loading", "eager");
      setAttribute(node, "fetchpriority", "high");
    }
    edits.push({ start: location.startOffset, end: location.endOffset, tag: serializeOuter(node) });
  }
  root.childNodes.forEach(visit);
  let result = "";
  let previous = 0;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    result += html.slice(previous, edit.start) + edit.tag;
    previous = edit.end;
  }
  return result + html.slice(previous);
}

export const fetchPublicGist = cache(async function fetchPublicGist(
  gistId: string,
  revisionNumber?: string
): Promise<PublicGistPayload> {
  try {
    const { raster_dimensions: sizes, ...gist } = await fetchPublicGistPayload(gistId, revisionNumber);
    if (sizes) {
      for (const file of Object.values(gist.files)) {
        if (file.kind === "markdown") {
          file.rendered_html = displayImages(file.rendered_html, sizes, file.filename === gist.primary_file);
        }
      }
    }
    return gist;
  } catch (error) {
    if (error instanceof PublicGistNotFoundError) notFound();
    throw error;
  }
});
