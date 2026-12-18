// #4593: the Inbox `project:` filter. A project resolves from the artifact's
// linked identity (#4286 relink), else the newest version that carries a bus
// identity; `project:` matches across separator spelling; the project facet
// lists projects with counts for ordinary agent-published pages.
import { env } from "cloudflare:workers";
import {
  InboxFacetsResponseSchema,
  type InboxSearchResponse,
  InboxSearchResponseSchema,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { readProjectsForPages } from "../src/page-reads/index.js";
import { publish } from "../src/services/artifacts.js";
import { normalizeProjectText } from "../src/services/inbox-search.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";
import { addThread } from "./legacy-signoff.js";

const app = createApp();
const E = env as unknown as Env;
const E_ON = { ...E, FLAG_OVERRIDES: "inbox.search_v2=true" } as Env;
const tag = newId().slice(0, 6).toLowerCase();
const OA_NS = "github.com/open-artifacts-ai/open-artifacts";
const OTHER_NS = "github.com/acme/billing_service";

const ident = (namespace: string) =>
  JSON.stringify({ identityId: `id-${tag}`, namespace, name: "A", kind: "x" });

async function mkPage(owner: Member, title: string): Promise<string> {
  const a = await publish(
    E_ON,
    owner,
    {
      title,
      format: "html",
      content: "<p>hi</p>",
      comments: true,
      visibility: "private",
    } as never,
    null,
    undefined,
    "create",
  );
  return a.id;
}

async function ask(owner: Member, pageId: string, q: string) {
  await addThread(
    E_ON,
    { id: pageId, format: "html", currentVersion: 1 } as never,
    { kind: "user", id: owner.id, typed: true },
    { userId: owner.id, short: null, owner: true, moderator: true },
    {
      anchor: { kind: "note" },
      body: q,
      ask: {
        question: q,
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
        to: [{ key: owner.id }],
      },
    },
    { moderator: true },
  );
}

describe("Inbox project: filter (#4593)", () => {
  let cookie: string;
  let member: Member;
  let versionOnly: string;
  let linkedWins: string;
  let versionOnly2: string;
  let noIdentity: string;

  beforeAll(async () => {
    const l = await login(`proj-${tag}@x.com`, "member");
    cookie = l.cookie;
    const m = await getUser(E, l.userId);
    if (!m) throw new Error("no user");
    member = m;

    versionOnly = await mkPage(m, "Version Only A");
    versionOnly2 = await mkPage(m, "Version Only B");
    linkedWins = await mkPage(m, "Linked Wins");
    noIdentity = await mkPage(m, "Human Doc");

    for (const id of [versionOnly, versionOnly2]) {
      await E.DB.prepare(
        "update versions set agent_identity = ? where artifact_id = ?",
      )
        .bind(ident(OA_NS), id)
        .run();
    }
    // linkedWins: the version says OA, the explicit relink says another repo.
    await E.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ?",
    )
      .bind(ident(OA_NS), linkedWins)
      .run();
    await E.DB.prepare(
      "update artifacts set linked_agent_identity = ? where id = ?",
    )
      .bind(ident(OTHER_NS), linkedWins)
      .run();

    for (const id of [versionOnly, versionOnly2, linkedWins, noIdentity]) {
      await ask(m, id, `Ship ${id}?`);
    }
  });

  it("normalizes whitespace, underscores and hyphens in one helper", () => {
    expect(normalizeProjectText("Open Artifacts")).toBe("open-artifacts");
    expect(normalizeProjectText("open__artifacts")).toBe("open-artifacts");
    expect(normalizeProjectText(" open - artifacts ")).toBe("open-artifacts");
  });

  it("readProjectsForPages falls back to versions.agentIdentity; linkedAgentIdentity wins", async () => {
    const who = mintRequestCaller({ kind: "user", user: member } as never);
    const map = await readProjectsForPages(E_ON, who as never, [
      versionOnly,
      linkedWins,
      noIdentity,
    ]);
    expect(map.get(versionOnly)).toEqual({
      namespace: OA_NS,
      label: "open-artifacts",
    });
    expect(map.get(linkedWins)).toEqual({
      namespace: OTHER_NS,
      label: "billing_service",
    });
    expect(map.has(noIdentity)).toBe(false);
  });

  it("uses the newest version that carries an identity", async () => {
    const id = await mkPage(member, "Two versions");
    await E.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ? and version = 1",
    )
      .bind(ident(OTHER_NS), id)
      .run();
    await E.DB.prepare(
      "insert into versions (artifact_id, version, entry, manifest, created_by, created_at, agent_identity) select artifact_id, 2, entry, manifest, created_by, created_at + 1, ? from versions where artifact_id = ? and version = 1",
    )
      .bind(ident(OA_NS), id)
      .run();
    const who = mintRequestCaller({ kind: "user", user: member } as never);
    const map = await readProjectsForPages(E_ON, who as never, [id]);
    expect(map.get(id)?.namespace).toBe(OA_NS);
  });

  it("/inbox/facets?kind=project lists projects with counts", async () => {
    const r = await api(
      app,
      `${R.inboxFacets}?kind=project&scope=needs_you`,
      cookie,
      {},
      E_ON,
    );
    expect(r.status).toBe(200);
    const body = InboxFacetsResponseSchema.parse(await r.json());
    const oa = body.facets.find((f) => f.id === OA_NS);
    const other = body.facets.find((f) => f.id === OTHER_NS);
    expect(oa).toMatchObject({ label: "open-artifacts", count: 2 });
    expect(other).toMatchObject({ label: "billing_service", count: 1 });

    const q = await api(
      app,
      `${R.inboxFacets}?kind=project&scope=needs_you&q=${encodeURIComponent("Open Artifacts")}`,
      cookie,
      {},
      E_ON,
    );
    const filtered = InboxFacetsResponseSchema.parse(await q.json());
    expect(filtered.facets.map((f) => f.id)).toEqual([OA_NS]);
  });

  async function search(q: string): Promise<InboxSearchResponse> {
    const r = await api(
      app,
      `${R.inboxSearch}?scope=needs_you&q=${encodeURIComponent(q)}`,
      cookie,
      {},
      E_ON,
    );
    expect(r.status).toBe(200);
    return InboxSearchResponseSchema.parse(await r.json());
  }
  const pagesOf = (r: InboxSearchResponse) =>
    r.items.map((i) => i.artifact?.id ?? "").sort();

  it('project:"Open Artifacts" and project:open-artifacts match the namespace', async () => {
    const want = [versionOnly, versionOnly2].sort();
    expect(pagesOf(await search('project:"Open Artifacts"'))).toEqual(want);
    expect(pagesOf(await search("project:open-artifacts"))).toEqual(want);
    expect(
      pagesOf(await search("project:open-artifacts-ai/open-artifacts")),
    ).toEqual(want);
    expect(pagesOf(await search("ns:open_artifacts"))).toEqual(want);
  });

  it("-project:open-artifacts excludes them and keeps the rest", async () => {
    const got = pagesOf(await search("-project:open-artifacts"));
    expect(got).not.toContain(versionOnly);
    expect(got).not.toContain(versionOnly2);
    expect(got).toContain(linkedWins);
    expect(got).toContain(noIdentity);
  });
});
