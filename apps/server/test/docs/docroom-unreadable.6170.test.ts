// #6170: DocRoom autosave + edit_doc recovery for browser-written Yjs states
// (hashed inline code marks, orderedList type, docImage) and structured
// privacy-safe diagnostics + ApiError on genuinely unreadable Yjs states.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { applyDocOps } from "@oa/doc-ops";
import {
  DOC_UNREADABLE_MESSAGE,
  docFragment,
  docToYXmlFragment,
  extractSuggestions,
  markdownToDoc,
  yXmlFragmentToDoc,
} from "@oa/doc-schema";
import { HOSTED_AI_DEFAULT_MODEL, type Member, newId, R } from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { hostedAiAgentAttr } from "../../src/ai/identity.js";
import { TurnImages } from "../../src/ai/images.js";
import { executeDocEdit } from "../../src/ai/mcp-doc.js";
import type { HostedAiToolContext } from "../../src/ai/tools.js";
import { createApp } from "../../src/app.js";
import { callerOf } from "../../src/auth/authz.js";
import { createPat } from "../../src/auth/pat.js";
import { DOC_ROLE_HEADER, type DocRoom } from "../../src/docs/room.js";
import { mintRequestCaller } from "../../src/page-reads/caller.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../../src/runtime/do.js";
import { DOC_SWITCH } from "../../src/services/doc-switch.js";
import { getUser } from "../../src/services/users.js";
import { api, login } from "../helpers.js";
import {
  close as mcpClose,
  connect as mcpConnect,
  textOf,
  tool,
} from "../mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

let owner: {
  cookie: string;
  userId: string;
  member: Member;
  email: string;
  pat: string;
};

const savedPlan = (env as { PLAN?: string }).PLAN;
const savedDocSwitch = DOC_SWITCH.creation;
DOC_SWITCH.creation = true;

beforeAll(async () => {
  (env as { PLAN?: string }).PLAN = "paid";
  const email = `unreadable-6170-${tag}@x.com`;
  const l = await login(email, "member");
  const m = await getUser(env, l.userId);
  if (!m) throw new Error("no user");
  const p = await createPat(env, l.userId, "Fix 6170 Bot");
  owner = { ...l, member: m, email, pat: p.token };
});

afterAll(() => {
  (env as { PLAN?: string }).PLAN = savedPlan;
  DOC_SWITCH.creation = savedDocSwitch;
});

async function mkDoc(
  content = "# Settings Improvements\n\nKeep existing settings clear.\n",
): Promise<{ id: string; stub: DurableObjectStub<DocRoom> }> {
  const r = await api(app, R.artifacts, owner.cookie, {
    method: "POST",
    body: {
      title: "Settings Improvements",
      format: "doc",
      content,
    },
  });
  expect(r.status).toBe(201);
  const { id } = (await r.json()) as { id: string };
  const ns = env.DOC_ROOM;
  if (!ns) throw new Error("DOC_ROOM unbound");
  const stub = ns.get(ns.idFromName(id));
  await runInDurableObject(stub, (room: DocRoom) => {
    (room as unknown as { budgetCap: number }).budgetCap = 1_000_000;
  });
  return { id, stub };
}

