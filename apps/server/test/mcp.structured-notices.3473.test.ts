// #3473 P1 + P2:
// P1: mirror withUnlinkedNote() and cpuNudge into structuredContent.notices
//     before serializing (so structuredContent-reading clients like Claude
//     Code, Codex, and OpenCode don't drop them, and non-structuredContent
//     clients like Antigravity also see them in serialized JSON).
// P2: errorResult() and get_comment_picture stay free of structuredContent
//     (even when cpuNudge is active and across client types).
import { env } from "cloudflare:workers";
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import {
  type CommentPicture,
  type CommentPictureReserved,
  newId,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { ApiError } from "../src/http/errors.js";
import { errorResult, guard } from "../src/mcp/server.js";
import { getUsage } from "../src/services/usage.js";
import { sha256Hex } from "../src/util/crypto.js";
import {
  daemon,
  hello,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./bus/helpers.js";
import { api, fetchAndWait, login } from "./helpers.js";
import {
  callWorker,
  close,
  connect,
  MCP_URL,
  type ToolResult,
  textOf,
  tool,
} from "./mcp-helpers.js";
import { png } from "./picture-fixtures.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const uuid = () => crypto.randomUUID();
let seq = 0;

afterEach(() => vi.restoreAllMocks());

const CPU_NUDGE_RE = /free-plan compute limit \d+ times today/;
const UNLINKED_NOTE_RE = /isn't linked to its bus session/;

async function rawToolCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
  opts: {
    headers?: Record<string, string>;
    meta?: Record<string, unknown>;
  } = {},
): Promise<ToolResult> {
  const params: Record<string, unknown> = { name, arguments: args };
  if (opts.meta !== undefined) params._meta = opts.meta;
  const res = await callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...opts.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params,
      }),
    }),
  );
  expect(res.status, `POST /mcp ${name}`).toBe(200);
  const body = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let line = body;
  if (ct.includes("text/event-stream")) {
    const found = body
      .split("\n")
      .find((l) => l.startsWith("data: ") && l.includes('"result"'));
    if (!found) throw new Error(`no SSE result in: ${body.slice(0, 400)}`);
    line = found.slice("data: ".length);
  }
  const rpc = JSON.parse(line) as {
    result?: ToolResult;
    error?: { message?: string };
  };
  if (rpc.error) throw new Error(`JSON-RPC error: ${rpc.error.message}`);
  return rpc.result as ToolResult;
}

const agyWire = (conv = uuid()) => ({
  headers: {
    "user-agent": "Go-http-client/1.1",
    "mcp-protocol-version": "2025-11-25",
  },
  meta: {
    "antigravity.google/artifacts_dir": "/tmp/agy-artifacts",
    "antigravity.google/conversation_id": conv,
    "antigravity.google/root_conversation_id": conv,
  },
});

const codexWire = (thread = uuid()) => ({
  headers: {
    "mcp-protocol-version": "2025-11-25",
  },
  meta: { threadId: thread },
});

/** Seeds the per-isolate usage memo with `hits` free-plan CPU limit hits today. */
async function seedCpuHits(hits: number, acct = `acct-3473-${++seq}`) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      data: {
        viewer: {
          accounts: [
            {
              workers: [{ sum: { requests: 100 } }],
              d1: [{ sum: { rowsRead: 10, rowsWritten: 5 } }],
              dos: [{ sum: { requests: 2 } }],
              cpuHits: [{ sum: { requests: hits } }],
              cpu: [{ quantiles: { cpuTimeP99: 4000 } }],
            },
          ],
        },
      },
    }),
  );
  await getUsage({
    ...env,
    ANALYTICS_TOKEN: "tok",
    CF_ACCOUNT_ID: acct,
    WORKER_NAME: "oa-worker",
    PLAN: "free",
  });
  vi.restoreAllMocks();
}

