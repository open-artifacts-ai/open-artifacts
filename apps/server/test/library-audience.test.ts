// #3292 S4: Library "Who can see" audience filter & non-leaking shareCount.
import { env } from "cloudflare:workers";
import { type ArtifactSummary, type Page, R, type SearchHit } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { listQuery } from "../src/services/artifacts.js";
import { getUser } from "../src/services/users.js";
import { api, login, runIndex } from "./helpers.js";

const HOSTED: Env = {
  ...env,
  HOSTED: "1",
  FEATURES: "spaces",
} as Env;

const app = createApp();

type TestUser = Awaited<ReturnType<typeof login>> & { email: string };
let owner: TestUser;
let viewer: TestUser;
let editor: TestUser;
let manager: TestUser;

async function makeUser(
  email: string,
  role: "owner" | "member",
): Promise<TestUser> {
  return { ...(await login(email, role)), email };
}

async function putShareOk(
  cookie: string,
  artifactId: string,
  email: string,
  role: "viewer" | "commenter" | "editor",
  e: Env = HOSTED,
): Promise<void> {
  const res = await api(
    app as never,
    R.shares(artifactId),
    cookie,
    { method: "PUT", body: { email, role } },
    e,
  );
  expect(res.status, `share ${artifactId} with ${email}`).toBe(200);
}