async function sendEditorYjsUpdate(
  stub: DurableObjectStub<DocRoom>,
  mutate: (ydoc: Y.Doc) => void,
): Promise<void> {
  const res = await stub.fetch("https://room/ws", {
    headers: {
      Upgrade: "websocket",
      [DOC_ROLE_HEADER]: "edit",
      [ACTOR_HEADER]: `u:${owner.userId}`,
      [AUTHZ_AT_HEADER]: String(Date.now()),
    },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no ws (status=${res.status})`);
  ws.accept();
  const doc = new Y.Doc();
  let pongs = 0;
  let step1 = 0;
  const checks = new Set<() => void>();
  ws.addEventListener("message", (e) => {
    if (typeof e.data !== "string") {
      const dec = decoding.createDecoder(new Uint8Array(e.data as ArrayBuffer));
      if (decoding.readVarUint(dec) === 0) {
        const sub = decoding.peekVarUint(dec);
        if (sub === 0) step1++;
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.readSyncMessage(dec, enc, doc, "remote");
        if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
        if (sub === 1) pongs++;
      }
    }
    for (const c of [...checks]) c();
  });
  const until = (pred: () => boolean) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (pred()) {
          checks.delete(check);
          resolve();
        }
      };
      checks.add(check);
      check();
    });
  const ping = async () => {
    const want = pongs + 1;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeSyncStep1(enc, doc);
    ws.send(encoding.toUint8Array(enc));
    await until(() => pongs >= want);
  };

  await until(() => step1 >= 1);
  await ping();

  const beforeSv = Y.encodeStateVector(doc);
  mutate(doc);
  const delta = Y.encodeStateAsUpdate(doc, beforeSv);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 0);
  syncProtocol.writeUpdate(enc, delta);
  ws.send(encoding.toUint8Array(enc));

  await ping();
  await stub.flush();
  ws.close(1000, "done");
  doc.destroy();
}

describe("DocRoom UNREADABLE recovery & structured diagnostics (#6170)", () => {
  it("recovers live browser Yjs state with hashed inline code, orderedList type, and docImage on autosave and edit_doc", async () => {
    const { id, stub } = await mkDoc();

    // Inject the exact pre-fix browser Yjs write: `code--LpaW+ak5` alongside
    // bare `code` on the same run (concurrent server + legacy browser edit),
    // default decimal orderedList `type="1"`, and a `docImage` with omitted
    // default suggestion attrs.
    await sendEditorYjsUpdate(stub, (ydoc) => {
      const frag = docFragment(ydoc);
      const p = new Y.XmlElement("paragraph");
      const t = new Y.XmlText();
      p.insert(0, [t]);
      t.insert(0, "Toggle ");
      t.insert(7, "docs.images", { code: {}, "code--LpaW+ak5": {} });
      const img = new Y.XmlElement("docImage");
      img.setAttribute("imageId", "TzxyVvNKHSWPqQcG");
      img.setAttribute("width", "fit");
      const ol = new Y.XmlElement("orderedList");
      ol.setAttribute("start", 1 as unknown as string);
      ol.setAttribute("type", "1");
      const li = new Y.XmlElement("listItem");
      const lip = new Y.XmlElement("paragraph");
      const lit = new Y.XmlText();
      lip.insert(0, [lit]);
      lit.insert(0, "Step one");
      li.insert(0, [lip]);
      ol.insert(0, [li]);
      frag.push([p, img, ol]);
    });

    // 1. Autosave / named save succeeds cleanly (no doc_room_save_failed).
    const saved = await stub.saveVersion({
      by: { kind: "person", key: owner.userId, userId: owner.userId },
    });
    expect("version" in saved && saved.version).toBeGreaterThanOrEqual(2);

    // 2. edit_doc({ suggest: true }) via MCP deleting the duplicate-marked run
    // ("docs.images") must actually persist `suggestionDelete` in both the
    // room's stored doc and any synced replica (#6170 R1).
    const client = await mcpConnect(owner.pat);
    try {
      const sugRes = await tool(client, "edit_doc", {
        id,
        suggest: true,
        ops: [
          {
            op: "delete",
            quote: "docs.images",
          },
        ],
      });
      expect(sugRes.isError).not.toBe(true);

      // Verify stored room JSON has the suggestionDelete mark on "docs.images".
      const roomJson = await stub.json();
      expect(roomJson).toContain('"type":"suggestionDelete"');

      // Verify a freshly replayed replica Y.Doc also contains the suggestion.
      const stateRes = await stub.state(`u:${owner.userId}`);
      expect("refused" in stateRes).toBe(false);
      if (!("refused" in stateRes)) {
        const replica = new Y.Doc();
        Y.applyUpdate(replica, stateRes.update);
        const replicaDoc = yXmlFragmentToDoc(docFragment(replica));
        const sugs = extractSuggestions(replicaDoc);
        expect(sugs).toHaveLength(1);
        expect(sugs[0]?.kind).toBe("delete");
        expect(sugs[0]?.deletedText).toBe("docs.images");
        replica.destroy();
      }

      // 3. edit_doc({ suggest: false }) via MCP also succeeds cleanly.
      const directRes = await tool(client, "edit_doc", {
        id,
        ops: [
          {
            op: "insert",
            at: "end",
            markdown: "All good.",
          },
        ],
      });
      expect(directRes.isError).not.toBe(true);
    } finally {
      await mcpClose(client);
    }
  });

  it("returns structured conflict ApiError (not internal) and logs privacy-safe diagnostics on genuinely corrupt Yjs state", async () => {
    const { id, stub } = await mkDoc(
      "# Private Plan\n\nPRIVATE_PROSE_DO_NOT_LOG_777.\n",
    );

    // Inject genuinely unsupported Yjs content: an unknown element attr named
    // `Alice.Smith` with a private value — NEITHER the attr name NOR its value
    // NOR any doc prose may appear in logs or errors.
    await sendEditorYjsUpdate(stub, (ydoc) => {
      const frag = docFragment(ydoc);
      const first = frag.get(0) as Y.XmlElement;
      first.setAttribute("Alice.Smith", "CONFIDENTIAL_VALUE_999");
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Autosave / named save fails with structured privacy-safe diagnostic log.
      await expect(
        runInDurableObject(stub, (room: DocRoom) =>
          room.saveVersion({
            by: { kind: "person", key: owner.userId, userId: owner.userId },
          }),
        ),
      ).rejects.toThrow(DOC_UNREADABLE_MESSAGE);

      const saveLogs = errSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((s) => s.includes("doc_room_save_failed"));
      expect(saveLogs.length).toBeGreaterThanOrEqual(1);
      const savePayload = JSON.parse(saveLogs[saveLogs.length - 1] as string);
      expect(savePayload.artifactId).toBe(id);
      expect(savePayload.reason).toBe("canonical_mismatch");
      expect(savePayload.attrKey).toBe("<unknown>");
      expect(savePayload.attrValueType).toBe("string");
      for (const line of saveLogs) {
        expect(line).not.toContain("Alice.Smith");
        expect(line).not.toContain("CONFIDENTIAL_VALUE_999");
        expect(line).not.toContain("PRIVATE_PROSE_DO_NOT_LOG_777");
      }

      errSpy.mockClear();

      // 2. HTTP POST /doc/ops returns 409 conflict with doc_unreadable reason (not 500 internal).
      const httpRes = await api(app, R.docOps(id), owner.pat, {
        method: "POST",
        body: {
          suggest: true,
          ops: [{ op: "insert", at: "end", markdown: "Note." }],
        },
      });
      expect(httpRes.status).toBe(409);
      const httpBody = (await httpRes.json()) as {
        error: {
          code: string;
          message: string;
          details?: { reason?: string; diagnostic?: Record<string, unknown> };
        };
      };
      expect(httpBody.error.code).toBe("conflict");
      expect(httpBody.error.message).toBe(DOC_UNREADABLE_MESSAGE);
      expect(httpBody.error.details?.reason).toBe("doc_unreadable");
      expect(JSON.stringify(httpBody)).not.toContain("Alice.Smith");
      expect(JSON.stringify(httpBody)).not.toContain("CONFIDENTIAL_VALUE_999");
      expect(JSON.stringify(httpBody)).not.toContain(
        "PRIVATE_PROSE_DO_NOT_LOG_777",
      );

      // 3. MCP edit_doc (suggest: true and suggest: false) returns structured conflict error (NOT internal: Internal error).
      const client = await mcpConnect(owner.pat);
      try {
        for (const suggest of [true, false]) {
          const mcpRes = await tool(client, "edit_doc", {
            id,
            ...(suggest ? { suggest: true } : {}),
            ops: [{ op: "insert", at: "end", markdown: "Note." }],
          });
          expect(mcpRes.isError).toBe(true);
          const msg = textOf(mcpRes);
          expect(msg).toContain("conflict:");
          expect(msg).toContain(DOC_UNREADABLE_MESSAGE);
          expect(msg).not.toContain("internal: Internal error");
          expect(msg).not.toContain("Alice.Smith");
          expect(msg).not.toContain("CONFIDENTIAL_VALUE_999");
          expect(msg).not.toContain("PRIVATE_PROSE_DO_NOT_LOG_777");
        }
      } finally {
        await mcpClose(client);
      }

      // Check all emitted server logs contain zero private prose or unknown attr names.
      const allLogs = errSpy.mock.calls.map((c) => String(c[0]));
      expect(allLogs.some((s) => s.includes("doc_room_unreadable"))).toBe(true);
      for (const line of allLogs) {
        expect(line).not.toContain("Alice.Smith");
        expect(line).not.toContain("CONFIDENTIAL_VALUE_999");
        expect(line).not.toContain("PRIVATE_PROSE_DO_NOT_LOG_777");
      }
    } finally {
      errSpy.mockRestore();
    }
  });

  it.each([false, true])(
    "reports only a fixed Assistant refusal for unreadable Docs (hosted=%s)",
    async (hosted) => {
      const { id, stub } = await mkDoc();
      await sendEditorYjsUpdate(stub, (doc) => {
        const first = docFragment(doc).get(0) as Y.XmlElement;
        first.setAttribute("private_attr", "private_value");
      });
      const ctx: HostedAiToolContext = {
        env: {
          ...env,
          HOSTED: hosted ? "1" : undefined,
          TIER: hosted ? "team" : undefined,
          FLAG_OVERRIDES:
            "agents.hosted_ai=true,ai.tool_search=true,docs.enabled=true",
        },
        user: owner.member,
        caller: mintRequestCaller(callerOf(owner.member)),
        agent: hostedAiAgentAttr(),
        images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
        effects: {
          postedComments: [],
          published: [],
          editedDocs: [],
          savedMemories: 0,
        },
      };
      const args = {
        id,
        ops: [{ op: "insert", at: "end", markdown: "Note." }],
      };
      for (const suggest of [false, true]) {
        expect(await executeDocEdit(ctx, { ...args, suggest })).toEqual({
          ok: false,
          output: {
            error: "doc_unreadable",
            message: "Part of the Doc could not be read. No edit was applied.",
          },
        });
      }
      expect(ctx.effects.editedDocs).toEqual([]);
    },
  );

  it("applyDocOps returns doc_unreadable with masked unknown attrKey on corrupt Y.Doc", () => {
    const ydoc = new Y.Doc();
    docToYXmlFragment(
      markdownToDoc("PRIVATE_LOCAL_TEXT_555\n").doc,
      docFragment(ydoc),
    );
    (docFragment(ydoc).get(0) as Y.XmlElement).setAttribute(
      "Alice.Smith",
      "SECRET_LOCAL_VAL_666",
    );
    const r = applyDocOps(ydoc, [{ op: "insert", at: "end", markdown: "x" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("doc_unreadable");
      expect(r.error.diagnostic?.reason).toBe("canonical_mismatch");
      expect(r.error.diagnostic?.attrKey).toBe("<unknown>");
      expect(JSON.stringify(r.error)).not.toContain("Alice.Smith");
      expect(JSON.stringify(r.error)).not.toContain("SECRET_LOCAL_VAL_666");
      expect(JSON.stringify(r.error)).not.toContain("PRIVATE_LOCAL_TEXT_555");
    }
    ydoc.destroy();
  });
});
