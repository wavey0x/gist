import { NextResponse, type NextRequest } from "next/server";
import { href as readerStyles } from "./lib/reader-styles.generated.json";
import { SESSION_COOKIE_NAME } from "./lib/auth";
import { resolveApiBaseUrl } from "./lib/api-base";

export function proxy(request: NextRequest) {
  const isDevelopment = process.env.NODE_ENV === "development";
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const audioOrigin = new URL(resolveApiBaseUrl()).origin;
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' https: data:",
    "font-src 'self' data:",
    `media-src 'self' blob: ${audioOrigin}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    `style-src 'self' 'nonce-${nonce}'`,
    "style-src-elem 'self' 'unsafe-inline'",
    "style-src-attr 'unsafe-inline'",
    `script-src 'self' 'nonce-${nonce}'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    // Map tiles, styles and fonts (components/MapRenderer.tsx).
    `connect-src 'self' ${audioOrigin} https://tiles.openfreemap.org${isDevelopment ? " ws:" : ""}`
  ].join("; ");

  const requestHeaders = new Headers(request.headers);
  // Only a new, signed-out document can wait above the loading boundary.
  // Ignore any incoming hint about the document type.
  requestHeaders.delete("x-wg-home-start");
  if (request.method === "GET" && request.nextUrl.pathname === "/" && request.cookies.has(SESSION_COOKIE_NAME)) {
    requestHeaders.set("x-wg-home-start", "1");
  }
  requestHeaders.delete("x-wg-article-document");
  if (
    request.method === "GET" &&
    requestHeaders.get("sec-fetch-dest") === "document" &&
    !requestHeaders.has("x-wg-saved") &&
    !request.cookies.has(SESSION_COOKIE_NAME) &&
    /^\/[A-Za-z0-9]{16,64}$/.test(request.nextUrl.pathname)
  ) {
    requestHeaders.set("x-wg-article-document", "1");
  }
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders
    }
  });

  if (requestHeaders.has("x-wg-article-document")) {
    response.headers.set("Link", `<${readerStyles}>; rel=preload; as=style`);
  }
  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Robots-Tag", "noindex, nofollow");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"]
};
