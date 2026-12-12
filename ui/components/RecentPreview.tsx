import { headers } from "next/headers";
import { RECENTLY_VIEWED_STORAGE_KEY } from "../lib/recent-viewed";

// Run during HTML parsing. Only browser-local history is public on this
// device. Owner lists, avatars and playback wait for the verified session.
// Build text nodes, never HTML or arbitrary URLs from storage.
const drawRecent = `
(() => {
  try {
    if (!(navigator.standalone || matchMedia("(display-mode: standalone)").matches)) return;
    const list = document.currentScript.previousElementSibling;
    const items = JSON.parse(localStorage.getItem("${RECENTLY_VIEWED_STORAGE_KEY}"));
    if (!Array.isArray(items)) return;
    const node = (tag, name, text) => {
      const el = document.createElement(tag);
      el.className = name;
      if (text) el.textContent = text;
      return el;
    };
    const recent = items.slice(0, 100).filter(item =>
      typeof item?.id === "string" && /^[A-Za-z0-9]{16,64}$/.test(item.id) &&
      (item.title === null || typeof item.title === "string") &&
      typeof item.author_name === "string" && Number.isInteger(item.revision_number) &&
      item.revision_number > 0 && Number.isFinite(Date.parse(item.viewed_at))
    ).sort((a, b) => Date.parse(b.viewed_at) - Date.parse(a.viewed_at));
    for (const item of recent.slice(0, 20)) {
      const li = node("li", "library-item");
      const row = node("div", "library-row");
      const link = node("a", "library-link");
      link.href = "/" + item.id;
      const title = node("span", "library-title", item.title?.trim() || item.id);
      const meta = node("span", "library-meta");
      meta.append(node("span", "library-byline-name", item.author_name));
      link.append(title, meta);
      row.append(link);
      li.append(row);
      list.append(li);
    }
  } catch {}
})();`;

export async function RecentPreview() {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <>
      <ul className="library-list" data-recent-preview="" suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: "" }} />
      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: drawRecent }} />
    </>
  );
}
