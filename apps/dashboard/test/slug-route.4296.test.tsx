// #4296: `/@<handle>/<slug>` renders the artifact viewer, never Not found:
// from the server's <meta name="oa-artifact-id"> on the first load (only for
// the path it was served for), else from R.resolveSlug.
import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it } from "vitest";
import { router as appRouter } from "../src/router";
import { resetBootSlugTarget } from "../src/viewer/SlugRoute";
import { installClock } from "./clock";
import { installHarness, lastRedirect, mount, server } from "./harness";

installHarness();
installClock();

const idOf = (title: string) =>
  (fixtures.artifacts.find((a) => a.title === title) as { id: string }).id;
const OWNED = idOf("Landing page");
const OTHER = idOf("Q4 report");

const frameTitled = (title: string) =>
  waitFor(() => {
    const f = document.querySelector("iframe");
    if (!f || f.getAttribute("title") !== title)
      throw new Error(`no iframe titled ${title}`);
    return f;
  });

/** The resolve-slug paths asked for (this handler sits ahead of `seen`). */
const asked: string[] = [];
const resolveTo = (
  map: Record<string, { id: string; slugPath?: string; redirect?: boolean }>,
) =>
  server.use(
    http.get("*/api/v1/resolve-slug/:handle/:slug", ({ params, request }) => {
      asked.push(new URL(request.url).pathname);
      const key = `${params.handle}/${params.slug}`;
      const hit = map[key];
      if (!hit)
        return HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        );
      const [, h, s] = /^\/@([^/]+)\/(.+)$/.exec(
        hit.slugPath ?? `/@${key}`,
      ) as RegExpExecArray;
      return HttpResponse.json({
        id: hit.id,
        handle: h,
        slug: s,
        canonicalPath: `/a/${hit.id}`,
        slugPath: `/@${h}/${s}`,
        redirect: hit.redirect ?? false,
      });
    }),
  );

const setBootMeta = (path: string, id: string) => {
  window.history.replaceState(null, "", path);
  const m = document.createElement("meta");
  m.name = "oa-artifact-id";
  m.content = id;
  document.head.append(m);
  resetBootSlugTarget();
};

afterEach(() => {
  asked.length = 0;
  for (const m of document.querySelectorAll('meta[name="oa-artifact-id"]'))
    m.remove();
  window.history.replaceState(null, "", "/");
  resetBootSlugTarget();
});

describe("/@<handle>/<slug> route (#4296)", () => {
  it("is a real route: the router matches it with both params", () => {
    const m = appRouter.matchRoutes("/@leo/brainstorm-share-pane-facelift");
    const leaf = m[m.length - 1];
    expect(leaf?.routeId).toBe("/@{$handle}/$slug");
    expect(leaf?.params).toMatchObject({
      handle: "leo",
      slug: "brainstorm-share-pane-facelift",
    });
    // Paths without the @ keep their own routes.
    expect(appRouter.matchRoutes("/a/x").at(-1)?.routeId).toBe("/a/$id");
    expect(appRouter.matchRoutes("/leo/x").at(-1)?.routeId).not.toBe(
      "/@{$handle}/$slug",
    );
  });

  it("renders the artifact from the server's meta on first load, without asking the API", async () => {
    setBootMeta("/@leo/landing", OWNED);
    resolveTo({});
    mount("/@leo/landing?thread=t1");
    await frameTitled("Landing page");
    expect(screen.queryByText("Page not found")).toBeNull();
    expect(asked).toEqual([]);
  });

  it("never reads a stale meta after an SPA navigation to another slug", async () => {
    setBootMeta("/@leo/landing", OWNED);
    resolveTo({ "leo/q4": { id: OTHER } });
    const r = mount("/@leo/landing");
    await frameTitled("Landing page");
    await r.navigate({ href: "/@leo/q4?v=1" });
    await frameTitled("Q4 report");
    expect(asked).toEqual([R.resolveSlug("leo", "q4")]);
  });

  it("resolves via the API on an SPA load and follows an old link to the current one, keeping the query", async () => {
    resolveTo({
      "leo/old-name": {
        id: OWNED,
        slugPath: "/@leo/new-name",
        redirect: true,
      },
      "leo/new-name": { id: OWNED },
    });
    const r = mount("/@leo/old-name?thread=t9");
    await frameTitled("Landing page");
    await waitFor(() =>
      expect(r.state.location.pathname).toBe("/@leo/new-name"),
    );
    expect(r.state.location.searchStr).toContain("thread=t9");
  });

  it("shows Not found when the server refuses (flag off, missing, or no access)", async () => {
    resolveTo({});
    mount("/@leo/nothing-here");
    expect(await screen.findByText("Page not found")).toBeInTheDocument();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("shows Not found for a malformed slug without asking the API", async () => {
    resolveTo({});
    mount("/@leo/Not_A_Slug!");
    expect(await screen.findByText("Page not found")).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it("sends a signed-out visitor to sign in, then back to the readable link", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json(
          { error: { code: "unauthorized", message: "no" } },
          { status: 401 },
        ),
      ),
    );
    resolveTo({});
    mount("/@leo/private-thing?thread=t1");
    await waitFor(() => expect(lastRedirect).toHaveBeenCalled());
    const to = new URL(lastRedirect.mock.calls[0]?.[0] ?? "", "http://x");
    expect(to.searchParams.get("next")).toBe("/@leo/private-thing?thread=t1");
  });
});
