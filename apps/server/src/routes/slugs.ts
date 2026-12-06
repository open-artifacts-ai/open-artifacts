import { slugPath, viewerPath } from "@oa/shared";
import type { Context } from "hono";
import { authorize, caller } from "../auth/authz.js";
import {
  ApiError,
  appOrigin,
  contentOrigin,
  isD1QuotaError,
  isStorageFailure,
} from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  isSlugUrlsEnabled,
  type PublicPageOg,
  publicOgForPage,
  resolveSlugTarget,
} from "../services/slugs.js";
import type { AppType } from "./index.js";
import { instanceMeta } from "./shell.js";

const SITE = "Open Artifacts";
const notFound = () => new ApiError("not_found", "Not found");

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function ogTags(og: PublicPageOg): string {
  const m = (p: string, v: string) =>
    `<meta property="${p}" content="${esc(v)}">`;
  return [
    m("og:title", og.title),
    og.description ? m("og:description", og.description) : "",
    m("og:type", "website"),
    m("og:url", og.url),
    og.image ? m("og:image", og.image) : "",
  ].join("");
}

async function serveSlugShell(
  c: Context<AppEnv>,
  id: string,
): Promise<Response> {
  const [og, meta, index] = await Promise.all([
    publicOgForPage(c.env, id),
    instanceMeta(c.env),
    c.env.ASSETS.fetch(new Request(new URL("/", c.req.url))),
  ]);
  if (!index.ok) return index;
  const canonical =
    `<link rel="canonical" href="${esc(appOrigin(c.env) + viewerPath(id))}">` +
    `<meta name="oa-artifact-id" content="${esc(id)}">`;
  const rewritten = new HTMLRewriter()
    .on("title", {
      element(e) {
        e.setInnerContent(og ? `${og.title} · ${SITE}` : SITE);
      },
    })
    .on("head", {
      element(e) {
        e.append(
          canonical +
            `<link rel="preconnect" href="${esc(contentOrigin(c.env))}">` +
            meta +
            (og ? ogTags(og) : ""),
          { html: true },
        );
      },
    })
    .transform(index);
  return new Response(rewritten.body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      Vary: "Sec-Fetch-Dest",
    },
  });
}

/**
 * #3997 Slice 2: optional human-readable slugged URLs (`/@<handle>/<slug>`) and
 * API resolver (`/api/v1/resolve-slug/:handle/:slug`), gated behind the Quonfig
 * runtime flag.
 *
 * Security invariant (private-slug non-enumeration):
 * Read authorization (`authorize(..., "view")`) ALWAYS runs BEFORE deciding
 * whether to return a 308 rename redirect or serve the page. Unauthorized
 * callers get the exact same 404 as flag-off, nonexistent handle, nonexistent
 * slug, or trashed page — never a 308 leaking a renamed private title.
 */
export function mountSlugs(app: AppType): void {
  app.get("/:atHandle{@[^/]+}/:slug", async (c) => {
    const who = caller(c);
    if (!(await isSlugUrlsEnabled(c.env, who, execCtx(c)))) throw notFound();
    const target = await resolveSlugTarget(
      c.env,
      (c.req.param("atHandle") ?? "").replace(/^@/, ""),
      c.req.param("slug") ?? "",
    );
    if (!target) throw notFound();
    try {
      await authorize(c.env, who, target.artifactId, "view");
    } catch (e) {
      if (isStorageFailure(e) || isD1QuotaError(e)) throw e;
      throw notFound();
    }
    if (target.kind === "redirect") {
      // Relative path starting with `/@`: never an open redirect.
      const base = slugPath(target.ownerHandle, target.currentSlug);
      const qs = new URL(c.req.url).search;
      return new Response(null, {
        status: 308,
        headers: {
          Location: qs ? `${base}${qs}` : base,
          "Cache-Control": "no-store",
        },
      });
    }
    return serveSlugShell(c, target.artifactId);
  });

  app.get("/api/v1/resolve-slug/:handle/:slug", async (c) => {
    const who = caller(c);
    if (!(await isSlugUrlsEnabled(c.env, who, execCtx(c)))) throw notFound();
    const target = await resolveSlugTarget(
      c.env,
      c.req.param("handle") ?? "",
      c.req.param("slug") ?? "",
    );
    if (!target) throw notFound();
    try {
      await authorize(c.env, who, target.artifactId, "view");
    } catch (e) {
      if (isStorageFailure(e) || isD1QuotaError(e)) throw e;
      throw notFound();
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      id: target.artifactId,
      handle: target.ownerHandle,
      slug: target.currentSlug,
      canonicalPath: viewerPath(target.artifactId),
      slugPath: slugPath(target.ownerHandle, target.currentSlug),
      redirect: target.kind === "redirect",
    });
  });
}