/** Creates a member with a connected bus machine and one bound session. */
async function memberWithMachine() {
  const m = await member();
  const mach = await machine("Laptop", m.userId);
  const d = await daemon(mach.token);
  const proof = `${"p".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;
  d.send({ ...hello(`h${++seq}`), caps: [BUS_CAPS.link] } as ClientFrame);
  await waitFor(d, "hello_ok");
  d.send(up(`u${++seq}`, `ref${seq}`, `Lead${seq}`, ns("p1")));
  await waitFor(d, "agent_ok");
  d.send({
    v: 1,
    id: `b${++seq}`,
    type: "link_bind",
    agent_ref: `ref${seq - 1}`,
    hash: await sha256Hex(proof),
  } as never);
  await waitFor(d, "link_bound");
  return { m, d };
}

describe("P1: mirror withUnlinkedNote() and cpuNudge into structuredContent.notices (#3473)", () => {
  it("mirrors withUnlinkedNote() into structuredContent.notices for Codex and Antigravity writes", async () => {
    await seedCpuHits(0);
    const { m, d } = await memberWithMachine();
    const pat = (await createPat(env, m.userId, "unlinked-p1")).token;
    try {
      const codexPub = await rawToolCall(
        pat,
        "publish_artifact",
        { title: "P1 Codex", format: "markdown", content: "hello" },
        codexWire(),
      );
      expect(codexPub.isError).toBeFalsy();
      const codexSc = codexPub.structuredContent as {
        id: string;
        notices?: string[];
      };
      expect(codexSc.notices).toHaveLength(1);
      expect(codexSc.notices?.[0]).toMatch(UNLINKED_NOTE_RE);
      expect(textOf(codexPub)).toMatch(UNLINKED_NOTE_RE);

      const agyPub = await rawToolCall(
        pat,
        "publish_artifact",
        { title: "P1 Agy", format: "markdown", content: "hello" },
        agyWire(),
      );
      expect(agyPub.isError).toBeFalsy();
      const agySc = agyPub.structuredContent as {
        id: string;
        notices?: string[];
      };
      expect(agySc.notices).toHaveLength(1);
      expect(agySc.notices?.[0]).toMatch(UNLINKED_NOTE_RE);
      // Serialized JSON in content[0].text also carries notices
      const firstText = agyPub.content[0]?.text ?? "";
      const nl = firstText.indexOf("\n");
      expect(nl).toBeGreaterThan(0);
      const parsed = JSON.parse(firstText.slice(nl + 1)) as {
        notices?: string[];
      };
      expect(parsed.notices).toEqual(agySc.notices);
    } finally {
      d.close();
    }
  });

  it("mirrors cpuNudge into structuredContent.notices on reads and combines both notices on unlinked writes without clobbering", async () => {
    const { m, d } = await memberWithMachine();
    const pat = (await createPat(env, m.userId, "both-notices")).token;
    await seedCpuHits(4);
    try {
      // Read: cpuNudge only
      const readRes = await rawToolCall(
        pat,
        "list_artifacts",
        { scope: "mine" },
        codexWire(),
      );
      expect(readRes.isError).toBeFalsy();
      const readSc = readRes.structuredContent as { notices?: string[] };
      expect(readSc.notices).toHaveLength(1);
      expect(readSc.notices?.[0]).toMatch(CPU_NUDGE_RE);
      expect(readSc).not.toHaveProperty("cpu_limit_hits");

      // Unlinked write while cpuNudge is active: BOTH notices preserved in order
      const writeRes = await rawToolCall(
        pat,
        "publish_artifact",
        { title: "Both", format: "markdown", content: "body" },
        codexWire(),
      );
      expect(writeRes.isError).toBeFalsy();
      const writeSc = writeRes.structuredContent as { notices?: string[] };
      expect(writeSc.notices).toHaveLength(2);
      expect(writeSc.notices?.[0]).toMatch(CPU_NUDGE_RE);
      expect(writeSc.notices?.[1]).toMatch(UNLINKED_NOTE_RE);
    } finally {
      await seedCpuHits(0);
      d.close();
    }
  });
});

describe("P2: errorResult() and get_comment_picture stay free of structuredContent (#3473)", () => {
  it("errorResult() never emits structuredContent, even inside guard() with cpuNudge active", async () => {
    const samples = [
      errorResult(new ApiError("not_found", "Missing")),
      errorResult(new ApiError("quota_exceeded", "Full")),
      errorResult(new Error("boom")),
    ];
    for (const r of samples) {
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toBeUndefined();
      expect("structuredContent" in r).toBe(false);
    }

    await seedCpuHits(5);
    try {
      const guarded = await guard(() =>
        Promise.reject(new ApiError("forbidden", "Nope")),
      );
      expect(guarded.isError).toBe(true);
      expect(guarded.structuredContent).toBeUndefined();
      expect("structuredContent" in guarded).toBe(false);
      expect(guarded.content).toHaveLength(2);
      expect(
        guarded.content[1]?.type === "text" && guarded.content[1].text,
      ).toMatch(CPU_NUDGE_RE);
    } finally {
      await seedCpuHits(0);
    }
  });

  it("get_comment_picture stays free of structuredContent for Codex and Antigravity, with or without cpuNudge", async () => {
    const owner = await login(`p2-pic-${tag}@x.com`);
    const pat = (await createPat(env, owner.userId, "p2-pic")).token;
    const c = await connect(pat);
    let artId: string;
    let picId: string;
    try {
      const pub = (
        await tool(c, "publish_artifact", {
          title: `Pic ${tag}`,
          format: "html",
          content: "<p>hi</p>",
        })
      ).structuredContent as { id: string };
      artId = pub.id;

      const bytes = png();
      const res = await api(app, R.commentPictures(artId), owner.cookie, {
        method: "POST",
        body: { type: "image/png", bytes: bytes.length },
      });
      expect(res.status).toBe(201);
      const reserved = (await res.json()) as CommentPictureReserved;
      const u = new URL(reserved.url);
      const put = await fetchAndWait(
        app,
        new Request(`http://app.localhost${u.pathname}${u.search}`, {
          method: "PUT",
          headers: { "content-length": String(bytes.length) },
          body: bytes as BodyInit,
        }),
      );
      expect(put.status).toBe(200);
      const pic = (await put.json()) as CommentPicture;
      picId = pic.id;

      const threadRes = await api(app, R.comments(artId), owner.cookie, {
        method: "POST",
        body: {
          anchor: { kind: "note" },
          body: "see pic",
          pictures: [{ pictureId: picId }],
        },
      });
      expect(threadRes.status).toBe(201);
    } finally {
      await close(c);
    }

    await seedCpuHits(0);
    for (const wire of [codexWire(), agyWire()]) {
      const r = await rawToolCall(
        pat,
        "get_comment_picture",
        { id: artId, pictureId: picId },
        wire,
      );
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toBeUndefined();
      expect("structuredContent" in r).toBe(false);
      expect(r.content[0]?.type).toBe("image");
    }

    // Even when cpuNudge fires, get_comment_picture must stay free of structuredContent.
    await seedCpuHits(4);
    try {
      for (const wire of [codexWire(), agyWire()]) {
        const r = await rawToolCall(
          pat,
          "get_comment_picture",
          { id: artId, pictureId: picId },
          wire,
        );
        expect(r.isError).toBeFalsy();
        expect(r.structuredContent).toBeUndefined();
        expect("structuredContent" in r).toBe(false);
        expect(r.content[0]?.type).toBe("image");
        expect(r.content).toHaveLength(2);
        expect(r.content[1]?.type === "text" && r.content[1].text).toMatch(
          CPU_NUDGE_RE,
        );
      }
    } finally {
      await seedCpuHits(0);
    }
  });
});
