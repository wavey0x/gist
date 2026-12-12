import { cache } from "react";
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { apiUrl } from "./api-base";
import {
  normalizeMyGistsPayload,
  type MyGistsPayload,
  type MyGistSort
} from "./my-gists";

export type {
  MyGistItem,
  MyGistsPayload,
  MyGistSort
} from "./my-gists";

export const SESSION_COOKIE_NAME = "wg_session";

export type SessionIdentity = {
  name: string;
  key: string;
  key_prefix: string;
  account_marker: string;
  can_generate_audio: boolean;
  github_login?: string;
  avatar_url?: string;
};

export type MyGistsOptions = {
  query?: string;
  limit?: number;
  offset?: number;
  sort?: MyGistSort;
};

export class MyGistsRequestError extends Error {
  status: number;

  constructor(status: number) {
    super(`Failed to load gist list: ${status}`);
    this.status = status;
  }
}

export type NotificationSettings = {
  available: boolean;
  application_server_key?: string;
  new_gist: boolean;
  edited_gist: boolean;
};

function sessionCookieHeader(value: string | undefined) {
  return value ? `${SESSION_COOKIE_NAME}=${value}` : null;
}

async function currentSessionCookieHeader() {
  const cookieStore = await cookies();
  return sessionCookieHeader(cookieStore.get(SESSION_COOKIE_NAME)?.value);
}

export function requestSessionCookieHeader(request: NextRequest) {
  return sessionCookieHeader(request.cookies.get(SESSION_COOKIE_NAME)?.value);
}

function isSessionIdentity(value: unknown): value is SessionIdentity {
  if (!value || typeof value !== "object") {
    return false;
  }
  const identity = value as Partial<SessionIdentity>;
  return (
    typeof identity.name === "string" &&
    typeof identity.key === "string" &&
    typeof identity.key_prefix === "string" &&
    typeof identity.account_marker === "string" &&
    /^[a-f0-9]{64}$/.test(identity.account_marker) &&
    typeof identity.can_generate_audio === "boolean" &&
    (identity.github_login === undefined ||
      typeof identity.github_login === "string") &&
    (identity.avatar_url === undefined || typeof identity.avatar_url === "string")
  );
}

function normalizeNotificationSettings(
  payload: unknown
): NotificationSettings {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid notification settings payload");
  }
  const settings = payload as Partial<NotificationSettings>;
  if (
    typeof settings.available !== "boolean" ||
    typeof settings.new_gist !== "boolean" ||
    typeof settings.edited_gist !== "boolean" ||
    (settings.application_server_key !== undefined &&
      typeof settings.application_server_key !== "string") ||
    (settings.available && !settings.application_server_key)
  ) {
    throw new Error("Invalid notification settings payload");
  }
  return {
    available: settings.available,
    ...(settings.application_server_key
      ? { application_server_key: settings.application_server_key }
      : {}),
    new_gist: settings.new_gist,
    edited_gist: settings.edited_gist
  };
}

// The header and the page both need the session; one request per render.
export const fetchCurrentSession = cache(loadCurrentSession);

