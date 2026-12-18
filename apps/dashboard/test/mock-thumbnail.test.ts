import { createHandlers, fixtures } from "@oa/shared/mocks";
import { getResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { thumbnailAuthHandlers } from "../src/mockThumbnail";

const privateWithThumbnail = fixtures.artifacts.find(
  (a) => a.visibility === "private" && a.thumbnailUrl,
);
if (!privateWithThumbnail?.thumbnailUrl) {
  throw new Error("Expected a private fixture artifact with thumbnailUrl");
}
const PRIVATE_THUMBNAIL_URL = `http://localhost${privateWithThumbnail.thumbnailUrl}`;

describe("thumbnailAuthHandlers", () => {
  it("injects Bearer mock and returns 200 for signed-in private artifact thumbnails", async () => {
    const seenAuth: (string | null)[] = [];
    const main = [
      http.get("*/api/v1/artifacts/:id/thumbnail", ({ request }) => {
        seenAuth.push(request.headers.get("authorization"));
      }),
      ...createHandlers(),
    ];
    const handlers = [...thumbnailAuthHandlers(main, false), ...main];

    const res = await getResponse(handlers, new Request(PRIVATE_THUMBNAIL_URL));
    expect(res?.status).toBe(200);
    expect(res?.headers.get("content-type")).toBe("image/webp");
    expect(seenAuth).toEqual(["Bearer mock"]);
  });

  it("does not inject auth on credentials: omit requests and returns 404 for private artifacts", async () => {
    const seenAuth: (string | null)[] = [];
    const main = [
      http.get("*/api/v1/artifacts/:id/thumbnail", ({ request }) => {
        seenAuth.push(request.headers.get("authorization"));
      }),
      ...createHandlers(),
    ];
    const handlers = [...thumbnailAuthHandlers(main, false), ...main];

    const res = await getResponse(
      handlers,
      new Request(PRIVATE_THUMBNAIL_URL, { credentials: "omit" }),
    );
    expect(res?.status).toBe(404);
    expect(seenAuth).toEqual([null]);
  });

  it("leaves thumbnail requests unauthenticated when signed out", async () => {
    const main = createHandlers();
    const handlers = [...thumbnailAuthHandlers(main, true), ...main];

    const res = await getResponse(handlers, new Request(PRIVATE_THUMBNAIL_URL));
    expect(res?.status).toBe(404);
  });
});
