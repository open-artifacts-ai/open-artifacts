// #3313: the authz matrix's site-host rows. A custom-domain site host answers
// only its site: every caller (cookie session, PAT, anonymous) gets 404 for
// every app, auth, OAuth, MCP, bus and runtime path there, and no response
// ever sets a cookie. A hub never shows a private, team-only or deleted page
// through any route, whoever asks.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type Member, newId } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createPat } from "../../src/auth/pat.js";
import type { ArtifactRuntime } from "../../src/runtime/do.js";
import { runtimeStub } from "../../src/runtime/do.js";
import { patch, publish, softDelete } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { login, runIndex } from "../helpers.js";
import { callWorker, E } from "../mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase().replace(/\d/g, "q");
const HOST = `authz-hub-${tag}.example.com`;
let owner: Member;
let cookie = "";
let pat = "";
let hub = "";
let privId = "";

const CALLERS = ["cookie", "pat", "anonymous"] as const;
const headersFor = (who: (typeof CALLERS)[number]): Record<string, string> =>
  who === "cookie"
    ? { cookie, "x-oa-request": "1" }
    : who === "pat"
      ? { authorization: `Bearer ${pat}` }
      : {};

const call = (
  who: (typeof CALLERS)[number],
  path: string,
  init: RequestInit = {},
) =>
  callWorker(
    new Request(`https://${HOST}${path}`, {
      ...init,
      headers: { ...headersFor(who), ...(init.headers ?? {}) },
    }),
    E({ SITE_HOSTS: HOST }),
  );

const pub = async (input: Record<string, unknown>) => {
  const r = await publish(env, owner, input as never, null);
  await runIndex(r.id);
  return r.id;
};
const setDoc = (id: string, coll: string, doc: string, data: unknown) =>
  runInDurableObject(
    runtimeStub(env, id) as unknown as DurableObjectStub<ArtifactRuntime>,
    (i) => i.set(coll, doc, data, `u:${owner.id}`),
  );
const md = (title: string, text: string, visibility: string) =>
  pub({
    title,
    format: "markdown",
    entry: "p.md",
    files: { "p.md": text },
    visibility,
  });

beforeAll(async () => {
  const l = await login(`authz-hub-${tag}@x.com`, "owner");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no owner");
  owner = m;
  cookie = l.cookie;
  pat = (await createPat(env, m.id, "site-host")).token;
  hub = await pub({
    title: "Hub",
    format: "html",
    entry: "index.html",
    files: { "index.html": "<p>CMS</p>" },
    visibility: "public",
    capabilities: { db: true, viewer: true },
    dataWriters: "editors",
  });
  const pubId = await md("Open", `open walrus${tag}`, "public");
  privId = await md("Private", `private walrus${tag}`, "private");
  const teamId = await md("Team", `team walrus${tag}`, "team");
  const goneId = await md("Gone", `gone walrus${tag}`, "public");
  await softDelete(env, owner, goneId);
  await setDoc(hub, "config", "site", { title: "Authz", kind: "docs" });
  for (const [slug, id] of [
    ["open", pubId],
    ["priv", privId],
    ["team", teamId],
    ["gone", goneId],
  ] as const)
    await setDoc(hub, "pages", slug, {
      artifactId: id,
      title: slug,
      status: "published",
    });
  const now = Date.now();
  await env.DB.prepare(
    `insert into sites (host, artifact_id, mode, robots_index, created_by, created_at, updated_at)
     values (?1, ?2, 'hub', 1, ?3, ?4, ?4)`,
  )
    .bind(HOST, hub, owner.id, now)
    .run();
});

const APP_PATHS = [
  "/api/v1/me",
  "/api/v1/artifacts",
  "/api/v1/sites",
  "/auth/login",
  "/oauth/authorize",
  "/mcp",
  "/bus/connect",
  "/_oa/manifest.json",
  "/a/AAAAAAAAAAAAAAAA",
  "/.well-known/oauth-authorization-server",
];

describe("a site host answers only its site, for every caller", () => {
  for (const who of CALLERS)
    it(`${who}: app paths are 404 and nothing sets a cookie`, async () => {
      for (const p of APP_PATHS) {
        const r = await call(who, p);
        expect(r.status, `${who} ${p}`).toBe(404);
        expect(r.headers.get("set-cookie"), `${who} ${p}`).toBeNull();
      }
      const w = await call(who, "/api/v1/artifacts", { method: "POST" });
      expect(w.status, who).toBe(405);
    });

  for (const who of CALLERS)
    it(`${who}: private, team-only and deleted pages never show`, async () => {
      expect((await call(who, "/open")).status).toBe(200);
      for (const slug of ["priv", "team", "gone"]) {
        for (const p of [`/${slug}`, `/${slug}.md`, `/${slug}/p.md`])
          expect((await call(who, p)).status, `${who} ${p}`).toBe(404);
      }
      for (const p of [
        "/",
        `/search?q=walrus${tag}`,
        "/rss.xml",
        "/sitemap.xml",
        "/llms.txt",
        "/llms-full.txt",
      ]) {
        const r = await call(who, p);
        expect(r.status, `${who} ${p}`).toBe(200);
        const t = await r.text();
        for (const slug of ["priv", "team", "gone"])
          expect(t, `${who} ${p}`).not.toMatch(
            new RegExp(`/${slug}(?:\\.md)?["<\\s)]`),
          );
        expect(t, `${who} ${p}`).not.toMatch(/(private|team|gone) walrus/);
      }
    });

  it("a Hub made private serves nothing, to anyone", async () => {
    // An eligible HTML Hub (db + viewer, editors), serving first: only the
    // visibility flip can take it down.
    const h = await pub({
      title: "Hub 2",
      format: "html",
      entry: "index.html",
      files: { "index.html": "<p>CMS</p>" },
      visibility: "public",
      capabilities: { db: true, viewer: true },
      dataWriters: "editors",
    });
    await setDoc(h, "config", "site", { title: "Two" });
    const h2 = `authz-priv-${tag}.example.com`;
    const now = Date.now();
    await env.DB.prepare(
      `insert into sites (host, artifact_id, mode, robots_index, created_by, created_at, updated_at)
       values (?1, ?2, 'hub', 1, ?3, ?4, ?4)`,
    )
      .bind(h2, h, owner.id, now)
      .run();
    const at = (who: (typeof CALLERS)[number], p: string) =>
      callWorker(
        new Request(`https://${h2}${p}`, { headers: headersFor(who) }),
        E({ SITE_HOSTS: h2 }),
      );
    const PATHS = ["/", "/robots.txt", "/search?q=x"];
    for (const who of CALLERS)
      for (const p of PATHS)
        expect((await at(who, p)).status, `${who} ${p}`).toBe(200);
    await patch(env, owner, h, { visibility: "private" } as never);
    for (const who of CALLERS)
      for (const p of PATHS)
        expect((await at(who, p)).status, `${who} ${p}`).toBe(404);
  });
});
