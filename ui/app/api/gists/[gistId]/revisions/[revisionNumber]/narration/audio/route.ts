import { NextResponse, type NextRequest } from "next/server";
import { apiUrl } from "../../../../../../../../lib/api-base";
import {
  forwardBackendSetCookie,
  requestSessionCookieHeader
} from "../../../../../../../../lib/auth";
import {
  validateGistId,
  validateRevisionNumber
} from "../../../../../../../../lib/gists";

export const dynamic = "force-dynamic";

type RouteProps = {
  params: Promise<{
    gistId: string;
    revisionNumber: string;
  }>;
};

async function redirectAudio(request: NextRequest, { params }: RouteProps) {
  const { gistId, revisionNumber } = await params;
  if (!validateGistId(gistId) || !validateRevisionNumber(revisionNumber)) {
    return NextResponse.json(
      { error: { code: "not_found", message: "Not found" } },
      { status: 404 }
    );
  }
  const cookieHeader = requestSessionCookieHeader(request);
  if (!cookieHeader) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Unauthorized" } },
      { status: 401 }
    );
  }

  const issuer = await apiUrl(
    `/api/v1/gists/${gistId}/revisions/${revisionNumber}/narration/audio`
  );
  const grant = await fetch(issuer, {
    headers: { Cookie: cookieHeader },
    method: "HEAD",
    cache: "no-store",
    redirect: "manual"
  });
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  let status = grant.status;
  const location = grant.headers.get("location");
  if (status === 307 && location && URL.canParse(location) &&
      new URL(location).origin === new URL(issuer).origin) {
    headers.set("Location", location);
  } else if (status < 400) {
    status = 502;
  }
  const retryAfter = grant.headers.get("retry-after");
  if (retryAfter) headers.set("Retry-After", retryAfter);
  const response = new NextResponse(null, { status, headers });
  forwardBackendSetCookie(response, grant);
  return response;
}

export async function GET(request: NextRequest, route: RouteProps) {
  return redirectAudio(request, route);
}

export async function HEAD(request: NextRequest, route: RouteProps) {
  return redirectAudio(request, route);
}
