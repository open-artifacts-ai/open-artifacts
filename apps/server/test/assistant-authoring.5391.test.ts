import { env } from "cloudflare:workers";
import {
  AI_GUARDED_AUTHORING_FLAG,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { authoringTools } from "../src/ai/authoring.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import {
  executeHostedAiTool,
  type HostedAiToolContext,
  hostedAiToolDefinitions,
} from "../src/ai/tools.js";
import { app } from "../src/app.js";
import { callerOf, withCap } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { saveMemory } from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const on = `${HOSTED_AI_FLAG}=true,${AI_GUARDED_AUTHORING_FLAG}=true`;
function context(
  user: Member,
  hosted: boolean,
  flags = on,
): HostedAiToolContext {
  return {
    env: {
      ...env,
      FLAG_OVERRIDES: flags,
      HOSTED: hosted ? "1" : undefined,
      PLAN: "paid",
      TIER: hosted ? "team" : undefined,
    } as Env,
    user,
    caller: mintRequestCaller(callerOf(user)),
    agent: hostedAiAgentAttr(),
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
}
const run = (ctx: HostedAiToolContext, raw: Record<string, unknown>) =>
  executeHostedAiTool(ctx, "publish_artifact", raw);
describe.each([false, true])("guarded authoring hosted=%s", (hosted) => {
  let actor: Member, other: Member, cookie: string;
  const bytes = Buffer.from([0, 2, 255, 1, 234]);
  beforeAll(async () => {
    const tag = newId().toLowerCase();
    const alice = await login(`author-${tag}@x.com`, "owner"),
      bob = await login(`viewer-${tag}@x.com`, "member");
    actor = (await getUser(env, alice.userId)) as Member;
    other = (await getUser(env, bob.userId)) as Member;
    cookie = alice.cookie;
  });
  async function page() {
    const res = await api(app as never, R.artifacts, cookie, {
      method: "POST",
      body: {
        title: "Bundle",
        entry: "index.html",
        files: {
          "index.html": "<p>old old unique</p>",
          "app.js": "run()",
          "img/logo.png": { base64: bytes.toString("base64") },
        },
        visibility: "private",
      },
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    return {
      id,
      expectedVersion: 1,
      edits: [{ old: "unique", new: "edited" }],
    };
  }
  it("gates the schema and execution independently and leaves the shared definitions unchanged", async () => {
    const patch = await page();
    const tools = hostedAiToolDefinitions();
    const definition = async (ctx: HostedAiToolContext) =>
      authoringTools(tools, await runtimeFlags(ctx.env, ctx.user)).find(
        (t) => t.function.name === "publish_artifact",
      )?.function.parameters.properties;
    expect(await definition(context(actor, hosted))).toHaveProperty("edits");
    for (const flags of [
      "agents.hosted_ai=true",
      "ai.guarded_authoring=true",
      "agents.hosted_ai=true,ai.guarded_authoring=false",
    ]) {
      const ctx = context(actor, hosted, flags);
      expect(await definition(ctx)).not.toHaveProperty("edits");
      expect((await run(ctx, patch)).ok).toBe(false);
      expect(ctx.effects.published).toEqual([]);
    }
  });
  it("requires a current version and unambiguous edits, and preserves every other file", async () => {
    const ctx = context(actor, hosted),
      patch = await page();
    const { id } = patch;
    for (const invalid of [
      { ...patch, expectedVersion: undefined },
      { ...patch, id: undefined },
      { ...patch, format: "html" },
      { ...patch, content: "wrong" },
      { ...patch, visibility: "team" },
      { ...patch, edits: [] },
      { ...patch, edits: [{ old: "old", new: "broken" }] },
      { ...patch, edits: [...patch.edits, { old: "missing", new: "broken" }] },
      { id, expectedVersion: 1, format: "html", content: "replacement" },
    ]) {
      expect((await run(ctx, invalid)).ok).toBe(false);
    }
    expect(ctx.effects.published).toEqual([]);
    expect(await run(ctx, patch)).toMatchObject({
      ok: true,
      output: { id, version: 2 },
    });
    expect(await run(ctx, patch)).toMatchObject({
      ok: false,
      output: { error: "version_conflict", details: { currentVersion: 2 } },
    });
    expect(ctx.effects.published).toHaveLength(1);
    const file = (path: string) =>
      api(app as never, R.versionFile(id, 2, path), cookie);
    expect(await (await file("index.html")).text()).toBe(
      "<p>old old edited</p>",
    );
    expect(await (await file("app.js")).text()).toBe("run()");
    expect(
      Buffer.from(await (await file("img/logo.png")).arrayBuffer()),
    ).toEqual(bytes);
  });
  it("checks versions and keeps the original format on a single-file replacement", async () => {
    const ctx = context(actor, hosted);
    const page = await run(ctx, {
      title: "Test",
      format: "markdown",
      content: "first",
    });
    expect(page.ok).toBe(true);
    const { id } = page.output;
    const update = { id, format: "markdown", content: "second" };
    expect((await run(ctx, update)).ok).toBe(false);
    expect(
      (await run(ctx, { ...update, format: "html", expectedVersion: 1 })).ok,
    ).toBe(false);
    expect(await run(ctx, { ...update, expectedVersion: 1 })).toMatchObject({
      ok: true,
      output: { id, version: 2 },
    });
    const legacy = context(
      actor,
      hosted,
      "agents.hosted_ai=true,ai.guarded_authoring=false",
    );
    expect(await run(legacy, { ...update, content: "third" })).toMatchObject({
      ok: true,
      output: { id, version: 3 },
    });
  });
  it("does not patch a private memory through the ordinary publisher", async () => {
    const ctx = context(actor, hosted);
    const saved = await saveMemory(
      ctx.env,
      actor,
      {
        title: "Personal notes",
        summary: "Testing access",
        body: "original note",
        alwaysOn: false,
        confirmNew: true,
      },
      ctx.agent,
    );
    const result = await run(ctx, {
      id: saved.id,
      expectedVersion: 1,
      edits: [{ old: "original note", new: "changed" }],
    });
    expect(result.ok).toBe(false);
    expect(ctx.effects.published).toEqual([]);
  });
  it("allows only one winner when two revisions race", async () => {
    const ctx = context(actor, hosted);
    const patch = await page();
    const results = await Promise.all([
      run(ctx, patch),
      run(ctx, { ...patch, edits: [{ old: "unique", new: "other" }] }),
    ]);
    expect(results.filter((x) => x.ok)).toHaveLength(1);
    expect(results.find((x) => !x.ok)?.output.error).toEqual(
      "version_conflict",
    );
    expect(ctx.effects.published).toHaveLength(1);
  });
  it("refuses a stranger, a mismatched caller and a capped caller", async () => {
    const patch = await page();
    for (const ctx of [
      context(other, hosted),
      { ...context(actor, hosted), caller: mintRequestCaller(callerOf(other)) },
      context(withCap({ ...actor }, "restricted"), hosted),
    ]) {
      expect((await run(ctx, patch)).ok).toBe(false);
      expect(ctx.effects.published).toEqual([]);
    }
    if (hosted) {
      // A missing cached plan and no provisioned tier fall back to the solo lock.
      const locked = context(actor, true);
      locked.env = { ...locked.env, TIER: undefined };
      expect((await run(locked, patch)).ok).toBe(false);
      expect(locked.effects.published).toEqual([]);
    }
    expect((await run(context(actor, hosted), patch)).ok).toBe(true);
  });
});
