import { ImageResponse } from "next/og";
import { fetchPublicGistPayload } from "../../lib/gists";
import { getGistShareTitle } from "../../lib/gist-title";

export const alt = "Gist title";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

type ImageProps = {
  params: Promise<{ gistId: string }>;
};

// Shorter titles get larger type so a link preview reads at a glance.
function titleSize(title: string) {
  if (title.length <= 28) return 88;
  if (title.length <= 60) return 72;
  if (title.length <= 110) return 58;
  return 48;
}

function clip(title: string) {
  return title.length > 160 ? `${title.slice(0, 157).trimEnd()}…` : title;
}

export default async function Image({ params }: ImageProps) {
  const { gistId } = await params;
  let title = "Untitled gist";
  let author: string | null = null;
  try {
    const gist = await fetchPublicGistPayload(gistId);
    title = clip(getGistShareTitle(gist) || title);
    author = gist.author_name || null;
  } catch {
    title = "Gist";
  }

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "80px 88px",
          background: "#fafafa",
          color: "#1a1a1a"
        }}
      >
        <div
          style={{
            display: "flex",
            fontSize: titleSize(title),
            lineHeight: 1.12
          }}
        >
          {title}
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 32,
            color: "#6b6b6b"
          }}
        >
          <div style={{ display: "flex" }}>{author ? `by ${author}` : ""}</div>
          <div style={{ display: "flex" }}>
            <span style={{ color: "#1a1a1a" }}>wavey</span>
            {/* Satori pads the end of a text run; pull the halves together. */}
            <span style={{ marginLeft: -5 }}>gist</span>
          </div>
        </div>
      </div>
    ),
    size
  );
}
