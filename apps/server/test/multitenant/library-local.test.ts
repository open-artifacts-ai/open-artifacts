import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { callerOf } from "../../src/auth/authz.js";
import { DIRECTORY_SYNC_CRON, scheduled } from "../../src/cron.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import { search } from "../../src/services/search.js";
import { getUser } from "../../src/services/users.js";
import { fakeAi, fakeVectorize } from "../recall-fakes.js";
import { tenant } from "./fixture.js";

/** Every RPC the search makes on the workspace database, by method name. */
function counted(ns: SharedEnv["WORKSPACE_DB"], calls: string[]) {
  return {
    getByName(name: string) {
      const stub = ns.getByName(name);
      return new Proxy(stub, {
        get(t, method) {
          const rpc = (t as unknown as Record<string, unknown>)[
            method as string
          ];
          if (typeof rpc !== "function") return rpc;
          return (...args: unknown[]) => {
            calls.push(method as string);
            return (t as never as Record<string, (...a: unknown[]) => unknown>)[
              method as string
            ](...args);
          };
        },
      });
    },
  } as unknown as SharedEnv["WORKSPACE_DB"];
}

it("ranks inside the workspace database in one call, by the reader's access", async () => {
  const calls: string[] = [];
  const index = fakeVectorize();
  const base = {
    ...env,
    AI: fakeAi(),
    RECALL_INDEX: index,
    WORKSPACE_DB: counted((env as unknown as SharedEnv).WORKSPACE_DB, calls),
  } as unknown as SharedEnv;
  const config = tenant("ilibraryloc1");
  Object.assign(config.vars, { FLAG_OVERRIDES: "search.semantic_library" });
  const e = withTenantEnv(base, config);
  await e.DB.batch([
    e.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('u',?,'Owner','owner',1),('r','reader@example.org','Reader','member',1)",
    ).bind(e.OWNER_EMAIL),
    ...["mine", "other", "trashed"].flatMap((id) => [
      e.DB.prepare(
        "insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at) values(?1,'u','Notes','markdown',1,1,1)",
      ).bind(id),
      e.DB.prepare(
        "insert into versions(artifact_id,version,entry,manifest,created_by,created_at,text_indexed) values(?1,1,'index.md','[]','u',1,1)",
      ).bind(id),
      e.DB.prepare(
        "insert into artifact_search(rowid,artifact_id,title,body) select rowid,id,title,'saffron saffron' from artifacts where id=?1",
      ).bind(id),
    ]),
    e.DB.prepare(
      "insert into shares(artifact_id,email,role,created_by,created_at) values('mine','reader@example.org','viewer','u',1),('trashed','reader@example.org','viewer','u',1)",
    ),
  ]);
  const ctx = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, ctx);
  await waitOnExecutionContext(ctx);
  await e.DB.prepare(
    "update artifacts set deleted_at=1 where id='trashed'",
  ).run();
  const reader = callerOf(await getUser(e, "r"));
  calls.length = 0;
  const found = (await search(e, reader, "spice paprika")).items;
  expect(found).toMatchObject([{ id: "mine", matchKind: "semantic" }]);
  expect(found[0]?.snippet).toContain("saffron");
  expect(calls.filter((c) => c === "ranked")).toHaveLength(1);
  expect(index.queries).toEqual([]);

  // Nothing near: one call, nothing found, the index not asked.
  expect((await search(e, reader, "harbour anchors")).items).toEqual([]);
  expect(index.queries).toEqual([]);

  // The vectors survive a snapshot into another workspace database.
  const ns = (env as unknown as SharedEnv).WORKSPACE_DB;
  const copy = ns.getByName("ilibraryloc2");
  await copy.importSnapshot(
    await ns.getByName("ilibraryloc1").exportSnapshot(),
  );
  const read = {
    sql: "select artifact_id,hex(vector) as v from library_search_state where vector is not null order by 1",
    params: [],
  };
  const [was] = await ns.getByName("ilibraryloc1").batch([read]);
  const [now] = await copy.batch([read]);
  // The trashed page keeps its copy until the indexer runs again.
  expect(was?.rows).toHaveLength(3);
  expect(now?.rows).toEqual(was?.rows);

  // A page still on the former encoder is left to keywords, never ranked
  // against this one, and no index is asked.
  await e.DB.prepare(
    "update library_search_state set vector_model='embeddinggemma-2-256d-v1', vector_dims=256 where artifact_id='mine'",
  ).run();
  expect((await search(e, reader, "spice paprika")).items).toEqual([]);
  expect((await search(e, reader, "saffron notes")).items).toMatchObject([
    { id: "mine" },
  ]);
  expect(index.queries).toEqual([]);

  // The next run re-embeds it, in the workspace database only.
  await e.DB.prepare(
    "delete from settings where key in ('library:encoder','library:checked_at')",
  ).run();
  const again = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, again);
  await waitOnExecutionContext(again);
  expect(
    await e.DB.prepare(
      "select vector_model as model, vector_dims as dims, length(vector) as bytes from library_search_state where artifact_id='mine'",
    ).first(),
  ).toEqual({ model: "@cf/baai/bge-small-en-v1.5", dims: 384, bytes: 1536 });
  expect((await search(e, reader, "spice paprika")).items).toMatchObject([
    { id: "mine", matchKind: "semantic" },
  ]);
  expect(index.upserts).toEqual([]);
  expect(index.queries).toEqual([]);
});

it("indexes, ranks in WorkspaceDbDO, and drains deletes without RECALL_INDEX", async () => {
  const calls: string[] = [];
  const base = {
    ...env,
    AI: fakeAi(),
    RECALL_INDEX: undefined,
    WORKSPACE_DB: counted((env as unknown as SharedEnv).WORKSPACE_DB, calls),
  } as unknown as SharedEnv;
  const config = tenant("ilibraryloc3");
  Object.assign(config.vars, { FLAG_OVERRIDES: "search.semantic_library" });
  const e = withTenantEnv(base, config);
  await e.DB.batch([
    e.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('u',?,'Owner','owner',1)",
    ).bind(e.OWNER_EMAIL),
    e.DB.prepare(
      "insert into artifacts(id,owner_id,title,format,current_version,created_at,updated_at) values('mine','u','Notes','markdown',1,1,1)",
    ),
    e.DB.prepare(
      "insert into versions(artifact_id,version,entry,manifest,created_by,created_at,text_indexed) values('mine',1,'index.md','[]','u',1,1)",
    ),
    e.DB.prepare(
      "insert into artifact_search(rowid,artifact_id,title,body) select rowid,id,title,'saffron saffron' from artifacts where id='mine'",
    ),
  ]);
  const ctx1 = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, ctx1);
  await waitOnExecutionContext(ctx1);

  const owner = callerOf(await getUser(e, "u"));
  calls.length = 0;
  const found = (await search(e, owner, "spice paprika")).items;
  expect(found).toMatchObject([{ id: "mine", matchKind: "semantic" }]);
  expect(calls.filter((c) => c === "ranked")).toHaveLength(1);

  // Trashing and running cron drains local delete ledger with no RECALL_INDEX.
  await e.DB.prepare("update artifacts set deleted_at=1 where id='mine'").run();
  const ctx2 = createExecutionContext();
  await scheduled({ cron: DIRECTORY_SYNC_CRON }, e, ctx2);
  await waitOnExecutionContext(ctx2);
  expect(
    await e.DB.prepare("select count(*) as n from recall_vectors").first("n"),
  ).toBe(0);
  expect(
    await e.DB.prepare(
      "select count(*) as n from user_word_vector_deletes",
    ).first("n"),
  ).toBe(0);
});