async function publishPage(
  cookie: string,
  body: Record<string, unknown>,
  e: Env = HOSTED,
): Promise<ArtifactSummary> {
  const res = await api(
    app as never,
    R.artifacts,
    cookie,
    {
      method: "POST",
      body,
    },
    e,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as ArtifactSummary;
}

async function listIds(
  cookie: string,
  query: string,
  e: Env = HOSTED,
): Promise<ArtifactSummary[]> {
  const res = await api(app as never, `${R.artifacts}?${query}`, cookie, {}, e);
  expect(res.status).toBe(200);
  return ((await res.json()) as Page<ArtifactSummary>).items;
}

beforeAll(async () => {
  const tag = Math.random().toString(36).slice(2, 8);
  owner = await makeUser(`aud-owner-${tag}@x.com`, "owner");
  viewer = await makeUser(`aud-viewer-${tag}@x.com`, "member");
  editor = await makeUser(`aud-editor-${tag}@x.com`, "member");
  manager = await makeUser(`aud-mgr-${tag}@x.com`, "member");
});

describe("Library audience filter and shareCount (#3292 S4)", () => {
  it("partitions visible pages cleanly across only_me, shared, team, and public", async () => {
    // Create a shared space managed by `manager` where `owner` is also a manager
    const spRes = await api(
      app as never,
      "/api/v1/spaces",
      owner.cookie,
      { method: "POST", body: { name: `AudEng-${Date.now()}` } },
      HOSTED,
    );
    expect(spRes.status).toBe(201);
    const space = (await spRes.json()) as { id: string; name: string };
    await api(
      app as never,
      `/api/v1/spaces/${space.id}/members/${manager.userId}`,
      owner.cookie,
      { method: "PUT", body: { role: "manager" } },
      HOSTED,
    );
    await api(
      app as never,
      `/api/v1/spaces/${space.id}/members/${viewer.userId}`,
      owner.cookie,
      { method: "PUT", body: { role: "viewer" } },
      HOSTED,
    );

    const soloPriv = await publishPage(owner.cookie, {
      title: "Solo Private",
      format: "markdown",
      visibility: "private",
      content: "only me",
    });
    const sharedPriv = await publishPage(owner.cookie, {
      title: "Direct Shared Private",
      format: "markdown",
      visibility: "private",
      content: "shared with two",
    });
    await putShareOk(owner.cookie, sharedPriv.id, viewer.email, "viewer");
    await putShareOk(owner.cookie, sharedPriv.id, editor.email, "editor");

    const spacePriv = await publishPage(owner.cookie, {
      title: "Space Private",
      format: "html",
      visibility: "private",
      spaceId: space.id,
      content: "<p>space</p>",
    });
    const teamPage = await publishPage(owner.cookie, {
      title: "Team Note",
      format: "markdown",
      visibility: "team",
      content: "team",
    });
    const pubPage = await publishPage(owner.cookie, {
      title: "Public Doc",
      format: "markdown",
      visibility: "public",
      content: "public",
    });
    // Another person's private page shared with `owner`
    const incomingPriv = await publishPage(editor.cookie, {
      title: "Incoming Private Share",
      format: "markdown",
      visibility: "private",
      content: "from editor",
    });
    await putShareOk(editor.cookie, incomingPriv.id, owner.email, "viewer");
    await putShareOk(editor.cookie, incomingPriv.id, viewer.email, "viewer");

    const ours = new Set([
      soloPriv.id,
      sharedPriv.id,
      spacePriv.id,
      teamPage.id,
      pubPage.id,
      incomingPriv.id,
    ]);
    const pick = (items: ArtifactSummary[]) =>
      items.filter((a) => ours.has(a.id)).map((a) => a.id);

    const onlyMe = await listIds(
      owner.cookie,
      "scope=all&audience=only_me&limit=100",
    );
    expect(pick(onlyMe)).toEqual([soloPriv.id]);

    const shared = await listIds(
      owner.cookie,
      "scope=all&audience=shared&limit=100",
    );
    expect(new Set(pick(shared))).toEqual(
      new Set([sharedPriv.id, spacePriv.id, incomingPriv.id]),
    );

    const team = await listIds(
      owner.cookie,
      "scope=all&audience=team&limit=100",
    );
    expect(pick(team)).toEqual([teamPage.id]);

    const pub = await listIds(
      owner.cookie,
      "scope=all&audience=public&limit=100",
    );
    expect(pick(pub)).toEqual([pubPage.id]);

    // Combines cleanly with format filter and archived flag
    const sharedHtml = await listIds(
      owner.cookie,
      "scope=all&audience=shared&format=html&limit=100",
    );
    expect(pick(sharedHtml)).toEqual([spacePriv.id]);

    await api(
      app as never,
      R.artifact(soloPriv.id),
      owner.cookie,
      { method: "PATCH", body: { archived: true } },
      HOSTED,
    );
    expect(
      pick(await listIds(owner.cookie, "scope=all&audience=only_me&limit=100")),
    ).toEqual([]);
    expect(
      pick(
        await listIds(
          owner.cookie,
          "scope=all&audience=only_me&archived=true&limit=100",
        ),
      ),
    ).toEqual([soloPriv.id]);
    // Unarchive back
    await api(
      app as never,
      R.artifact(soloPriv.id),
      owner.cookie,
      { method: "PATCH", body: { archived: false } },
      HOSTED,
    );

    // Invalid audience rejected with 400
    const bad = await api(
      app as never,
      `${R.artifacts}?audience=everyone`,
      owner.cookie,
      {},
      HOSTED,
    );
    expect(bad.status).toBe(400);
  });

  it("exposes shareCount only to callers who can share, never to viewers, editors, or anonymous visitors", async () => {
    const spRes = await api(
      app as never,
      "/api/v1/spaces",
      owner.cookie,
      { method: "POST", body: { name: `ShareCnt-${Date.now()}` } },
      HOSTED,
    );
    const space = (await spRes.json()) as { id: string };
    await api(
      app as never,
      `/api/v1/spaces/${space.id}/members/${manager.userId}`,
      owner.cookie,
      { method: "PUT", body: { role: "manager" } },
      HOSTED,
    );
    await api(
      app as never,
      `/api/v1/spaces/${space.id}/members/${viewer.userId}`,
      owner.cookie,
      { method: "PUT", body: { role: "viewer" } },
      HOSTED,
    );

    const uniqueWord = `ShareCountToken${Date.now()}`;
    const priv = await publishPage(owner.cookie, {
      title: `Secret ${uniqueWord}`,
      format: "markdown",
      visibility: "private",
      content: uniqueWord,
    });
    const spaceArt = await publishPage(owner.cookie, {
      title: `Space ${uniqueWord}`,
      format: "markdown",
      visibility: "private",
      spaceId: space.id,
      content: uniqueWord,
    });
    const pub = await publishPage(owner.cookie, {
      title: `Public ${uniqueWord}`,
      format: "markdown",
      visibility: "public",
      content: uniqueWord,
    });

    // Share priv with viewer + editor (count = 2), spaceArt with editor (count = 1), pub with viewer (count = 1)
    await putShareOk(owner.cookie, priv.id, viewer.email, "viewer");
    await putShareOk(owner.cookie, priv.id, editor.email, "editor");
    await putShareOk(owner.cookie, spaceArt.id, editor.email, "editor");
    await putShareOk(owner.cookie, pub.id, viewer.email, "viewer");

    await runIndex(priv.id);
    await runIndex(spaceArt.id);

    // Owner (can share) sees exact shareCount on list, get, and search
    const ownerList = await listIds(owner.cookie, "scope=all&limit=100");
    expect(ownerList.find((a) => a.id === priv.id)?.shareCount).toBe(2);
    expect(ownerList.find((a) => a.id === spaceArt.id)?.shareCount).toBe(1);
    const ownerGet = (await (
      await api(app as never, R.artifact(priv.id), owner.cookie, {}, HOSTED)
    ).json()) as ArtifactSummary;
    expect(ownerGet.shareCount).toBe(2);
    const ownerSearch = (await (
      await api(
        app as never,
        `${R.search}?q=${uniqueWord}`,
        owner.cookie,
        {},
        HOSTED,
      )
    ).json()) as Page<SearchHit>;
    expect(ownerSearch.items.find((a) => a.id === priv.id)?.shareCount).toBe(2);

    // Space manager (can share spaceArt) sees shareCount = 1 on spaceArt
    const mgrGet = (await (
      await api(
        app as never,
        R.artifact(spaceArt.id),
        manager.cookie,
        {},
        HOSTED,
      )
    ).json()) as ArtifactSummary;
    expect(mgrGet.shareCount).toBe(1);

    // Viewer & editor (cannot share) NEVER see shareCount on list, get, or search
    for (const nonSharer of [viewer, editor]) {
      const l = await listIds(nonSharer.cookie, "scope=all&limit=100");
      expect(l.find((a) => a.id === priv.id)?.shareCount).toBeUndefined();
      const g = (await (
        await api(
          app as never,
          R.artifact(priv.id),
          nonSharer.cookie,
          {},
          HOSTED,
        )
      ).json()) as ArtifactSummary;
      expect(g.shareCount).toBeUndefined();
      const sr = (await (
        await api(
          app as never,
          `${R.search}?q=${uniqueWord}`,
          nonSharer.cookie,
          {},
          HOSTED,
        )
      ).json()) as Page<SearchHit>;
      expect(
        sr.items.find((a) => a.id === priv.id)?.shareCount,
      ).toBeUndefined();
    }

    // Anonymous visitor on public page NEVER sees shareCount
    const anonGet = (await (
      await api(app as never, R.artifact(pub.id), null, {}, HOSTED)
    ).json()) as ArtifactSummary;
    expect(anonGet.shareCount).toBeUndefined();
  });

  it("audience queries use indexes with no full table scan", async () => {
    const u = await getUser(HOSTED, owner.userId);
    expect(u).not.toBeNull();
    for (const audience of ["only_me", "shared", "team", "public"] as const) {
      const q = listQuery(
        HOSTED,
        { kind: "user", user: u! },
        { scope: "all", limit: 25, includeDeleted: false, audience },
      ).toSQL();
      const { results } = await HOSTED.DB.prepare(`explain query plan ${q.sql}`)
        .bind(...q.params)
        .all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join("\n");
      expect(plan, `plan for audience=${audience}`).not.toMatch(
        /\bSCAN (artifacts|shares)\b/,
      );
    }
  });
});
