import type { Metadata } from "next";
import type { PublicGistPayload } from "./gists";
import { getGistDocumentTitle, getGistShareTitle } from "./gist-title";

type GistMetadataOptions = {
  diff?: boolean;
  robots: Metadata["robots"];
};

export function buildGistMetadata(
  gist: PublicGistPayload,
  { diff = false, robots }: GistMetadataOptions
): Metadata {
  const title = `${getGistDocumentTitle(gist)}${diff ? " diff" : ""}`;
  // Link previews already show the site, so they get the bare title.
  const shareTitle = `${getGistShareTitle(gist) || "Untitled gist"}${diff ? " diff" : ""}`;

  return {
    title,
    openGraph: {
      title: shareTitle,
      type: "article"
    },
    twitter: {
      card: "summary_large_image",
      title: shareTitle
    },
    robots
  };
}
