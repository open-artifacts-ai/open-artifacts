import { env } from "cloudflare:workers";
import {
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_IDENTITY_NAMESPACE,
  newId,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import {
  designCreationTool,
  executeDesignCreate,
} from "../src/ai/mcp-design-create.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { oaInventory } from "../src/ai/tool-catalog.js";
import { routeTool, turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { app } from "../src/app.js";
import { callerOf, withCap } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { createDesign, inspectDesign } from "../src/services/design.js";
import { makeFolder } from "../src/services/folders.js";
import { patchSettings } from "../src/services/members.js";
import { getUser } from "../src/services/users.js";
import { api, login, NO_CHARGE } from "./helpers.js";

const on =
  "agents.hosted_ai=true,ai.tool_search=true,ai.workspace_reads=true,ai.guarded_authoring=true,design.enabled=true,folders.enabled=true,folders.project_links=true,ai.connectors=false";
async function fixture(hosted: boolean) {
  const who = await login(`canvas-${newId().toLowerCase()}@x.com`, "owner");
  const user = await getUser(env, who.userId);
  if (!user) throw new Error("Missing member");
  const ctx: HostedAiToolContext = {
    env: {
      ...env,
      FLAG_OVERRIDES: on,
      HOSTED: hosted ? "1" : undefined,
      TIER: hosted ? "team" : undefined,
      PLAN: "paid",
    } as Env,
    user,
    caller: mintRequestCaller(callerOf(user)),
    agent: hostedAiAgentAttr(),
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      published: [],
      postedComments: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
  return { ctx, cookie: who.cookie };
}
const input = () => ({
  title: "Launch",
  requestId: crypto.randomUUID(),
  template: "blank" as const,
});
const row = (id: string) =>
  env.DB.prepare(
    "select space_id,folder_id,visibility,current_version from artifacts where id=?",
  )
    .bind(id)
    .first();
describe.each([false, true])(
  "private Assistant Design creation hosted=%s",
  (hosted) => {
    it("never inherits a team default or automatic project filing", async () => {
      const { ctx, cookie } = await fixture(hosted);
      await patchSettings(ctx.env, { defaultVisibility: "team" });
      const folder = await makeFolder(ctx.env, ctx.user, { name: "Linked" });
      const link = await api(
        app as never,
        R.folderProjectLinks,
        cookie,
        {
          method: "PUT",
          body: {
            namespace: HOSTED_AI_IDENTITY_NAMESPACE,
            folderId: folder.id,
          },
        },
        ctx.env,
      );
      expect(link.status).toBe(200);
      const ordinary = await createDesign(ctx.env, ctx.caller, input(), {
        name: "Local",
        version: null,
        identity: {
          name: "Local",
          namespace: HOSTED_AI_IDENTITY_NAMESPACE,
          identityId: newId(),
          kind: "claude-code",
        },
      });
      expect(await row(ordinary.id)).toMatchObject({
        visibility: "team",
        folder_id: folder.id,
      });
      const result = await createDesign(
        ctx.env,
        ctx.caller,
        input(),
        ctx.agent,
      );
      expect(await row(result.id)).toMatchObject({
        visibility: "private",
        folder_id: null,
        space_id: ctx.user.id,
      });
    });
    it("refuses a hosted SDK call with no turn binding", async () => {
      const { ctx } = await fixture(hosted);
      const flags = await runtimeFlags(ctx.env, ctx.user);
      const server = createServer({
        env: ctx.env,
        user: ctx.user,
        agent: ctx.agent,
        flags,
        sessionEpoch: 0,
      });
      expect(
        await callRegisteredTool(server, "design_create", input()),
      ).toBeNull();
    });

    it("creates once through the registered handler and rejects changed retries", async () => {
      const { ctx } = await fixture(hosted);
      const plan = {
        ...input(),
        pages: [
          {
            id: crypto.randomUUID(),
            name: "Page",
            boards: [
              {
                id: crypto.randomUUID(),
                device: "mobile",
                name: "Launch",
                elements: [
                  { kind: "text", id: crypto.randomUUID(), label: "Hello" },
                ],
              },
            ],
          },
        ],
      };
      const first = await executeDesignCreate(ctx, plan);
      expect(first).toMatchObject({
        ok: true,
        output: { version: 1, format: "design", created: true },
      });
      const id = String(first.output.id);
      expect(await row(id)).toMatchObject({
        visibility: "private",
        folder_id: null,
        space_id: ctx.user.id,
        current_version: 1,
      });
      expect(
        JSON.stringify((await inspectDesign(ctx.env, ctx.caller, id)).native),
      ).toContain("Hello");
      expect(await executeDesignCreate(ctx, plan)).toMatchObject({
        ok: true,
        output: { id, version: 1, created: false },
      });
      expect(
        (await executeDesignCreate(ctx, { ...plan, title: "Changed" })).ok,
      ).toBe(false);
      expect(ctx.effects.published).toMatchObject([{ id, version: 1 }]);
    });
    it("offers only private creation through search, requires all gates again at dispatch", async () => {
      const { ctx } = await fixture(hosted);
      const flags = await runtimeFlags(ctx.env, ctx.user);
      const cat = turnCatalog(ctx, flags, []);
      expect(cat.allowed.has("design_create")).toBe(true);
      expect(cat.inline.has("design_create")).toBe(false);
      const tool = oaInventory({ docs: true, spaces: true }).find(
        (t) => t.name === "design_create",
      );
      if (!tool) throw new Error("Missing registered Design tool");
      const schema = designCreationTool(tool, flags)[0]?.schema();
      const props = Object.keys(schema?.properties as object);
      expect(props).toEqual(
        expect.arrayContaining([
          "title",
          "template",
          "requestId",
          "pages",
          "styles",
        ]),
      );
      const bad = {
        folderId: newId(),
        folderPath: "Team",
        autoFile: true,
        spaceId: newId(),
        visibility: "team",
        html: "<p>No</p>",
        files: {},
      };
      for (const [key, value] of Object.entries(bad)) {
        expect(props).not.toContain(key);
        expect(
          (await executeDesignCreate(ctx, { ...input(), [key]: value })).ok,
        ).toBe(false);
      }
      const args = { name: "design_create", source: "oa", args: input() };
      const call = { id: "one", name: "call_tool", arguments: args };
      expect(await routeTool(ctx, cat, null, call)).toMatchObject({
        kind: "local",
        name: "design_create",
      });
      for (const flag of [
        "agents.hosted_ai",
        "ai.guarded_authoring",
        "ai.workspace_reads",
        "ai.tool_search",
        "design.enabled",
      ]) {
        ctx.env.FLAG_OVERRIDES = on.replace(`${flag}=true`, `${flag}=false`);
        const current = await runtimeFlags(ctx.env, ctx.user);
        expect(turnCatalog(ctx, current, []).allowed.has("design_create")).toBe(
          false,
        );
        expect(await routeTool(ctx, cat, null, call)).toMatchObject({
          kind: "reply",
        });
        expect((await executeDesignCreate(ctx, input())).ok).toBe(false);
      }
      ctx.env.FLAG_OVERRIDES = on;
      ctx.caller = mintRequestCaller(
        callerOf(withCap({ ...ctx.user }, "restricted")),
      );
      expect((await executeDesignCreate(ctx, input())).ok).toBe(false);
      expect(ctx.effects.published).toEqual([]);
    });
    it("allows inline HTML artboards only under the separate rollout", async () => {
      const { ctx } = await fixture(hosted);
      const html =
        '<section data-artboard data-name="Card" data-width="320" data-height="200"><p>Private copy</p></section>';
      const plan = { title: "Card", requestId: crypto.randomUUID(), html };
      expect((await executeDesignCreate(ctx, plan)).ok).toBe(false);
      ctx.env.FLAG_OVERRIDES = `${on},design.html_artboards=true`;
      const result = await executeDesignCreate(ctx, plan);
      expect(result).toMatchObject({
        ok: true,
        output: { created: true, format: "design" },
      });
      expect(JSON.stringify(result)).not.toContain("Private copy");
      expect(await row(String(result.output.id))).toMatchObject({
        visibility: "private",
        folder_id: null,
      });
    });
    if (hosted)
      it("only settles a newly committed Design when the reply times out", async () => {
        const { ctx } = await fixture(hosted);
        const plan = input();
        for (const created of [true, false]) {
          let clock = 0;
          let invoked = false;
          const ai = {
            run: async () => {
              if (invoked) return { response: "" };
              invoked = true;
              return {
                tool_calls: [
                  {
                    name: "call_tool",
                    arguments: {
                      source: "oa",
                      name: "design_create",
                      args: plan,
                    },
                  },
                ],
                usage: { prompt_tokens: 120, completion_tokens: 10 },
              };
            },
          };
          let settled = 0;
          let released = 0;
          const turn = await runHostedAiTurn({
            env: { ...ctx.env, AI: ai as unknown as Ai },
            user: ctx.user,
            caller: ctx.caller,
            prompt: "Create one Design",
            entryPoint: "comment_mention",
            wallClockBudgetMs: 120000,
            now: () => clock,
            onStatus: () => {
              if (invoked) clock = 108000;
            },
            meter: {
              reserveTurn: async () => ({
                allowed: true,
                reservationId: newId(),
              }),
              settleTurn: async () => {
                settled++;
                return NO_CHARGE;
              },
              releaseTurn: async () => {
                released++;
              },
            },
          });
          expect(turn.stoppedReason).toBe("timeout");
          expect(turn.effects.published).toHaveLength(created ? 1 : 0);
          expect([settled, released]).toEqual(created ? [1, 0] : [0, 1]);
        }
      });
    it("reaches design_create through call_tool and returns a receipt without page contents", async () => {
      const { ctx } = await fixture(hosted);
      let receipt = "";
      let steps = 0;
      const plan = input();
      const ai = {
        run: async (
          _model: unknown,
          request: { messages: { content: string }[] },
        ) => {
          if (steps++ === 0)
            return {
              tool_calls: [
                {
                  name: "call_tool",
                  arguments: {
                    source: "oa",
                    name: "design_create",
                    args: plan,
                  },
                },
              ],
              usage: { prompt_tokens: 200, completion_tokens: 10 },
            };
          receipt = request.messages.at(-1)?.content ?? "";
          return {
            response: "Created the Design.",
            usage: { prompt_tokens: 200, completion_tokens: 10 },
          };
        },
      };
      const turn = await runHostedAiTurn({
        env: { ...ctx.env, AI: ai as unknown as Ai },
        user: ctx.user,
        caller: ctx.caller,
        prompt: "Create a private Design",
        entryPoint: "doc_ask",
        meter: {
          reserveTurn: async () => ({ allowed: true, reservationId: newId() }),
          settleTurn: async () => NO_CHARGE,
          releaseTurn: async () => {},
        },
      });
      expect(turn.effects.published).toHaveLength(1);
      const message = JSON.parse(receipt);
      expect(message).toMatchObject({
        ok: true,
        output: {
          created: true,
          format: "design",
          id: turn.effects.published[0]?.id,
          version: 1,
        },
      });
      expect(receipt).not.toContain(plan.title);
    });
  },
);
