import { headers } from "next/headers";
import { SavedGistPreview } from "../../components/SavedGistPreview";
import { getSiteChromeConfig } from "../../lib/site-config";

export default async function Loading() {
  const request = await headers();
  // The layout has already waited for this public article. A large inline
  // stylesheet can flush the response just before React emits the text.
  if (request.has("x-wg-article-document")) return null;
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
  return <SavedGistPreview chrome={getSiteChromeConfig()}>{preview}</SavedGistPreview>;
}
