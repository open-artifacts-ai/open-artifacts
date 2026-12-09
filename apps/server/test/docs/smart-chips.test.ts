// #4142 Slice 3: Server get_artifact Markdown, JSON, and HTML export for all 4 smartChip types.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type DocJSON,
  docFragment,
  docFromJSON,
  docToYXmlFragment,
} from "@oa/doc-schema";
import { newId, R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { docToHtml } from "../../src/docs/render.js";
import { DOC_ROLE_HEADER, type DocRoom } from "../../src/docs/room.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { api, login } from "../helpers.js";
import { connect as mcpConnect, tool } from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string };
let ownerPat: string;

DOC_SWITCH.creation = true;
const savedPlan = (env as { PLAN?: string }).PLAN;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await login(`sc-o-${tag}@x.com`);
  ownerPat = (await createPat(env, owner.userId, "SmartChip Bot")).token;
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = false;
});

const CHIPS_DOC: DocJSON = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Owner: " },
        {
          type: "smartChip",
          attrs: {
            kind: "agent",
            label: "Product",
            agentKey: "role:product",
            product: "Antigravity",
            appKind: "antigravity",
          },
        },
        { type: "text", text: " · Approver: " },
        {
          type: "smartChip",
          attrs: {
            kind: "person",
            label: "Leonardo Urbina",
            personId: "usr_leo",
            handle: "leo",
          },
        },
        { type: "text", text: " · Spec: " },
        {
          type: "smartChip",
          attrs: {
            kind: "artifact",
            label: "Legal E-Signing: M3 Spec",
            artifactId: "m3SpecArtId99",
            artifactFormat: "doc",
          },
        },
        { type: "text", text: " · Target: " },
        {
          type: "smartChip",
          attrs: {
            kind: "date",
            label: "Dec 9, 2026",
            date: "2026-12-09",
          },
        },
      ],
    },
  ],
};

describe("DocRoom & MCP get_artifact smartChip export (#4142 Slice 3)", () => {
  it("exports all 4 smartChip types cleanly in get_artifact Markdown and JSON", async () => {
    const createRes = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: { title: "Q3 Launch Plan", format: "doc", content: "" },
    });
    expect(createRes.status).toBe(201);
    const { id } = (await createRes.json()) as { id: string };

    const ns = env.DOC_ROOM;
    if (!ns) throw new Error("DOC_ROOM unbound");
    const stub = ns.get(ns.idFromName(id));

    // Push a Yjs update containing all 4 smartChip types over a live editor socket.
    const wsRes = await stub.fetch("https://room/ws", {
      headers: {
        Upgrade: "websocket",
        [ACTOR_HEADER]: `u:${owner.userId}`,
        [DOC_ROLE_HEADER]: "edit",
        [AUTHZ_AT_HEADER]: String(Date.now()),
      },
    });
    const ws = wsRes.webSocket as WebSocket;
    ws.accept();

    let pongs = 0;
    const checks = new Set<() => void>();
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") {
        const dec = decoding.createDecoder(
          new Uint8Array(ev.data as ArrayBuffer),
        );
        if (decoding.readVarUint(dec) === 0) {
          const sub = decoding.peekVarUint(dec);
          if (sub === 1) pongs++;
        }
      }
      for (const fn of [...checks]) fn();
    });
    const waitPong = () =>
      new Promise<void>((resolve) => {
        const want = pongs + 1;
        const check = () => {
          if (pongs >= want) {
            checks.delete(check);
            resolve();
          }
        };
        checks.add(check);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.writeSyncStep1(enc, new Y.Doc());
        ws.send(encoding.toUint8Array(enc));
      });

    const ydoc = new Y.Doc();
    docToYXmlFragment(docFromJSON(CHIPS_DOC), docFragment(ydoc));
    const update = Y.encodeStateAsUpdate(ydoc);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));

    await waitPong();
    ws.close();
    ydoc.destroy();

    // Direct DocRoom RPC verification
    const roomMd = await stub.markdown();
    expect(roomMd).toBe(
      "Owner: @Product · Approver: @Leonardo Urbina · Spec: [Legal E-Signing: M3 Spec](/a/m3SpecArtId99) · Target: 2026-12-09\n",
    );

    const roomJsonStr = await stub.json();
    const roomJson = JSON.parse(roomJsonStr) as DocJSON;
    const chipNodes = (roomJson.content?.[0]?.content ?? []).filter(
      (n) => n.type === "smartChip",
    );
    expect(chipNodes).toHaveLength(4);
    expect(chipNodes[0]?.attrs).toMatchObject({
      kind: "agent",
      label: "Product",
      agentKey: "role:product",
    });
    expect(chipNodes[1]?.attrs).toMatchObject({
      kind: "person",
      label: "Leonardo Urbina",
      personId: "usr_leo",
      handle: "leo",
    });
    expect(chipNodes[2]?.attrs).toMatchObject({
      kind: "artifact",
      label: "Legal E-Signing: M3 Spec",
      artifactId: "m3SpecArtId99",
    });
    expect(chipNodes[3]?.attrs).toMatchObject({
      kind: "date",
      date: "2026-12-09",
    });

    // MCP get_artifact returns live room Markdown (default doc.md) AND JSON (doc.json).
    const mcp = await mcpConnect(ownerPat);
    try {
      const mdRes = await tool(mcp, "get_artifact", {
        id,
        includeContent: true,
      });
      expect(mdRes.isError).toBeFalsy();
      expect(mdRes.structuredContent?.content).toBe(
        "Owner: @Product · Approver: @Leonardo Urbina · Spec: [Legal E-Signing: M3 Spec](/a/m3SpecArtId99) · Target: 2026-12-09\n",
      );

      const jsonRes = await tool(mcp, "get_artifact", {
        id,
        path: "doc.json",
        includeContent: true,
      });
      expect(jsonRes.isError).toBeFalsy();
      const parsedFromMcp = JSON.parse(
        String(jsonRes.structuredContent?.content ?? "{}"),
      ) as DocJSON;
      const mcpChips = (parsedFromMcp.content?.[0]?.content ?? []).filter(
        (n) => n.type === "smartChip",
      );
      expect(mcpChips).toHaveLength(4);
      expect(mcpChips[2]?.attrs?.artifactId).toBe("m3SpecArtId99");
      expect(mcpChips[3]?.attrs?.date).toBe("2026-12-09");
    } finally {
      await mcp.close();
    }

    // Cleanly tear down any scheduled alarm inside the DO.
    await runInDurableObject(stub, async (_r: DocRoom, state) => {
      await state.storage.deleteAlarm();
    });
  });

  it("renders all 4 smartChip types safely in standalone HTML export", () => {
    const html = docToHtml(CHIPS_DOC, "Q3 Launch Plan");
    expect(html).toContain(
      '<span class="oa-chip oa-chip-agent">@Product</span>',
    );
    expect(html).toContain(
      '<span class="oa-chip oa-chip-person">@Leonardo Urbina</span>',
    );
    expect(html).toContain(
      '<a class="oa-chip oa-chip-art" href="/a/m3SpecArtId99">Legal E-Signing: M3 Spec</a>',
    );
    expect(html).toContain(
      '<time class="oa-chip oa-chip-date" datetime="2026-12-09">Dec 9, 2026</time>',
    );
  });
});
