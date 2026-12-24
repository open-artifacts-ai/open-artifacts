import { env } from "cloudflare:workers";
import { KNOWLEDGE_GRAPH_FLAG, newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { callerOf } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import app from "../src/index.js";

const fetcher = app as unknown as Parameters<typeof api>[0];

import {
  cleanupArtifactGraph,
  getArtifactBacklinks,
  getArtifactEntities,
  getEntityTimeline,
  indexArtifactGraph,
  indexCommentGraph,
  linkSupersedesDecision,
  listEntities,
  removeCommentGraph,
  reviewArtifactEntity,
  tagArtifactEntity,
  unlinkSupersedesDecision,
} from "../src/page-reads/knowledge-graph.js";
import { publish } from "../src/services/artifacts.js";
import {
  maybeCleanupArtifactGraph,
  maybeIndexArtifactGraph,
} from "../src/services/knowledge-graph.js";
import { putShare } from "../src/services/shares.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const E = env as unknown as Env;
const kgEnv = (on = true): Env => ({
  ...E,
  FLAG_OVERRIDES: on
    ? `${KNOWLEDGE_GRAPH_FLAG}=true`
    : `${KNOWLEDGE_GRAPH_FLAG}=false`,
});

async function makeUser(prefix: string, domain = "acme.example") {
  const email = `${prefix}-${newId().slice(0, 8)}@${domain}`;
  const handle = `${prefix.replace(/[^a-z0-9]/gi, "").toLowerCase()}${newId().slice(0, 6).toLowerCase()}`;
  const { userId, cookie } = await login(email, "member");
  await E.DB.prepare("update users set handle = ? where id = ?")
    .bind(handle, userId)
    .run();
  const user = await getUser(E, userId);
  if (!user) throw new Error("Failed to load test user");
  return { user, cookie, email, handle, caller: callerOf(user) };
}

async function makeArtifact(
  user: Awaited<ReturnType<typeof makeUser>>["user"],
  title: string,
  content = "hello",
) {
  return publish(
    E,
    user,
    { format: "markdown", title, content } as never,
    null,
  );
}

describe("Knowledge Graph Slice 1 (#5718)", () => {
  it("fails closed with 404 and zero DB writes when knowledge.graph is off", async () => {
    const owner = await makeUser("kgoff");
    const art = await makeArtifact(owner.user, "Target");
    const offEnv = kgEnv(false);

    for (const [method, path] of [
      ["GET", `/api/v1/artifacts/${art.id}/backlinks`],
      ["POST", `/api/v1/artifacts/${art.id}/links`],
      ["GET", `/api/v1/artifacts/${art.id}/entities`],
      ["POST", `/api/v1/artifacts/${art.id}/entities`],
      ["GET", "/api/v1/entities"],
      ["GET", "/api/v1/entities/domain:acme.example/timeline"],
      ["GET", `/api/v1/graph/rules/folder/${newId()}`],
    ] as const) {
      const res = await api(fetcher, path, owner.cookie, { method }, offEnv);
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    // Background hooks do zero work when flag is off.
    await maybeIndexArtifactGraph(offEnv, art.id, {
      bodyText: "Contact ceo@finqore.com",
    });
    await maybeCleanupArtifactGraph(offEnv, art.id);
    const links = await E.DB.prepare(
      "select count(*) as n from artifact_links where source_artifact_id = ?",
    )
      .bind(art.id)
      .first<{ n: number }>("n");
    const ents = await E.DB.prepare(
      "select count(*) as n from artifact_entities where artifact_id = ?",
    )
      .bind(art.id)
      .first<{ n: number }>("n");
    expect(links).toBe(0);
    expect(ents).toBe(0);
  });

  it("extracts /a/<id>, /@handle/slug, comment backlinks, and deterministic entities", async () => {
    const owner = await makeUser("kgown", "finqore.com");
    const guest = await makeUser("kggst", "gmail.com");

    const target = await makeArtifact(owner.user, "Q4 Pricing Notes");
    const slug = `q4-pricing-${newId().slice(0, 6).toLowerCase()}`;
    await E.DB.prepare("update artifacts set slug = ? where id = ?")
      .bind(slug, target.id)
      .run();

    const byId = await makeArtifact(owner.user, "Board Deck");
    const bySlug = await makeArtifact(owner.user, "Renewal Proposal");

    await indexArtifactGraph(E, target.id, {
      bodyText: "Notes with stuart@finqore.com and personal friend@gmail.com.",
    });
    await indexArtifactGraph(E, byId.id, {
      bodyText: `Links directly to /a/${target.id} and /a/${byId.id} (self ignored).`,
    });
    await indexArtifactGraph(E, bySlug.id, {
      bodyText: `References /@${owner.handle}/${slug}.`,
    });

    await indexCommentGraph(E, {
      artifactId: bySlug.id,
      threadId: "t1",
      commentId: "c1",
      body: `Also see /a/${target.id}`,
      authorEmail: guest.email,
      authorName: "Guest",
    });

    const bl = await getArtifactBacklinks(E, owner.caller, target.id);
    expect(bl.total).toBe(3);
    expect(bl.backlinks.map((b) => b.sourceArtifactId).sort()).toEqual(
      [byId.id, bySlug.id, bySlug.id].sort(),
    );
    expect(bl.backlinks.some((b) => b.linkKind === "comment_ref")).toBe(true);

    // Deterministic entities: finqore.com company present, gmail.com excluded!
    const artEnts = await getArtifactEntities(E, owner.caller, target.id);
    const keys = artEnts.entities.map((e) => e.canonicalKey);
    expect(keys).toContain("domain:finqore.com");
    expect(keys).toContain("email:stuart@finqore.com");
    expect(keys).not.toContain("domain:gmail.com");

    // Removing comment drops comment_ref link.
    await removeCommentGraph(E, bySlug.id, "c1");
    const afterRemove = await getArtifactBacklinks(E, owner.caller, target.id);
    expect(afterRemove.total).toBe(2);
    expect(
      afterRemove.backlinks.some((b) => b.linkKind === "comment_ref"),
    ).toBe(false);
  });

  it("supports bidirectional supersedes decision lineage (create & unlink)", async () => {
    const owner = await makeUser("kglin");
    const older = await makeArtifact(owner.user, "Call Note");
    const newer = await makeArtifact(owner.user, "Final Decision");

    const created = await linkSupersedesDecision(E, owner.caller, newer.id, {
      targetArtifactId: older.id,
      linkKind: "supersedes_decision",
      sourceThreadId: "t-new",
      sourceCommentId: "c-new",
      targetThreadId: "t-old",
      targetCommentId: "c-old",
    });
    expect(created.direction).toBe("supersedes");

    const newerView = await getArtifactBacklinks(E, owner.caller, newer.id);
    expect(newerView.supersedes).toHaveLength(1);
    expect(newerView.supersedes[0]?.artifactId).toBe(older.id);
    expect(newerView.supersededBy).toHaveLength(0);

    const olderView = await getArtifactBacklinks(E, owner.caller, older.id);
    expect(olderView.supersededBy).toHaveLength(1);
    expect(olderView.supersededBy[0]?.artifactId).toBe(newer.id);
    expect(olderView.supersedes).toHaveLength(0);

    await unlinkSupersedesDecision(E, owner.caller, newer.id, older.id);
    const after = await getArtifactBacklinks(E, owner.caller, older.id);
    expect(after.supersededBy).toHaveLength(0);
  });

  it("strictly enforces ACL isolation and excludes sealed Memory pages", async () => {
    const owner = await makeUser("kgacl1", "secretco.example");
    const reader = await makeUser("kgacl2", "partner.example");

    const shared = await makeArtifact(owner.user, "Shared Target");
    const privateLinker = await makeArtifact(
      owner.user,
      "Top Secret Board Memo",
    );
    const sealedFolderId = newId();
    await E.DB.prepare(
      "insert into folders (id, space_id, name, kind, depth, created_by, created_at, updated_at) values (?, ?, 'Memory', 'sealed', 1, ?, 1, 1)",
    )
      .bind(sealedFolderId, owner.user.id, owner.user.id)
      .run();
    const sealedPage = await makeArtifact(owner.user, "Private Memory Note");
    await E.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(sealedFolderId, sealedPage.id)
      .run();

    await putShare(E, owner.user, shared.id, {
      email: reader.email,
      role: "viewer",
    });

    await indexArtifactGraph(E, privateLinker.id, {
      bodyText: `Secretly links /a/${shared.id} and mentions alice@privateonly.example`,
    });
    await indexArtifactGraph(E, sealedPage.id, {
      bodyText: `Sealed link /a/${shared.id} and mentions bob@sealedonly.example`,
    });

    // Reader sees ZERO backlinks and ZERO leaked counts from private or sealed pages.
    const readerBl = await getArtifactBacklinks(E, reader.caller, shared.id);
    expect(readerBl.total).toBe(0);
    expect(readerBl.backlinks).toEqual([]);

    // Owner ALSO sees zero links/entities from sealed Memory page!
    const ownerBl = await getArtifactBacklinks(E, owner.caller, shared.id);
    expect(ownerBl.backlinks.map((b) => b.sourceArtifactId)).toEqual([
      privateLinker.id,
    ]);
    expect(
      ownerBl.backlinks.some((b) => b.sourceArtifactId === sealedPage.id),
    ).toBe(false);

    // Reader cannot see privateonly.example or sealedonly.example in entity list or timeline.
    const readerEntities = await listEntities(E, reader.caller);
    const rKeys = readerEntities.entities.map((e) => e.canonicalKey);
    expect(rKeys).not.toContain("domain:privateonly.example");
    expect(rKeys).not.toContain("domain:sealedonly.example");

    await expect(
      getEntityTimeline(E, reader.caller, "domain:privateonly.example"),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      getEntityTimeline(E, owner.caller, "domain:sealedonly.example"),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("supports reviewed_opt_in suggested entities and never clobbers dismissed rows", async () => {
    const owner = await makeUser("kgrev");
    const art = await makeArtifact(owner.user, "Call Summary");

    // capture_ai defaults to status: "suggested" (pending review).
    const suggested = await tagArtifactEntity(E, owner.caller, art.id, {
      kind: "company",
      displayName: "FinQore.com",
      source: "capture_ai",
      evidence: "Mentioned in transcript",
    });
    expect(suggested.status).toBe("suggested");

    // Suggested entities do NOT appear in confirmed entity directory or timeline yet.
    await expect(
      getEntityTimeline(E, owner.caller, "domain:finqore.com"),
    ).rejects.toMatchObject({ code: "not_found" });

    // Confirming makes it visible in timeline.
    const confirmed = await reviewArtifactEntity(
      E,
      owner.caller,
      art.id,
      suggested.entityId,
      "confirmed",
    );
    expect(confirmed.status).toBe("confirmed");
    const tl = await getEntityTimeline(E, owner.caller, "domain:finqore.com");
    expect(tl.items).toHaveLength(1);
    expect(tl.items[0]?.artifactId).toBe(art.id);

    // Dismissing hides it and re-indexing does NOT resurrect it.
    await reviewArtifactEntity(
      E,
      owner.caller,
      art.id,
      suggested.entityId,
      "dismissed",
    );
    await indexArtifactGraph(E, art.id, {
      bodyText: "Follow up with stuart@finqore.com",
    });
    const ents = await getArtifactEntities(E, owner.caller, art.id, {
      includeDismissed: true,
    });
    const finqore = ents.entities.find(
      (e) => e.canonicalKey === "domain:finqore.com",
    );
    expect(finqore?.status).toBe("dismissed");
  });

  it("cleans up links and entities on trash/archive and supports opt-in folder rules", async () => {
    const owner = await makeUser("kgclean", "clean.example");
    const a1 = await makeArtifact(owner.user, "Source");
    const a2 = await makeArtifact(owner.user, "Target");
    const onEnv = kgEnv(true);

    await indexArtifactGraph(E, a1.id, { bodyText: `See /a/${a2.id}` });
    expect((await getArtifactBacklinks(E, owner.caller, a2.id)).total).toBe(1);

    await cleanupArtifactGraph(E, a1.id);
    expect((await getArtifactBacklinks(E, owner.caller, a2.id)).total).toBe(0);
    expect(
      (await getArtifactEntities(E, owner.caller, a1.id)).entities,
    ).toEqual([]);

    // Folder auto-extract rule defaults to off (false) and toggles cleanly via REST.
    const folderId = newId();
    await E.DB.prepare(
      "insert into folders (id, space_id, name, kind, depth, created_by, created_at, updated_at) values (?, ?, 'Projects', 'normal', 1, ?, 1, 1)",
    )
      .bind(folderId, owner.user.id, owner.user.id)
      .run();

    const getOff = await api(
      fetcher,
      `/api/v1/graph/rules/folder/${folderId}`,
      owner.cookie,
      undefined,
      onEnv,
    );
    expect(getOff.status).toBe(200);
    expect(await getOff.json()).toMatchObject({
      scopeKind: "folder",
      scopeId: folderId,
      enabled: false,
    });

    const putOn = await api(
      fetcher,
      `/api/v1/graph/rules/folder/${folderId}`,
      owner.cookie,
      {
        method: "PUT",
        body: { enabled: true },
      },
      onEnv,
    );
    expect(putOn.status).toBe(200);
    expect(await putOn.json()).toMatchObject({ enabled: true });
  });

  // ------------------------------------------------------- R2 security & bugs

  it("blocks reserved folder: keys, enforces kind consistency, and keeps stored displayName", async () => {
    const owner = await makeUser("kgr2a");
    const other = await makeUser("kgr2b");
    const a = await makeArtifact(owner.user, "Alpha");
    const b = await makeArtifact(other.user, "Beta");

    // Client-supplied folder: prefix is rejected.
    await expect(
      tagArtifactEntity(E, owner.caller, a.id, {
        kind: "project",
        canonicalKey: "folder:some-private-folder",
        displayName: "Probe",
        source: "explicit",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Unknown prefix is rejected.
    await expect(
      tagArtifactEntity(E, owner.caller, a.id, {
        kind: "project",
        canonicalKey: "secret:xyz",
        displayName: "Probe",
        source: "explicit",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // First write establishes canonical kind & displayName.
    const first = await tagArtifactEntity(E, owner.caller, a.id, {
      kind: "company",
      canonicalKey: "domain:stable.example",
      displayName: "Stable Corp",
      source: "explicit",
    });
    expect(first.displayName).toBe("Stable Corp");

    // Second write by another user cannot overwrite displayName or change kind.
    const second = await tagArtifactEntity(E, other.caller, b.id, {
      kind: "company",
      canonicalKey: "domain:stable.example",
      displayName: "Poisoned Name",
      source: "explicit",
    });
    expect(second.displayName).toBe("Stable Corp");

    await expect(
      tagArtifactEntity(E, other.caller, b.id, {
        kind: "person",
        canonicalKey: "domain:stable.example",
        displayName: "Wrong Kind",
        source: "explicit",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses anonymous GET /entities on public artifacts and restricts suggested/dismissed to editors", async () => {
    const owner = await makeUser("kgr2pub", "pubco.example");
    const viewer = await makeUser("kgr2view", "reader.example");
    const art = await makeArtifact(owner.user, "Public Doc");
    const onEnv = kgEnv(true);

    await E.DB.prepare(
      "update artifacts set visibility = 'public' where id = ?",
    )
      .bind(art.id)
      .run();
    await putShare(E, owner.user, art.id, {
      email: viewer.email,
      role: "viewer",
    });
    await indexArtifactGraph(E, art.id, {
      bodyText: "Contact ceo@pubco.example",
    });
    await tagArtifactEntity(E, owner.caller, art.id, {
      kind: "company",
      displayName: "Pending.example",
      source: "capture_ai",
    });
    const dismissed = await tagArtifactEntity(E, owner.caller, art.id, {
      kind: "company",
      displayName: "Dismissed.example",
      source: "capture_ai",
    });
    await reviewArtifactEntity(
      E,
      owner.caller,
      art.id,
      dismissed.entityId,
      "dismissed",
    );

    // Anonymous caller MUST get 401 (no owner/commenter email PII leak!).
    const anonRes = await api(
      fetcher,
      `/api/v1/artifacts/${art.id}/entities`,
      null,
      undefined,
      onEnv,
    );
    expect(anonRes.status).toBe(401);

    // Read-only viewer gets confirmed entities ONLY (never suggested/dismissed).
    const viewerRes = await api(
      fetcher,
      `/api/v1/artifacts/${art.id}/entities?includeSuggested=true&includeDismissed=true`,
      viewer.cookie,
      undefined,
      onEnv,
    );
    expect(viewerRes.status).toBe(200);
    const viewerBody = (await viewerRes.json()) as {
      entities: Array<{ status: string }>;
    };
    expect(viewerBody.entities.every((e) => e.status === "confirmed")).toBe(
      true,
    );

    // Owner/editor sees confirmed + suggested + dismissed when requested.
    const ownerRes = await api(
      fetcher,
      `/api/v1/artifacts/${art.id}/entities?includeSuggested=true&includeDismissed=true`,
      owner.cookie,
      undefined,
      onEnv,
    );
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as {
      entities: Array<{ status: string }>;
    };
    const statuses = new Set(ownerBody.entities.map((e) => e.status));
    expect(statuses.has("suggested")).toBe(true);
    expect(statuses.has("dismissed")).toBe(true);
  });

  it("hides comment backlinks, comment-derived entities, and lineage thread IDs when comments are disabled", async () => {
    const owner = await makeUser("kgr2c1", "cmtowner.example");
    const commenter = await makeUser("kgr2c2", "cmtguest.example");
    const target = await makeArtifact(owner.user, "Target Page");
    const source = await makeArtifact(owner.user, "Source With Comments");
    await putShare(E, owner.user, target.id, {
      email: commenter.email,
      role: "editor",
    });
    await putShare(E, owner.user, source.id, {
      email: commenter.email,
      role: "editor",
    });

    await indexCommentGraph(E, {
      artifactId: source.id,
      threadId: "t-sec",
      commentId: "c-sec",
      body: `Mentions /a/${target.id} and secret@cmtdomain.example`,
      authorEmail: commenter.email,
      authorName: "Commenter",
    });
    await linkSupersedesDecision(E, owner.caller, source.id, {
      targetArtifactId: target.id,
      linkKind: "supersedes_decision",
      sourceThreadId: "t-src",
      sourceCommentId: "c-src",
      targetThreadId: "t-dst",
      targetCommentId: "c-dst",
    });

    // Disable comments on source artifact.
    await E.DB.prepare("update artifacts set comments = 0 where id = ?")
      .bind(source.id)
      .run();

    const bl = await getArtifactBacklinks(E, owner.caller, target.id);
    expect(bl.backlinks.some((b) => b.linkKind === "comment_ref")).toBe(false);
    // Lineage source comment/thread IDs must be scrubbed when source comments are disabled.
    expect(bl.supersededBy[0]?.sourceThreadId).toBeNull();
    expect(bl.supersededBy[0]?.sourceCommentId).toBeNull();
    // Target still has comments enabled.
    expect(bl.supersededBy[0]?.targetThreadId).toBe("t-dst");

    const ents = await getArtifactEntities(E, owner.caller, source.id);
    expect(
      ents.entities.some((e) => e.canonicalKey === "domain:cmtdomain.example"),
    ).toBe(false);
  });

  it("extracts HTML <a href> internal links, escapes LIKE %, avoids ACL shadowing, and handles % in entity refs", async () => {
    const owner = await makeUser("kgr2html");
    const other = await makeUser("kgr2shad");
    const target = await makeArtifact(owner.user, "HTML Target");
    const htmlPage = await makeArtifact(owner.user, "HTML Source");

    // Raw HTML link extracted via linkText even when bodyText stripped tags.
    await indexArtifactGraph(E, htmlPage.id, {
      bodyText: "Click here",
      linkText: `<p><a href="/a/${target.id}">Click here</a></p>`,
    });
    const bl = await getArtifactBacklinks(E, owner.caller, target.id);
    expect(bl.backlinks.some((b) => b.sourceArtifactId === htmlPage.id)).toBe(
      true,
    );

    // ACL shadowing: other user has a private entity with identical displayName.
    const privArt = await makeArtifact(other.user, "Private");
    await tagArtifactEntity(E, other.caller, privArt.id, {
      kind: "company",
      canonicalKey: "domain:private-shadow.example",
      displayName: "Phoenix",
      source: "explicit",
    });
    await tagArtifactEntity(E, owner.caller, target.id, {
      kind: "company",
      canonicalKey: "domain:readable-shadow.example",
      displayName: "Phoenix",
      source: "explicit",
    });
    const tl = await getEntityTimeline(E, owner.caller, "Phoenix");
    expect(tl.entity.canonicalKey).toBe("domain:readable-shadow.example");
    expect(tl.items[0]?.artifactId).toBe(target.id);

    // LIKE escaping: searching q="%" must NOT match unrelated entities.
    const pctList = await listEntities(E, owner.caller, { q: "%" });
    expect(pctList.entities).toEqual([]);

    // Malformed % in URL path param does not throw 500 (no double decodeURIComponent).
    const onEnv = kgEnv(true);
    const badPctRes = await api(
      fetcher,
      "/api/v1/entities/100%25/timeline",
      owner.cookie,
      undefined,
      onEnv,
    );
    expect(badPctRes.status).toBe(404);
  });

  it("paginates listEntities with cursor, preserves manual rows on soft-delete cleanup, and denies restricted channel rules", async () => {
    const owner = await makeUser("kgr2pg");
    const art = await makeArtifact(owner.user, "Paged Source");
    const oldArt = await makeArtifact(owner.user, "Paged Target");

    await tagArtifactEntity(E, owner.caller, art.id, {
      kind: "company",
      canonicalKey: "domain:page1.example",
      displayName: "Page 1",
      source: "explicit",
    });
    await tagArtifactEntity(E, owner.caller, art.id, {
      kind: "company",
      canonicalKey: "domain:page2.example",
      displayName: "Page 2",
      source: "explicit",
    });
    const p1 = await listEntities(E, owner.caller, { limit: 1 });
    expect(p1.entities).toHaveLength(1);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await listEntities(E, owner.caller, {
      limit: 1,
      cursor: p1.nextCursor ?? undefined,
    });
    expect(p2.entities).toHaveLength(1);
    expect(p2.entities[0]?.id).not.toBe(p1.entities[0]?.id);

    // preserveManual keeps supersedes_decision & explicit rows while dropping auto rows.
    await indexArtifactGraph(E, art.id, { bodyText: `Links /a/${oldArt.id}` });
    await linkSupersedesDecision(E, owner.caller, art.id, {
      targetArtifactId: oldArt.id,
      linkKind: "supersedes_decision",
    });
    await cleanupArtifactGraph(E, art.id, { preserveManual: true });
    const keptLineage = await E.DB.prepare(
      "select count(*) as n from artifact_links where source_artifact_id = ? and link_kind = 'supersedes_decision'",
    )
      .bind(art.id)
      .first<{ n: number }>("n");
    const droppedAuto = await E.DB.prepare(
      "select count(*) as n from artifact_links where source_artifact_id = ? and link_kind = 'artifact_ref'",
    )
      .bind(art.id)
      .first<{ n: number }>("n");
    expect(keptLineage).toBe(1);
    expect(droppedAuto).toBe(0);

    // Restricted member cannot read or write channel rules.
    const restricted = await makeUser("kgr2rest");
    await E.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(restricted.user.id)
      .run();
    const onEnv = kgEnv(true);
    const chRes = await api(
      fetcher,
      "/api/v1/graph/rules/channel/general",
      restricted.cookie,
      undefined,
      onEnv,
    );
    expect(chRes.status).toBe(404);
  });

  it("preserves body-extracted artifact_ref backlinks across folder-move metadata refreshes", async () => {
    const owner = await makeUser("kgr2move");
    const target = await makeArtifact(owner.user, "Move Target");
    const source = await makeArtifact(owner.user, "Move Source");
    const f1 = newId();
    const f2 = newId();
    await E.DB.batch([
      E.DB.prepare(
        "insert into folders (id, space_id, name, kind, depth, created_by, created_at, updated_at) values (?, ?, 'Folder One', 'normal', 1, ?, 1, 1), (?, ?, 'Folder Two', 'normal', 1, ?, 1, 1)",
      ).bind(
        f1,
        owner.user.id,
        owner.user.id,
        f2,
        owner.user.id,
        owner.user.id,
      ),
      E.DB.prepare("update artifacts set folder_id = ? where id = ?").bind(
        f1,
        source.id,
      ),
    ]);

    await indexArtifactGraph(E, source.id, {
      bodyText: `Links to /a/${target.id}`,
    });
    expect((await getArtifactBacklinks(E, owner.caller, target.id)).total).toBe(
      1,
    );
    const beforeEnts = await getArtifactEntities(E, owner.caller, source.id);
    expect(beforeEnts.entities.map((e) => e.canonicalKey)).toContain(
      `folder:${f1}`,
    );

    // Move to folder 2 and run metadata-only refresh (no bodyText / linkText).
    await E.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(f2, source.id)
      .run();
    await indexArtifactGraph(E, source.id);

    // Body-extracted backlink MUST survive; auto_folder MUST swap from f1 -> f2!
    expect((await getArtifactBacklinks(E, owner.caller, target.id)).total).toBe(
      1,
    );
    const afterEnts = await getArtifactEntities(E, owner.caller, source.id);
    const afterKeys = afterEnts.entities.map((e) => e.canonicalKey);
    expect(afterKeys).not.toContain(`folder:${f1}`);
    expect(afterKeys).toContain(`folder:${f2}`);
  });
});
