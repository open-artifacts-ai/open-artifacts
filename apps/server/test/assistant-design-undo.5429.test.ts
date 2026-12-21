import { env } from "cloudflare:workers";
import { designElementField, newId, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { previewLabelUndo } from "../src/ai/design-undo.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { callRegisteredTool } from "../src/ai/mcp-handler.js";
import { createApp } from "../src/app.js";
import { privateRevisionTarget } from "../src/auth/authz.js";
import type { Env } from "../src/env.js";
import { runtimeFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import {
  authorizePage,
  mintHostedAiJobCaller,
} from "../src/page-reads/index.js";
import {
  commitDesign,
  createDesign,
  inspectDesign,
} from "../src/services/design.js";
import { api, login } from "./helpers.js";

const flags =
  "agents.hosted_ai=true,ai.tool_search=true,ai.guarded_authoring=true,ai.workspace_reads=true,asks.system=true,design.enabled=true";
async function fixture(hosted = false) {
  const e = {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    TIER: hosted ? "team" : undefined,
    PLAN: "paid",
  } as Env;
  const session = await login(`undo-${newId()}@x.com`, "member");
  const actor = await mintHostedAiJobCaller(e, session.userId);
  if (!actor) throw Error("Missing actor");
  const { user, caller } = actor;
  const agent = hostedAiAgentAttr();
  const boardId = crypto.randomUUID();
  const ids = ["Pay now", "Delivery", "Summary"].map(() => crypto.randomUUID());
  const { id } = await createDesign(
    e,
    caller,
    {
      title: "Checkout",
      requestId: crypto.randomUUID(),
      pages: [
        {
          id: crypto.randomUUID(),
          name: "Payment",
          boards: [
            {
              id: boardId,
              name: "Confirmation",
              device: "mobile",
              elements: ids.map((id, i) => ({
                id,
                kind: "button" as const,
                label: ["Pay now", "Delivery", "Summary"][i] as string,
              })),
            },
          ],
        },
      ],
    },
    agent,
  );
  const read = () => inspectDesign(e, caller, id);
  const apply = async (values: string[], start = 0) => {
    const head = await read();
    const changes = values.map((value, i) => {
      const layer = ids[start + i] as string;
      return {
        field: designElementField(layer),
        value,
        revision: head.native?.elements[layer]?.revision ?? null,
      };
    });
    return commitDesign(
      e,
      caller,
      id,
      { requestId: crypto.randomUUID(), baseVersion: head.version, changes },
      agent,
    );
  };
  const input = { id, requestId: crypto.randomUUID(), version: 2 };
  const preview = () => previewLabelUndo(e, caller, input);
  return {
    e,
    user,
    caller,
    agent,
    boardId,
    ids,
    id,
    read,
    apply,
    preview,
    input,
    session,
  };
}
describe("private Design undo preview (#5429)", () => {
  it.each([false, true])(
    "derives every label from the stored inverse and latest head without writing (hosted=%s)",
    async (hosted) => {
      const f = await fixture(hosted);
      await f.apply(["Place order", "Shipping"]);
      await f.apply(["Totals"], 2);
      const preview = await f.preview();
      // The service orders receipts by field ID, independent of layer order.
      expect(preview.fields).toHaveLength(2);
      expect({
        ...preview,
        fields: f.ids
          .slice(0, 2)
          .map((id) => preview.fields.find((layer) => layer.layerId === id)),
      }).toMatchObject({
        currentVersion: 3,
        changeVersion: 2,
        fields: [
          {
            boardId: f.boardId,
            boardName: "Confirmation",
            layerId: f.ids[0],
            kind: "button",
            before: "Pay now",
            after: "Place order",
          },
          {
            boardId: f.boardId,
            layerId: f.ids[1],
            before: "Delivery",
            after: "Shipping",
          },
        ],
      });
      expect((await f.read()).version).toBe(3);
      const flags = await runtimeFlags(f.e, f.user);
      const call = (hostedAgent: boolean) =>
        callRegisteredTool(
          createServer({
            env: f.e,
            user: f.user,
            agent: hostedAgent ? f.agent : null,
            sessionEpoch: 0,
            flags,
          }),
          "design_undo",
          f.input,
        );
      expect(await call(true)).toBeNull();
      expect((await f.read()).version).toBe(3);
      expect((await call(false))?.structuredContent).toMatchObject({
        version: 4,
      });
      const after = await f.read();
      expect(f.ids.map((id) => after.native?.elements[id]?.value)).toEqual([
        "Pay now",
        "Delivery",
        "Totals",
      ]);
      await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    },
  );
  it("refuses a stale revision even after its text changes back", async () => {
    const f = await fixture();
    await f.apply(["Place order", "Shipping"]);
    await f.apply(["Next week"], 1);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    await f.apply(["Shipping"], 1);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    expect((await f.read()).version).toBe(4);
  });
  it("rejects a mixed style and label change as a whole", async () => {
    const f = await fixture();
    const current = await f.read();
    const id = f.ids[0] as string;
    await commitDesign(
      f.e,
      f.caller,
      f.id,
      {
        baseVersion: 1,
        requestId: crypto.randomUUID(),
        changes: [
          {
            field: designElementField(id),
            revision: current.native?.elements[id]?.revision ?? null,
            value: "Changed",
          },
          {
            field: `appearance.${id}`,
            revision: null,
            value: { fontSize: 18 },
          },
        ],
      },
      f.agent,
    );
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("rejects model-supplied reversals, unreviewable values and missing receipts", async () => {
    const f = await fixture();
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    await f.apply(["Click https://example.com"]);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    const raw = { ...f.input, fields: [] };
    await expect(previewLabelUndo(f.e, f.caller, raw)).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("does not undo a change across a whole-board restore", async () => {
    const f = await fixture();
    await f.apply(["Place order"]);
    await f.apply(["Shipping"], 1);
    const flags = await runtimeFlags(f.e, f.user);
    const result = await callRegisteredTool(
      createServer({
        env: f.e,
        user: f.user,
        agent: null,
        sessionEpoch: 0,
        flags,
      }),
      "restore_version",
      { id: f.id, version: 2 },
    );
    expect(result?.structuredContent).toMatchObject({ version: 4 });
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("refuses even a current editor's own native receipt on another owner's page", async () => {
    const f = await fixture();
    const other = await login(`editor-${newId()}@x.com`, "member");
    const editor = await mintHostedAiJobCaller(f.e, other.userId);
    if (!editor) throw Error("Missing editor");
    expect(
      (
        await api(
          createApp(),
          R.shares(f.id),
          f.session.cookie,
          { method: "PUT", body: { email: editor.user.email, role: "editor" } },
          f.e,
        )
      ).status,
    ).toBe(200);
    const head = await f.read();
    const id = f.ids[0] as string;
    await commitDesign(
      f.e,
      editor.caller,
      f.id,
      {
        baseVersion: 1,
        requestId: crypto.randomUUID(),
        changes: [
          {
            field: designElementField(id),
            revision: head.native?.elements[id]?.revision ?? null,
            value: "Changed",
          },
        ],
      },
      f.agent,
    );
    await expect(
      previewLabelUndo(f.e, editor.caller, f.input),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
    expect((await f.read()).version).toBe(2);
  });
  it("fails closed on every private target condition before returning labels", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
    const proof = await authorizePage(f.e, f.caller, f.id, "publish");
    expect(privateRevisionTarget(f.user, proof, true)).toBe(true);
    for (const patch of [
      { folderId: newId() },
      { spaceId: newId() },
      { ownerId: newId() },
      { capabilities: "invalid" },
      { archived: 1 },
      { attachmentOnly: 1 },
    ])
      expect(
        privateRevisionTarget(
          f.user,
          { ...proof, artifact: { ...proof.artifact, ...patch } },
          true,
        ),
      ).toBe(false);
    for (const [field, next, initial] of [
      ["visibility", "team", "private"],
      ["archived", 1, 0],
      ["attachment_only", 1, 0],
      ...[
        ...["db", "viewer", "agent", "storage"].map((name) =>
          JSON.stringify({ [name]: true }),
        ),
        JSON.stringify({ streams: ["events"] }),
        '{"other":true}',
      ].map((v) => ["capabilities", v, "{}"] as const),
    ] as const) {
      await f.e.DB.prepare(`update artifacts set ${field}=? where id=?`)
        .bind(next, f.id)
        .run();
      await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
      await f.e.DB.prepare(`update artifacts set ${field}=? where id=?`)
        .bind(initial, f.id)
        .run();
    }
    const other = await login(`share-${newId()}@x.com`, "member");
    const viewer = await mintHostedAiJobCaller(f.e, other.userId);
    expect(
      (
        await api(
          createApp(),
          R.shares(f.id),
          f.session.cookie,
          {
            method: "PUT",
            body: { email: viewer?.user.email, role: "viewer" },
          },
          f.e,
        )
      ).status,
    ).toBe(200);
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
  it("normalizes malformed and oversized inverse receipts without echoing input", async () => {
    const f = await fixture();
    await f.apply(["Pay later"]);
    const column = await f.e.DB.prepare(
      "select inverse from design_requests where artifact_id=? and version=2",
    )
      .bind(f.id)
      .first<string>("inverse");
    const records = JSON.parse(column ?? "[]");
    for (const value of [
      "{",
      JSON.stringify({ schemaVersion: 1, changes: records, guards: [] }),
      JSON.stringify(Array(9).fill(records[0])),
      JSON.stringify([{ ...records[0], value: null }]),
    ]) {
      await f.e.DB.prepare(
        "update design_requests set inverse=? where artifact_id=? and version=2",
      )
        .bind(value, f.id)
        .run();
      await expect(f.preview()).rejects.toMatchObject({
        code: "not_found",
        message: "Authoring unavailable.",
      });
    }
  });
  it("requires live Design authorization", async () => {
    const f = await fixture(true);
    await f.apply(["Place order"]);
    const other = await login(`undo-other-${newId()}@x.com`, "member");
    const actor = await mintHostedAiJobCaller(f.e, other.userId);
    if (!actor) throw Error("Missing actor");
    await expect(
      previewLabelUndo(f.e, actor.caller, f.input),
    ).rejects.toMatchObject({ code: "not_found" });
    f.e.FLAG_OVERRIDES = flags.replace(
      "design.enabled=true",
      "design.enabled=false",
    );
    await expect(f.preview()).rejects.toMatchObject({ code: "not_found" });
  });
});
