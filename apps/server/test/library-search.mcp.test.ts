import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { executeHostedAiTool } from "../src/ai/tools.js";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { deferred } from "./helpers.js";
import {
  indexLibrary,
  library,
  page,
  person,
  resetLibrary,
} from "./library-fakes.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";

const E = env as unknown as Env;
beforeEach(resetLibrary);
afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const lib = library();
  const owner = await person("lib-mcp");
  const id = await page(owner, { title: "Paella", content: "saffron" });
  await indexLibrary(lib.e);
  const { token } = await createPat(E, owner.userId, "library");
  const client = await connect(token, { env: lib.e });
  return { ...lib, owner, id, client };
}

it("search_artifacts finds pages by meaning and saves nothing to Memory", async () => {
  const { client, id } = await setup();
  const notes = () =>
    E.DB.prepare("select count(*) as n from memory_meta").first<number>("n");
  const before = await notes();
  try {
    const r = await tool(client, "search_artifacts", { q: "spice paprika" });
    expect(r.isError, textOf(r)).toBeFalsy();
    expect(r.structuredContent).toMatchObject({
      items: [{ id, matchKind: "semantic" }],
    });
    expect(await notes()).toBe(before);
  } finally {
    await close(client);
  }
});

it("refuses when the token is revoked while the search is running", async () => {
  const { client, ai, owner } = await setup();
  const entered = deferred<void>();
  const release = deferred<void>();
  ai.holdNext = {
    entered: () => entered.resolve(),
    release: release.promise,
  };
  try {
    const running = tool(client, "search_artifacts", { q: "spice paprika" });
    await entered.promise;
    await E.DB.prepare("update tokens set revoked_at=1 where user_id=?")
      .bind(owner.userId)
      .run();
    release.resolve();
    const r = await running;
    expect(r.isError).toBe(true);
    expect(textOf(r)).not.toContain("Paella");
  } finally {
    await close(client);
  }
});

it("@Assistant search_artifacts finds pages by meaning with full parity", async () => {
  const { e, owner, id, client } = await setup();
  try {
    const minted = await mintHostedAiJobCaller(e, owner.userId);
    expect(minted).not.toBeNull();
    const out = await executeHostedAiTool(
      {
        env: e,
        user: owner.member,
        caller: (minted as NonNullable<typeof minted>).caller,
        agent: { name: "Assistant", version: null, via: null } as never,
        images: {
          images: [],
          totalBytes: 0,
          add() {
            return { ok: false, reason: "limit" };
          },
        } as never,
        effects: {
          createdArtifacts: [],
          updatedArtifacts: [],
          createdAsks: [],
          stagedMemoryProposals: [],
          savedMemory: [],
          forgotMemory: [],
          repliedComments: [],
          resolvedThreads: [],
        } as never,
      },
      "search_artifacts",
      { q: "spice paprika" },
    );
    expect(out.ok).toBe(true);
    expect(out.output.items).toEqual([expect.objectContaining({ id })]);
  } finally {
    await close(client);
  }
});