async function loadCurrentSession(): Promise<SessionIdentity | null> {
  const cookieHeader = await currentSessionCookieHeader();
  if (!cookieHeader) {
    return null;
  }

  const response = await fetch(await apiUrl("/api/v1/auth/session"), {
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Cookie: cookieHeader
    }
  });

  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to load current session: ${response.status}`);
  }

  const payload = await response.json();
  if (!isSessionIdentity(payload)) {
    throw new Error("Invalid session payload");
  }
  return payload;
}

export async function fetchMyGists(
  options: MyGistsOptions = {}
): Promise<MyGistsPayload | null> {
  const cookieHeader = await currentSessionCookieHeader();
  if (!cookieHeader) {
    return null;
  }

  const parameters = new URLSearchParams();
  if (options.query !== undefined) {
    parameters.set("q", options.query);
  }
  if (options.limit !== undefined) {
    parameters.set("limit", String(options.limit));
  }
  if (options.offset !== undefined) {
    parameters.set("offset", String(options.offset));
  }
  if (options.sort !== undefined) {
    parameters.set("sort", options.sort);
  }
  const queryString = parameters.toString();
  const path = `/api/v1/me/gists${queryString ? `?${queryString}` : ""}`;
  const response = await fetch(await apiUrl(path), {
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Cookie: cookieHeader
    }
  });

  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new MyGistsRequestError(response.status);
  }

  return normalizeMyGistsPayload(await response.json());
}

export async function fetchNotificationSettings(): Promise<NotificationSettings | null> {
  const cookieHeader = await currentSessionCookieHeader();
  if (!cookieHeader) {
    return null;
  }

  const response = await fetch(
    await apiUrl("/api/v1/me/notification-settings"),
    {
      cache: "no-store",
      headers: {
        Accept: "application/json",
        Cookie: cookieHeader
      }
    }
  );

  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error(
      `Failed to load notification settings: ${response.status}`
    );
  }
  return normalizeNotificationSettings(await response.json());
}

export function forwardBackendSetCookie(
  frontendResponse: NextResponse,
  backendResponse: Response
) {
  const setCookie = backendResponse.headers.get("set-cookie");
  if (setCookie) {
    frontendResponse.headers.append("Set-Cookie", setCookie);
  }
}

export async function proxyJsonWithSession(
  request: NextRequest,
  path: string
) {
  const cookieHeader = requestSessionCookieHeader(request);
  if (!cookieHeader) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Unauthorized" } },
      { status: 401 }
    );
  }

  const backendResponse = await fetch(await apiUrl(path), {
    cache: "no-store",
    headers: {
      Accept: "application/json",
      Cookie: cookieHeader
    }
  });
  const hasBody = backendResponse.status !== 204;
  const body = hasBody ? await backendResponse.text() : null;
  const response = new NextResponse(body, {
    status: backendResponse.status,
    headers: {
      "Content-Type":
        backendResponse.headers.get("content-type") ?? "application/json"
    }
  });
  forwardBackendSetCookie(response, backendResponse);
  return response;
}

export async function proxyDownloadWithSession(
  request: NextRequest,
  path: string
) {
  const cookieHeader = requestSessionCookieHeader(request);
  if (!cookieHeader) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Unauthorized" } },
      { status: 401 }
    );
  }

  const backendResponse = await fetch(await apiUrl(path), {
    cache: "no-store",
    headers: {
      Accept: "application/zip",
      Cookie: cookieHeader
    }
  });
  const headers = new Headers();
  for (const name of ["content-type", "content-disposition"]) {
    const value = backendResponse.headers.get(name);
    if (value) {
      headers.set(name, value);
    }
  }
  headers.set("Cache-Control", "private, no-store");
  const response = new NextResponse(await backendResponse.arrayBuffer(), {
    status: backendResponse.status,
    headers
  });
  forwardBackendSetCookie(response, backendResponse);
  return response;
}

export async function deleteWithSession(
  request: NextRequest,
  path: string
) {
  const cookieHeader = requestSessionCookieHeader(request);
  if (!cookieHeader) {
    return null;
  }

  return fetch(await apiUrl(path), {
    cache: "no-store",
    method: "DELETE",
    headers: {
      Accept: "application/json",
      Cookie: cookieHeader
    }
  });
}

export async function proxyDeleteWithSession(
  request: NextRequest,
  path: string
) {
  const backendResponse = await deleteWithSession(request, path);
  if (!backendResponse) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Unauthorized" } },
      { status: 401 }
    );
  }

  const hasBody = backendResponse.status !== 204;
  const body = hasBody ? await backendResponse.text() : null;
  const headers = new Headers();
  const contentType = backendResponse.headers.get("content-type");
  if (contentType) {
    headers.set("Content-Type", contentType);
  }
  const response = new NextResponse(body, {
    status: backendResponse.status,
    headers
  });
  forwardBackendSetCookie(response, backendResponse);
  return response;
}

function isSameOriginJsonMutation(request: NextRequest) {
  const origin = request.headers.get("origin");
  const contentType = request.headers.get("content-type") ?? "";
  const host = request.headers.get("host");
  const forwardedProtocol = request.headers
    .get("x-forwarded-proto")
    ?.split(",", 1)[0]
    ?.trim();
  let originMatches = false;
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      const requestProtocol =
        forwardedProtocol ?? request.nextUrl.protocol.replace(/:$/, "");
      originMatches =
        parsedOrigin.host === host &&
        parsedOrigin.protocol === `${requestProtocol}:`;
    } catch {
      originMatches = false;
    }
  }
  return (
    originMatches &&
    contentType.toLowerCase().startsWith("application/json")
  );
}

export async function proxyJsonMutationWithSession(
  request: NextRequest,
  path: string,
  method: "POST" | "PUT" | "DELETE"
) {
  if (!isSameOriginJsonMutation(request)) {
    return NextResponse.json(
      { error: { code: "forbidden", message: "Forbidden" } },
      { status: 403 }
    );
  }
  const cookieHeader = requestSessionCookieHeader(request);
  if (!cookieHeader) {
    return NextResponse.json(
      { error: { code: "unauthorized", message: "Unauthorized" } },
      { status: 401 }
    );
  }

  const backendResponse = await fetch(await apiUrl(path), {
    cache: "no-store",
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Cookie: cookieHeader
    },
    body: await request.text()
  });
  const hasBody = backendResponse.status !== 204;
  const body = hasBody ? await backendResponse.text() : null;
  const headers = new Headers();
  const contentType = backendResponse.headers.get("content-type");
  if (contentType) {
    headers.set("Content-Type", contentType);
  }
  const response = new NextResponse(body, {
    status: backendResponse.status,
    headers
  });
  forwardBackendSetCookie(response, backendResponse);
  return response;
}

function clearSessionCookie(response: NextResponse) {
  response.cookies.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    maxAge: 0,
    path: "/",
    sameSite: "lax",
    secure: true
  });
}

export async function logoutAndRedirect(request: NextRequest) {
  const cookieHeader = requestSessionCookieHeader(request);
  const backendResponse = await fetch(await apiUrl("/api/v1/auth/session"), {
    cache: "no-store",
    method: "DELETE",
    headers: cookieHeader
      ? {
          Cookie: cookieHeader
        }
      : undefined
  });
  const response = NextResponse.redirect(new URL("/login", request.url), {
    status: 303
  });
  forwardBackendSetCookie(response, backendResponse);
  if (!backendResponse.headers.get("set-cookie")) {
    clearSessionCookie(response);
  }
  return response;
}
