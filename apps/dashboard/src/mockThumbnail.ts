// Mock-only: native <img> requests (such as artifact thumbnails) bypass
// window.fetch, so attach the mock bearer token here when signed in; otherwise
// MSW treats them as anonymous and 404s private artifact thumbnails.
// Like the session cookie it stands in for, never inject it on credentials:"omit".
import { getResponse, type HttpHandler, http } from "msw";

export function thumbnailAuthHandlers(
  main: HttpHandler[],
  signedOut: boolean,
): HttpHandler[] {
  if (signedOut) return [];
  return [
    http.get("*/api/v1/artifacts/:id/thumbnail", async ({ request }) => {
      if (
        request.credentials === "omit" ||
        request.headers.has("authorization") ||
        request.headers.get("x-oa-embed") === "1" ||
        new URL(request.url).searchParams.get("embed") === "1"
      )
        return;
      const headers = new Headers(request.headers);
      headers.set("Authorization", "Bearer mock");
      return getResponse(
        main,
        new Request(request.url, {
          method: request.method,
          headers,
          credentials: request.credentials,
        }),
      );
    }),
  ];
}
