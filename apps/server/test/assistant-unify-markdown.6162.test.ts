// #6162 Assistant integration tests (#6162#issuecomment-8245123298):
// 1. Both draft paths in src/ai/dispatch.ts (tool-free completion + successful
//    tool turn) produce one Collaborative Doc in the requested folder &
//    audience; an incomplete turn never publishes its closing message.
// 2. Start with format: "markdown", reopen from Library, revise once by unique
//    text (`edits`) and once by full content (`content`) through Assistant's
//    publish handler (`src/ai/mcp-publish.ts`) & private turn tools
//    (`src/ai/loop.ts`) — concurrent unsaved human edits in DocRoom are
//    preserved, stale edits return a readable conflict, and sealed Memory
//    stays excluded.
// 3. Read-only fallback (>1.5 MB and non-image multi-file bundle) — identical
//    original bytes on download, explicit read_only refusal when Assistant
//    attempts to revise, and a cropped preview never replaces the larger source.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { docFragment } from "@oa/doc-schema";
import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  DOC_UNIFY_MAX_MD_BYTES,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  HOSTED_AI_DEFAULT_MODEL,
  HOSTED_AI_FLAG,
  type Member,
  newId,
  R,
  type VersionInfo,
} from "@oa/shared";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { runHostedAiDraft } from "../src/ai/dispatch.js";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { runHostedAiTurn } from "../src/ai/loop.js";
import { executePublish } from "../src/ai/mcp-publish.js";
import {
  executeHostedAiTool,
  type HostedAiToolContext,
} from "../src/ai/tools.js";
import { createApp } from "../src/app.js";
import { callerOf } from "../src/auth/authz.js";
import { DOC_ROLE_HEADER, type DocRoom } from "../src/docs/room.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { mintRequestCaller } from "../src/page-reads/caller.js";
import { ACTOR_HEADER, AUTHZ_AT_HEADER } from "../src/runtime/do.js";
import { contributorFor } from "../src/services/doc-edit.js";
import { DOC_SWITCH } from "../src/services/doc-switch.js";
import { makeFolder } from "../src/services/folders.js";
import { saveMemory } from "../src/services/memory.js";
import { getUser } from "../src/services/users.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const FLAGS_ON = [
  `${HOSTED_AI_FLAG}=true`,
  `${AI_TOOL_SEARCH_FLAG}=true`,
  `${AI_GUARDED_AUTHORING_FLAG}=true`,
  "docs.enabled=true",
  `${DOCS_IMAGES_FLAG}=true`,
  `${DOCS_UNIFY_MARKDOWN_FLAG}=true`,
].join(",");

function makeEnv(hosted: boolean, flags = FLAGS_ON): Env {
  return {
    ...env,
    FLAG_OVERRIDES: flags,
    HOSTED: hosted ? "1" : undefined,
    PLAN: "paid",
    TIER: hosted ? "team" : undefined,
    FEATURES: "spaces",
  } as Env;
}

