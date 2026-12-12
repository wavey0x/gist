import { cookies, headers } from "next/headers";
import { SESSION_COOKIE_NAME } from "../../lib/auth";
import { fetchPublicGist } from "../../lib/view-gist";

type Props = {
  children: React.ReactNode;
  params: Promise<{ gistId: string }>;
};

export default async function GistLayout({ children, params }: Props) {
  const request = await headers();
  // Once the placeholder paints, React can hold the article for another
  // 300 ms. On a fresh document, wait above loading.tsx for the same
  // request-scoped read as the page. Keep streaming for saved previews,
  // client navigations and readers waiting for their session.
  if (
    request.has("x-wg-article-document") &&
    !(await cookies()).has(SESSION_COOKIE_NAME)
  ) {
    await fetchPublicGist((await params).gistId);
  }
  return children;
}
