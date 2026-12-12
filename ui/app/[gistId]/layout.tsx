import { headers } from "next/headers";
import { Suspense } from "react";
import { SavedGistPreview } from "../../components/SavedGistPreview";
import { getSiteChromeConfig } from "../../lib/site-config";

type Props = { children: React.ReactNode };

export default async function GistLayout({ children }: Props) {
  const request = await headers();
  // A framework loading.tsx adds an unconditional streaming boundary. For
  // fresh documents it can leave the article hidden until a script runs.
  if (request.has("x-wg-article-document")) return children;

  // Only a controlled document has the saved hint. Run inside the streamed
  // fallback, before React is ready. Removing the fallback removes the copy.
  const preview = request.get("x-wg-saved") === "1" ? (
    <>
      <div data-saved-document="" suppressHydrationWarning dangerouslySetInnerHTML={{ __html: "" }} />
      <script
        nonce={request.get("x-nonce") ?? undefined}
        dangerouslySetInnerHTML={{ __html: 'import("/offline-shell.js").catch(()=>{})' }}
      />
    </>
  ) : null;
  const fallback = <SavedGistPreview chrome={getSiteChromeConfig()}>{preview}</SavedGistPreview>;
  return <Suspense fallback={fallback}>{children}</Suspense>;
}