function makeCtx(user: Member, testEnv: Env): HostedAiToolContext {
  return {
    env: testEnv,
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

let actor: Member;
let cookie: string;

DOC_SWITCH.creation = true;

beforeAll(async () => {
  const alice = await login(`ai-unify-${tag}@x.com`, "owner");
  cookie = alice.cookie;
  actor = (await getUser(env, alice.userId)) as Member;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
});

describe.each([false, true])(
  "Assistant Markdown -> Doc unification (#6162, hosted=%s)",
  (hosted) => {
    it("1. both draft paths (tool-free completion + successful tool turn) produce one Doc in the requested folder & audience, and incomplete turns never publish", async () => {
      const testEnv = makeEnv(hosted);
      const folder = await makeFolder(testEnv, actor, {
        name: `Drafts-${hosted ? "h" : "s"}-${tag}`,
      });

      // 1a. Tool-free completion calls publish directly -> creates one Collaborative Doc.
      const toolFreeEnv: Env = {
        ...testEnv,
        AI: {
          run: vi.fn(async () => ({
            choices: [
              {
                message: {
                  content: "# Tool-Free Draft\n\nDirect body text.\n",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 12 },
          })),
        } as unknown as Env["AI"],
      };

      const directDraft = await runHostedAiDraft({
        env: toolFreeEnv,
        user: actor,
        caller: mintRequestCaller(callerOf(actor)),
        input: {
          prompt: "Draft a brief roadmap",
          title: `Direct Draft ${hosted ? "H" : "S"} ${tag}`,
          visibility: "team",
          folderId: folder.id,
        },
      });
      expect(directDraft.artifact.format).toBe("doc");
      expect(directDraft.artifact.visibility).toBe("team");
      expect(directDraft.artifact.folder?.id).toBe(folder.id);

      // 1b. Successful tool turn calls publish_artifact({ format: "markdown" }) -> creates one Doc in requested folder & audience.
      let callCount = 0;
      const toolTurnEnv: Env = {
        ...testEnv,
        AI: {
          run: vi.fn(async () => {
            callCount++;
            if (callCount === 1) {
              return {
                choices: [
                  {
                    message: {
                      content: "",
                      tool_calls: [
                        {
                          id: "call_pub_1",
                          type: "function",
                          function: {
                            name: "publish_artifact",
                            arguments: JSON.stringify({
                              content:
                                "# Tool Draft\n\nCreated via tool call.\n",
                            }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: { prompt_tokens: 20, completion_tokens: 25 },
              };
            }
            return {
              choices: [
                {
                  message: { content: "Published your draft." },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 30, completion_tokens: 8 },
            };
          }),
        } as unknown as Env["AI"],
      };

      const toolDraft = await runHostedAiDraft({
        env: toolTurnEnv,
        user: actor,
        caller: mintRequestCaller(callerOf(actor)),
        input: {
          prompt: "Draft a private memo using tools",
          format: "markdown",
          visibility: "private",
          folderId: folder.id,
        },
      });
      expect(toolDraft.artifact.format).toBe("doc");
      expect(toolDraft.artifact.visibility).toBe("private");
      expect(toolDraft.artifact.folder?.id).toBe(folder.id);

      // 1c. Incomplete turn (tool call ran without publishing, or length stop) NEVER publishes closing message!
      const countBefore = await env.DB.prepare(
        "select count(*) as n from artifacts where owner_id = ?",
      )
        .bind(actor.id)
        .first<{ n: number }>();

      let incompleteStep = 0;
      const incompleteEnv: Env = {
        ...testEnv,
        AI: {
          run: vi.fn(async () => {
            incompleteStep++;
            if (incompleteStep === 1) {
              return {
                choices: [
                  {
                    message: {
                      content: "",
                      tool_calls: [
                        {
                          id: "call_list_1",
                          type: "function",
                          function: {
                            name: "list_artifacts",
                            arguments: JSON.stringify({ limit: 5 }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 10 },
              };
            }
            return {
              choices: [
                {
                  message: {
                    content: "Sorry, I could not finish this draft.",
                  },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 15, completion_tokens: 10 },
            };
          }),
        } as unknown as Env["AI"],
      };

      await expect(
        runHostedAiDraft({
          env: incompleteEnv,
          user: actor,
          caller: mintRequestCaller(callerOf(actor)),
          input: {
            prompt: "Inspect library then bail",
            title: `Should Never Publish ${tag}`,
            folderId: folder.id,
          },
        }),
      ).rejects.toMatchObject({ code: "ai_unavailable" });

      const countAfter = await env.DB.prepare(
        "select count(*) as n from artifacts where owner_id = ?",
      )
        .bind(actor.id)
        .first<{ n: number }>();
      expect(countAfter?.n).toBe(countBefore?.n);
    });

    it("2. starts with format: markdown, reopens from Library, revises by edits & full content, preserves unsaved human work, surfaces stale conflicts, and keeps sealed Memory excluded", async () => {
      const testEnv = makeEnv(hosted);
      const ctx = makeCtx(actor, testEnv);

      // Start with format: "markdown" via Assistant publish_artifact -> creates Doc.
      const created = await executePublish(ctx, {
        title: `Assistant Revise ${hosted ? "H" : "S"} ${tag}`,
        format: "markdown",
        content: "# Spec\n\nIntro line.\n\nDetails line.\n",
        visibility: "private",
      });
      expect(created.ok, JSON.stringify(created.output)).toBe(true);
      const { id } = created.output as { id: string; version: number };

      // Reopen from Library via Assistant get_artifact -> format is "doc".
      const reopened = await executeHostedAiTool(ctx, "get_artifact", {
        id,
        includeContent: true,
      });
      expect(reopened.ok).toBe(true);
      expect((reopened.output as { format: string }).format).toBe("doc");

      // Private thread tool descriptions advertise unified Doc revisions, not separate Markdown edits.
      let seenPublishDesc = "";
      const inspectToolsEnv: Env = {
        ...testEnv,
        AI: {
          run: vi.fn(
            async (
              _model: string,
              req: {
                tools?: Array<{
                  function: { name: string; description: string };
                }>;
              },
            ) => {
              const pubTool = req.tools?.find(
                (t) => t.function.name === "publish_artifact",
              );
              seenPublishDesc = pubTool?.function.description ?? "";
              return {
                choices: [
                  {
                    message: { content: "Checked." },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
              };
            },
          ),
        } as unknown as Env["AI"],
      };
      await runHostedAiTurn({
        env: inspectToolsEnv,
        user: actor,
        caller: mintRequestCaller(callerOf(actor)),
        prompt: "Check tools",
        entryPoint: "comment_mention",
        artifactId: id,
        privateThread: { stillPrivate: async () => true },
      });
      expect(seenPublishDesc).toContain("edit_doc");
      expect(seenPublishDesc).not.toContain("HTML, Markdown or code");

      // Concurrent unsaved human edit in DocRoom on "Details line."
      if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
      const room = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
      const humanRes = await room.applyOps({
        ops: [
          {
            op: "replace",
            quote: "Details line.",
            with: "Details edited live by human.",
          },
        ],
        by: { kind: "person", key: actor.id, userId: actor.id },
      });
      expect(humanRes.ok).toBe(true);

      // Revise once by unique text (`edits`) -> preserves human's unsaved work!
      const byEdits = await executePublish(ctx, {
        id,
        expectedVersion: 1,
        edits: [{ old: "Intro line.", new: "Intro revised by Assistant." }],
      });
      expect(byEdits.ok, JSON.stringify(byEdits.output)).toBe(true);
      const mdAfterEdits = await room.markdown();
      expect(mdAfterEdits).toContain("Intro revised by Assistant.");
      expect(mdAfterEdits).toContain("Details edited live by human.");

      const history = async () =>
        (await (
          await api(app, R.versions(id), cookie, {}, testEnv)
        ).json()) as VersionInfo[];
      const assistant = {
        name: "Assistant",
        hosted: true,
        model: HOSTED_AI_DEFAULT_MODEL,
      };
      const [revision, checkpoint] = await history();
      expect(revision).toMatchObject({
        agent: assistant,
        docSave: { by: assistant },
      });
      // The unsaved work belonged to the person. Only the checkpoint marker names Assistant.
      expect(checkpoint).toMatchObject({
        agent: null,
        docSave: { kind: "before_agent", by: assistant },
      });
      expect(
        await (await api(app, R.artifact(id), cookie, {}, testEnv)).json(),
      ).toMatchObject({ lastAgent: assistant });

      // Stale edit with old expectedVersion returns readable version_conflict!
      const stale = await executePublish(ctx, {
        id,
        expectedVersion: 1,
        edits: [{ old: "Intro line.", new: "Stale." }],
      });
      expect(stale.ok).toBe(false);
      expect((stale.output as { error: string }).error).toBe(
        "version_conflict",
      );

      // Revise once by full content (`content`) with format: "markdown" (and format: "doc")!
      const curVer = (byEdits.output as { version: number }).version;
      const model = `workspace/${"a".repeat(64)}`;
      ctx.agent = hostedAiAgentAttr(model);
      const byContent = await executePublish(ctx, {
        id,
        expectedVersion: curVer,
        format: "markdown",
        content: "# Spec\n\nFull replacement content.\n",
      });
      expect(byContent.ok, JSON.stringify(byContent.output)).toBe(true);
      expect(await room.markdown()).toContain("Full replacement content.");

      expect((await history())[0]).toMatchObject({
        agent: { ...assistant, model, version: model },
        docSave: { by: { ...assistant, model, version: model } },
      });

      // The same display name and version on an ordinary agent carry no hosted marker.
      await room.saveVersion({
        name: "Manual snapshot",
        by: contributorFor(actor, {
          name: "Assistant",
          version: HOSTED_AI_DEFAULT_MODEL,
        }),
      });
      const [ordinary] = await history();
      expect(ordinary?.agent?.name).toBe("Assistant");
      expect(ordinary?.agent).not.toHaveProperty("hosted");
      expect(ordinary?.docSave?.by).not.toHaveProperty("hosted");

      // Sealed Memory note stays excluded and cannot be revised by Assistant!
      const mem = await saveMemory(
        testEnv,
        actor,
        {
          title: `Sealed Mem ${hosted ? "H" : "S"} ${tag}`,
          summary: "Private rule",
          body: "# Memory\n\nPrivate rule.",
          confirmNew: true,
        },
        null,
      );
      const memRev = await executePublish(ctx, {
        id: mem.id,
        expectedVersion: 1,
        edits: [{ old: "Private rule.", new: "Tampered." }],
      });
      expect(memRev.ok).toBe(false);
    });

    it("3. read-only fallback (>1.5 MB & non-image multi-file): identical bytes on download, explicit read_only refusal on Assistant revise, cropped preview never replaces source", async () => {
      const testEnv = makeEnv(hosted);
      const ctx = makeCtx(actor, testEnv);

      // Create oversized (> 1.5 MiB) Markdown artifact via upload.
      const chunk = "Line of large source document 1234567890.\n";
      const bigText =
        `# Oversized Source ${tag}\n\n` +
        chunk.repeat(Math.ceil((DOC_UNIFY_MAX_MD_BYTES + 2048) / chunk.length));
      const bigBytes = new TextEncoder().encode(bigText);

      const upRes = await api(
        app,
        R.uploads,
        cookie,
        {
          method: "POST",
          body: {
            path: "large.md",
            size: bigBytes.byteLength,
            contentType: "text/markdown",
          },
        },
        testEnv,
      );
      expect(upRes.status).toBe(201);
      const up = (await upRes.json()) as {
        uploadId: string;
        artifactId: string;
        url: string;
      };
      const putRes = await app.fetch(
        new Request(up.url, {
          method: "PUT",
          headers: {
            "Content-Type": "text/markdown",
            "Content-Length": String(bigBytes.byteLength),
          },
          body: new Uint8Array(bigBytes),
        }),
        testEnv,
      );
      expect(putRes.status).toBe(204);

      const pubRes = await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            id: up.artifactId,
            title: `Oversized AI ${hosted ? "H" : "S"} ${tag}`,
            format: "markdown",
            entry: "large.md",
            files: { "large.md": { uploadId: up.uploadId } },
          },
        },
        testEnv,
      );
      expect(pubRes.status).toBe(201);
      const bigId = up.artifactId;

      // Assistant tries to replace larger source with a cropped preview -> explicit read_only refusal!
      const attemptOversized = await executePublish(ctx, {
        id: bigId,
        expectedVersion: 1,
        format: "markdown",
        content: "# Cropped preview\n\nTiny replacement.",
      });
      expect(attemptOversized.ok).toBe(false);
      expect((attemptOversized.output as { error: string }).error).toBe(
        "read_only",
      );

      // Verify identical original bytes on download (never replaced by cropped preview!).
      const dlRes = await api(
        app,
        R.versionFile(bigId, 1, "large.md"),
        cookie,
        {},
        testEnv,
      );
      expect(dlRes.status).toBe(200);
      expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(bigBytes);

      // Companion-file multi-file bundle -> explicit read_only refusal & intact bytes!
      const mdSrc = "# Bundle\n\nCompanion data attached.\n";
      const csvSrc = "k,v\nx,1\n";
      const compRes = await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            title: `Companion AI ${hosted ? "H" : "S"} ${tag}`,
            format: "markdown",
            entry: "README.md",
            files: {
              "README.md": mdSrc,
              "data.csv": csvSrc,
            },
          },
        },
        testEnv,
      );
      expect(compRes.status).toBe(201);
      const { id: compId } = (await compRes.json()) as { id: string };

      const attemptComp = await executePublish(ctx, {
        id: compId,
        expectedVersion: 1,
        edits: [{ old: "Companion data attached.", new: "Edited." }],
      });
      expect(attemptComp.ok).toBe(false);
      expect((attemptComp.output as { error: string }).error).toBe("read_only");

      const dlComp = await api(
        app,
        R.versionFile(compId, 1, "README.md"),
        cookie,
        {},
        testEnv,
      );
      expect(dlComp.status).toBe(200);
      expect(await dlComp.text()).toBe(mdSrc);
    });

    it("flag OFF: Assistant publish_artifact error mapping matches origin/main without unification error codes", async () => {
      const flagsOff = [
        `${HOSTED_AI_FLAG}=true`,
        `${AI_TOOL_SEARCH_FLAG}=true`,
        `${AI_GUARDED_AUTHORING_FLAG}=true`,
        "docs.enabled=true",
        `${DOCS_IMAGES_FLAG}=true`,
        `${DOCS_UNIFY_MARKDOWN_FLAG}=false`,
      ].join(",");
      const testEnv = makeEnv(hosted, flagsOff);
      const created = await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            title: `FlagOff Err ${hosted ? "H" : "S"} ${tag}`,
            format: "markdown",
            content: "# Original\n\nBody text.\n",
          },
        },
        testEnv,
      );
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      const ctx = makeCtx(actor, testEnv);
      const failedEdit = await executePublish(ctx, {
        id,
        expectedVersion: 1,
        edits: [{ old: "NONEXISTENT_TEXT", new: "Replacement" }],
      });
      expect(failedEdit.ok).toBe(false);
      // Flag OFF: returns standard denied error (`unavailable`) without unification `edit_failed` code.
      expect((failedEdit.output as { error: string }).error).toBe(
        "unavailable",
      );
    });

    it("Audit R3 regression (#6187 parity): unreadable Doc returns fixed doc_unreadable refusal when flag ON, and flag-OFF stays unchanged", async () => {
      const testEnv = makeEnv(hosted, FLAGS_ON);
      const created = await api(
        app,
        R.artifacts,
        cookie,
        {
          method: "POST",
          body: {
            title: `Unreadable Doc ${hosted ? "H" : "S"} ${tag}`,
            format: "doc",
            content: "# Notes\n\nKeep existing settings clear.\n",
          },
        },
        testEnv,
      );
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      if (!env.DOC_ROOM) throw new Error("DOC_ROOM binding missing");
      const stub = env.DOC_ROOM.get(env.DOC_ROOM.idFromName(id));
      await runInDurableObject(stub, (room: DocRoom) => {
        (room as unknown as { budgetCap: number }).budgetCap = 1_000_000;
      });

      // Inject the exact #6187 unreadable Yjs state (unknown ProseMirror attr).
      const wsRes = await stub.fetch("https://room/ws", {
        headers: {
          Upgrade: "websocket",
          [DOC_ROLE_HEADER]: "edit",
          [ACTOR_HEADER]: `u:${actor.id}`,
          [AUTHZ_AT_HEADER]: String(Date.now()),
        },
      });
      const ws = wsRes.webSocket;
      if (!ws) throw new Error(`no ws (status=${wsRes.status})`);
      ws.accept();
      const ydoc = new Y.Doc();
      let pongs = 0;
      let step1 = 0;
      const checks = new Set<() => void>();
      ws.addEventListener("message", (e) => {
        if (typeof e.data !== "string") {
          const dec = decoding.createDecoder(
            new Uint8Array(e.data as ArrayBuffer),
          );
          if (decoding.readVarUint(dec) === 0) {
            const sub = decoding.peekVarUint(dec);
            if (sub === 0) step1++;
            const enc = encoding.createEncoder();
            encoding.writeVarUint(enc, 0);
            syncProtocol.readSyncMessage(dec, enc, ydoc, "remote");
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
        syncProtocol.writeSyncStep1(enc, ydoc);
        ws.send(encoding.toUint8Array(enc));
        await until(() => pongs >= want);
      };
      await until(() => step1 >= 1);
      await ping();
      const beforeSv = Y.encodeStateVector(ydoc);
      const first = docFragment(ydoc).get(0) as Y.XmlElement;
      first.setAttribute("private_attr", "private_value");
      const delta = Y.encodeStateAsUpdate(ydoc, beforeSv);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeUpdate(enc, delta);
      ws.send(encoding.toUint8Array(enc));
      await ping();
      await stub.flush();
      ws.close(1000, "done");
      ydoc.destroy();

      // Flag ON: narrow typed unreadable-Doc refusal identical to #6187 edit_doc,
      // with zero raw error text or diagnostic details leaked to the model.
      const ctxOn = makeCtx(actor, testEnv);
      const resOn = await executePublish(ctxOn, {
        id,
        expectedVersion: 1,
        edits: [{ old: "Keep existing settings clear.", new: "Updated." }],
      });
      expect(resOn).toEqual({
        ok: false,
        output: {
          error: "doc_unreadable",
          message: "Part of the Doc could not be read. No edit was applied.",
        },
      });
      expect(JSON.stringify(resOn)).not.toContain("private_attr");
      expect(JSON.stringify(resOn)).not.toContain("private_value");
      expect(ctxOn.effects.published).toEqual([]);

      // Flag OFF: stays unchanged (standard denied error, never doc_unreadable/read_only).
      const flagsOff = [
        `${HOSTED_AI_FLAG}=true`,
        `${AI_TOOL_SEARCH_FLAG}=true`,
        `${AI_GUARDED_AUTHORING_FLAG}=true`,
        "docs.enabled=true",
        `${DOCS_IMAGES_FLAG}=true`,
        `${DOCS_UNIFY_MARKDOWN_FLAG}=false`,
      ].join(",");
      const ctxOff = makeCtx(actor, makeEnv(hosted, flagsOff));
      const resOff = await executePublish(ctxOff, {
        id,
        expectedVersion: 1,
        edits: [{ old: "Keep existing settings clear.", new: "Updated." }],
      });
      expect(resOff.ok).toBe(false);
      expect((resOff.output as { error: string }).error).toBe("unavailable");
      expect(ctxOff.effects.published).toEqual([]);
    });
  },
);
