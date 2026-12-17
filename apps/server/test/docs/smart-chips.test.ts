// #4142 Slice 3: Server get_artifact Markdown, JSON, and HTML export for all 4 smartChip types.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  type DocJSON,
  docFragment,
  docFromJSON,
  docToYXmlFragment,
} from "@oa/doc-schema";
import { DOCS_SUGGESTING_FLAG, newId, R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import { docToHtml } from "../../src/docs/render.js";
import {
  DOC_ROLE_HEADER,
  type DocRoom,
  SUGGESTION_AUTHORS_SEEDED_KEY,
} from "../../src/docs/room.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { api, login } from "../helpers.js";
import { connect as mcpConnect, tool } from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
let owner: { cookie: string; userId: string };
let ownerPat: string;

const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;
const savedPlan = (env as { PLAN?: string }).PLAN;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  owner = await login(`sc-o-${tag}@x.com`);
  ownerPat = (await createPat(env, owner.userId, "SmartChip Bot")).token;
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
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

    const ydoc = new Y.Doc();
    let pongs = 0;
    const checks = new Set<() => void>();
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") {
        const dec = decoding.createDecoder(
          new Uint8Array(ev.data as ArrayBuffer),
        );
        if (decoding.readVarUint(dec) === 0) {
          const sub = decoding.peekVarUint(dec);
          const reply = encoding.createEncoder();
          syncProtocol.readSyncMessage(dec, reply, ydoc, "server");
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
        syncProtocol.writeSyncStep1(enc, ydoc);
        ws.send(encoding.toUint8Array(enc));
      });

    // Sync initial seeded empty paragraph first, then replace it with CHIPS_DOC.
    await waitPong();
    const beforeSv = Y.encodeStateVector(ydoc);
    ydoc.transact(() => {
      const frag = docFragment(ydoc);
      frag.delete(0, frag.length);
      docToYXmlFragment(docFromJSON(CHIPS_DOC), frag);
    });
    const update = Y.encodeStateAsUpdate(ydoc, beforeSv);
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

  it("get_artifact path: doc.json returns live room JSON even when saved version only has doc.md", async () => {
    const mcp = await mcpConnect(ownerPat);
    let stub: DurableObjectStub<DocRoom> | null = null;
    try {
      // Publish a doc via MCP: saved v1 manifest has ONLY doc.md (no doc.json).
      const pubRes = await tool(mcp, "publish_artifact", {
        title: "MD Only Published Doc",
        format: "doc",
        content: "Initial prose.\n",
      });
      expect(pubRes.isError).toBeFalsy();
      const id = String(pubRes.structuredContent?.id ?? "");
      expect(id).toBeTruthy();

      // Confirm saved v1 manifest contains doc.md only (no doc.json).
      const metaRes = await tool(mcp, "get_artifact", {
        id,
        includeContent: false,
      });
      expect(metaRes.isError).toBeFalsy();
      const versionFiles = (
        metaRes.structuredContent?.version as
          | { files?: { path: string }[] }
          | undefined
      )?.files;
      expect(versionFiles?.map((f) => f.path)).toEqual(["doc.md"]);

      // Push live unsaved chips into DocRoom without saving a new version.
      const ns = env.DOC_ROOM;
      if (!ns) throw new Error("DOC_ROOM unbound");
      stub = ns.get(ns.idFromName(id));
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
      const ydoc = new Y.Doc();
      let pongs = 0;
      const checks = new Set<() => void>();
      ws.addEventListener("message", (ev) => {
        if (typeof ev.data !== "string") {
          const dec = decoding.createDecoder(
            new Uint8Array(ev.data as ArrayBuffer),
          );
          if (decoding.readVarUint(dec) === 0) {
            const sub = decoding.peekVarUint(dec);
            const reply = encoding.createEncoder();
            syncProtocol.readSyncMessage(dec, reply, ydoc, "server");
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
          syncProtocol.writeSyncStep1(enc, ydoc);
          ws.send(encoding.toUint8Array(enc));
        });

      await waitPong();
      const beforeSv = Y.encodeStateVector(ydoc);
      ydoc.transact(() => {
        const frag = docFragment(ydoc);
        frag.delete(0, frag.length);
        docToYXmlFragment(docFromJSON(CHIPS_DOC), frag);
      });
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(ydoc, beforeSv));
      ws.send(encoding.toUint8Array(enc));
      await waitPong();
      ws.close();
      ydoc.destroy();

      // get_artifact with path: "doc.json" MUST consult the live room instead of 404.
      const jsonRes = await tool(mcp, "get_artifact", {
        id,
        path: "doc.json",
        includeContent: true,
      });
      expect(jsonRes.isError).toBeFalsy();
      const parsed = JSON.parse(
        String(jsonRes.structuredContent?.content ?? "{}"),
      ) as DocJSON;
      const chips = (parsed.content?.[0]?.content ?? []).filter(
        (n) => n.type === "smartChip",
      );
      expect(chips).toHaveLength(4);
      expect(chips[0]?.attrs?.agentKey).toBe("role:product");
      expect(chips[3]?.attrs?.date).toBe("2026-12-09");
    } finally {
      await mcp.close();
      if (stub) {
        await runInDurableObject(stub, async (_r: DocRoom, state) => {
          await state.storage.deleteAlarm();
        });
      }
    }
  });

  it("enforces durable suggestionId ownership for chip-only suggested deletions even after resolution", async () => {
    const prevFlags = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const commenterA = await login(`sc-ca-${tag}@x.com`);
    const commenterB = await login(`sc-cb-${tag}@x.com`);

    let stub: DurableObjectStub<DocRoom> | null = null;
    try {
      const createRes = await api(app, R.artifacts, owner.cookie, {
        method: "POST",
        body: { title: "Chip Ownership Doc", format: "doc", content: "" },
      });
      expect(createRes.status).toBe(201);
      const { id } = (await createRes.json()) as { id: string };

      const ns = env.DOC_ROOM;
      if (!ns) throw new Error("DOC_ROOM unbound");
      const roomStub = ns.get(ns.idFromName(id));
      stub = roomStub;

      const connectRoom = async (actor: string, role: "edit" | "suggest") => {
        const wsRes = await roomStub.fetch("https://room/ws", {
          headers: {
            Upgrade: "websocket",
            [ACTOR_HEADER]: actor,
            [DOC_ROLE_HEADER]: role,
            [AUTHZ_AT_HEADER]: String(Date.now()),
          },
        });
        const ws = wsRes.webSocket as WebSocket;
        ws.accept();
        const ydoc = new Y.Doc();
        let pongs = 0;
        const checks = new Set<() => void>();
        let closeInfo: { code: number; reason: string } | null = null;
        const closed = new Promise<{ code: number; reason: string }>((res) =>
          ws.addEventListener("close", (e) => {
            const ev = e as CloseEvent;
            closeInfo = { code: ev.code, reason: ev.reason };
            res(closeInfo);
            for (const fn of [...checks]) fn();
          }),
        );
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data !== "string") {
            const dec = decoding.createDecoder(
              new Uint8Array(ev.data as ArrayBuffer),
            );
            if (decoding.readVarUint(dec) === 0) {
              const sub = decoding.peekVarUint(dec);
              const reply = encoding.createEncoder();
              syncProtocol.readSyncMessage(dec, reply, ydoc, "server");
              if (sub === 1) pongs++;
            }
          }
          for (const fn of [...checks]) fn();
        });
        const waitPong = () =>
          new Promise<void>((resolve, reject) => {
            const want = pongs + 1;
            const check = () => {
              if (closeInfo) {
                checks.delete(check);
                reject(
                  new Error(
                    `Socket closed (${closeInfo.code}: ${closeInfo.reason})`,
                  ),
                );
                return;
              }
              if (pongs >= want) {
                checks.delete(check);
                resolve();
              }
            };
            checks.add(check);
            const enc = encoding.createEncoder();
            encoding.writeVarUint(enc, 0);
            syncProtocol.writeSyncStep1(enc, ydoc);
            ws.send(encoding.toUint8Array(enc));
          });
        await waitPong();
        const sendDiff = (mutate: () => void) => {
          const beforeSv = Y.encodeStateVector(ydoc);
          ydoc.transact(mutate);
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 0);
          syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(ydoc, beforeSv));
          ws.send(encoding.toUint8Array(enc));
        };
        return { ws, ydoc, waitPong, sendDiff, closed };
      };

      const findChipElement = (ydoc: Y.Doc): Y.XmlElement => {
        const frag = docFragment(ydoc);
        const p = frag.get(0) as Y.XmlElement;
        for (let i = 0; i < p.length; i++) {
          const child = p.get(i);
          if (child instanceof Y.XmlElement && child.nodeName === "smartChip") {
            return child;
          }
        }
        throw new Error("Expected smartChip in doc");
      };

      // 1. Owner commits a document containing a smartChip.
      const ed = await connectRoom(`u:${owner.userId}`, "edit");
      ed.sendDiff(() => {
        const frag = docFragment(ed.ydoc);
        frag.delete(0, frag.length);
        docToYXmlFragment(docFromJSON(CHIPS_DOC), frag);
      });
      await ed.waitPong();

      // 2. Commenter A creates a CHIP-ONLY suggested deletion (no text-format marks!).
      const cA = await connectRoom(`u:${commenterA.userId}`, "suggest");
      cA.sendDiff(() => {
        const chip = findChipElement(cA.ydoc);
        chip.setAttribute("suggestionType", "delete");
        chip.setAttribute("suggestionId", "sug_chip_only_1");
        chip.setAttribute("authorId", commenterA.userId);
        chip.setAttribute("authorName", "Commenter A");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "2026-12-09T10:00:00.000Z");
      });
      await cA.waitPong();
      cA.ws.close();
      cA.ydoc.destroy();

      // 3. Owner resolves (rejects) Commenter A's chip-only suggested deletion.
      await ed.waitPong();
      ed.sendDiff(() => {
        const chip = findChipElement(ed.ydoc);
        chip.setAttribute("suggestionType", null as unknown as string);
        chip.setAttribute("suggestionId", null as unknown as string);
        chip.setAttribute("authorId", null as unknown as string);
        chip.setAttribute("authorName", "");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "");
      });
      await ed.waitPong();
      ed.ws.close();
      ed.ydoc.destroy();

      // 4. Commenter B tries to reuse Commenter A's resolved chip-only suggestionId -> MUST BE REJECTED!
      const cB = await connectRoom(`u:${commenterB.userId}`, "suggest");
      cB.sendDiff(() => {
        const chip = findChipElement(cB.ydoc);
        chip.setAttribute("suggestionType", "delete");
        chip.setAttribute("suggestionId", "sug_chip_only_1");
        chip.setAttribute("authorId", commenterB.userId);
        chip.setAttribute("authorName", "Commenter B");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "2026-12-09T10:05:00.000Z");
      });
      const closed = await cB.closed;
      expect(closed.code).toBe(1007);
      expect(closed.reason).toBe("forbidden_edit");
      cB.ydoc.destroy();

      // 5. Commenter B using a fresh suggestionId on the same previously-resolved chip succeeds!
      const cBFresh = await connectRoom(`u:${commenterB.userId}`, "suggest");
      cBFresh.sendDiff(() => {
        const chip = findChipElement(cBFresh.ydoc);
        chip.setAttribute("suggestionType", "delete");
        chip.setAttribute("suggestionId", "sug_chip_only_2");
        chip.setAttribute("authorId", commenterB.userId);
        chip.setAttribute("authorName", "Commenter B");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "2026-12-09T10:06:00.000Z");
      });
      await cBFresh.waitPong();
      cBFresh.ws.close();
      cBFresh.ydoc.destroy();
    } finally {
      (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = prevFlags;
      if (stub) {
        await runInDurableObject(stub, async (_r: DocRoom, state) => {
          await state.storage.deleteAlarm();
        });
      }
    }
  });

  it("backfills pre-upgrade chip-only suggestion ownership in v1-seeded rooms so resolution does not leave IDs unclaimed", async () => {
    const prevFlags = (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES;
    (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES =
      `docs.enabled,${DOCS_SUGGESTING_FLAG}`;
    const commenterA = await login(`sc-v1-a-${tag}@x.com`);
    const commenterB = await login(`sc-v1-b-${tag}@x.com`);

    let stub: DurableObjectStub<DocRoom> | null = null;
    try {
      const createRes = await api(app, R.artifacts, owner.cookie, {
        method: "POST",
        body: { title: "V1 Seeded Chip Doc", format: "doc", content: "" },
      });
      expect(createRes.status).toBe(201);
      const { id } = (await createRes.json()) as { id: string };

      const ns = env.DOC_ROOM;
      if (!ns) throw new Error("DOC_ROOM unbound");
      const roomStub = ns.get(ns.idFromName(id));
      stub = roomStub;

      const connectRoom = async (actor: string, role: "edit" | "suggest") => {
        const wsRes = await roomStub.fetch("https://room/ws", {
          headers: {
            Upgrade: "websocket",
            [ACTOR_HEADER]: actor,
            [DOC_ROLE_HEADER]: role,
            [AUTHZ_AT_HEADER]: String(Date.now()),
          },
        });
        const ws = wsRes.webSocket as WebSocket;
        ws.accept();
        const ydoc = new Y.Doc();
        let pongs = 0;
        const checks = new Set<() => void>();
        let closeInfo: { code: number; reason: string } | null = null;
        const closed = new Promise<{ code: number; reason: string }>((res) =>
          ws.addEventListener("close", (e) => {
            const ev = e as CloseEvent;
            closeInfo = { code: ev.code, reason: ev.reason };
            res(closeInfo);
            for (const fn of [...checks]) fn();
          }),
        );
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data !== "string") {
            const dec = decoding.createDecoder(
              new Uint8Array(ev.data as ArrayBuffer),
            );
            if (decoding.readVarUint(dec) === 0) {
              const sub = decoding.peekVarUint(dec);
              const reply = encoding.createEncoder();
              syncProtocol.readSyncMessage(dec, reply, ydoc, "server");
              if (sub === 1) pongs++;
            }
          }
          for (const fn of [...checks]) fn();
        });
        const waitPong = () =>
          new Promise<void>((resolve, reject) => {
            const want = pongs + 1;
            const check = () => {
              if (closeInfo) {
                checks.delete(check);
                reject(
                  new Error(
                    `Socket closed (${closeInfo.code}: ${closeInfo.reason})`,
                  ),
                );
                return;
              }
              if (pongs >= want) {
                checks.delete(check);
                resolve();
              }
            };
            checks.add(check);
            const enc = encoding.createEncoder();
            encoding.writeVarUint(enc, 0);
            syncProtocol.writeSyncStep1(enc, ydoc);
            ws.send(encoding.toUint8Array(enc));
          });
        await waitPong();
        const sendDiff = (mutate: () => void) => {
          const beforeSv = Y.encodeStateVector(ydoc);
          ydoc.transact(mutate);
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 0);
          syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(ydoc, beforeSv));
          ws.send(encoding.toUint8Array(enc));
        };
        return { ws, ydoc, waitPong, sendDiff, closed };
      };

      const findChipElement = (ydoc: Y.Doc): Y.XmlElement => {
        const frag = docFragment(ydoc);
        const p = frag.get(0) as Y.XmlElement;
        for (let i = 0; i < p.length; i++) {
          const child = p.get(i);
          if (child instanceof Y.XmlElement && child.nodeName === "smartChip") {
            return child;
          }
        }
        throw new Error("Expected smartChip in doc");
      };

      // 1. Seed a doc containing a smartChip with a chip-only suggested deletion by Commenter A.
      const ed = await connectRoom(`u:${owner.userId}`, "edit");
      ed.sendDiff(() => {
        const frag = docFragment(ed.ydoc);
        frag.delete(0, frag.length);
        docToYXmlFragment(docFromJSON(CHIPS_DOC), frag);
      });
      await ed.waitPong();

      const cA = await connectRoom(`u:${commenterA.userId}`, "suggest");
      cA.sendDiff(() => {
        const chip = findChipElement(cA.ydoc);
        chip.setAttribute("suggestionType", "delete");
        chip.setAttribute("suggestionId", "sug_v1_chip_only");
        chip.setAttribute("authorId", commenterA.userId);
        chip.setAttribute("authorName", "Commenter A");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "2026-12-09T10:00:00.000Z");
      });
      await cA.waitPong();
      cA.ws.close();
      cA.ydoc.destroy();
      await ed.waitPong();

      // 2. Simulate a pre-upgrade v1-seeded room: compact snapshot holds the chip-only
      // suggestion, meta has only the old v1 'suggestion_authors_seeded' key (NOT v2),
      // and suggestion_authors does not yet contain 'sug_v1_chip_only'.
      await runInDurableObject(roomStub, (r: DocRoom) => {
        r.compact();
        const internal = r as unknown as {
          sql: SqlStorage;
          suggestionAuthorMap: Map<string, string> | null;
        };
        internal.sql.exec("DELETE FROM suggestion_authors");
        internal.sql.exec(
          "DELETE FROM meta WHERE k = ?",
          SUGGESTION_AUTHORS_SEEDED_KEY,
        );
        internal.sql.exec(
          "INSERT OR REPLACE INTO meta (k, v) VALUES ('suggestion_authors_seeded', ?)",
          Date.now(),
        );
        internal.suggestionAuthorMap = null;
      });

      // 3. Owner resolves (clears) the pre-upgrade chip-only suggestion.
      ed.sendDiff(() => {
        const chip = findChipElement(ed.ydoc);
        chip.setAttribute("suggestionType", null as unknown as string);
        chip.setAttribute("suggestionId", null as unknown as string);
        chip.setAttribute("authorId", null as unknown as string);
        chip.setAttribute("authorName", "");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "");
      });
      await ed.waitPong();
      ed.ws.close();
      ed.ydoc.destroy();

      // 4. Commenter B attempts to reuse 'sug_v1_chip_only' -> v2 backfill runs
      // before GC, claims ownership for Commenter A, marks v2 seeded, and blocks reuse!
      const cB = await connectRoom(`u:${commenterB.userId}`, "suggest");
      cB.sendDiff(() => {
        const chip = findChipElement(cB.ydoc);
        chip.setAttribute("suggestionType", "delete");
        chip.setAttribute("suggestionId", "sug_v1_chip_only");
        chip.setAttribute("authorId", commenterB.userId);
        chip.setAttribute("authorName", "Commenter B");
        chip.setAttribute("authorKind", "user");
        chip.setAttribute("createdAt", "2026-12-09T10:05:00.000Z");
      });
      const closed = await cB.closed;
      expect(closed.code).toBe(1007);
      expect(closed.reason).toBe("forbidden_edit");
      cB.ydoc.destroy();

      // Verify ownership was backfilled and the v2 marker is now recorded.
      await runInDurableObject(roomStub, (r: DocRoom) => {
        const internal = r as unknown as { sql: SqlStorage };
        const row = internal.sql
          .exec<{ author_id: string }>(
            "SELECT author_id FROM suggestion_authors WHERE suggestion_id = ?",
            "sug_v1_chip_only",
          )
          .toArray()[0];
        expect(row?.author_id).toBe(commenterA.userId);
        const v2 = internal.sql
          .exec("SELECT 1 FROM meta WHERE k = ?", SUGGESTION_AUTHORS_SEEDED_KEY)
          .toArray();
        expect(v2).toHaveLength(1);
      });
    } finally {
      (env as { FLAG_OVERRIDES?: string }).FLAG_OVERRIDES = prevFlags;
      if (stub) {
        await runInDurableObject(stub, async (_r: DocRoom, state) => {
          await state.storage.deleteAlarm();
        });
      }
    }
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
