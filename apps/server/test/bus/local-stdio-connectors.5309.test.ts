// #5309: Server routes and BusHub RPC tests for local stdio MCP connectors
// behind default-off Quonfig flag `ai.local_stdio_connectors` (0 sleeps).
import {
  BUS_CAPS,
  BUS_MAX_CAPS_HEADER,
  type ClientFrame,
  MAX_CAPS,
} from "@oa/bus-protocol";
import {
  AI_CONNECTORS_FLAG,
  AI_LOCAL_STDIO_CONNECTORS_FLAG,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createPat } from "../../src/auth/pat.js";
import type { Env } from "../../src/env.js";
import {
  type Daemon,
  daemon,
  e,
  hello,
  machine,
  member,
  waitFor,
} from "./helpers.js";

const ORIGIN = "http://app.localhost";
let seq = 0;
const fid = (p: string) => `${p}${++seq}`;

function envWithFlags(overrides: string): Env {
  return { ...e, FLAG_OVERRIDES: overrides };
}

async function req(
  env: Env,
  method: string,
  path: string,
  opts: {
    cookie?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(method !== "GET" ? { origin: ORIGIN, "x-oa-request": "1" } : {}),
    ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    ...opts.headers,
  };
  return createApp().request(
    `${ORIGIN}${path}`,
    {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    },
    env,
  );
}

async function connectCapableDaemon(
  userId: string,
  label = "Workstation",
  caps: string[] = [BUS_CAPS.ids, BUS_CAPS.localStdioMcp],
) {
  const mach = await machine(label, userId);
  const d = await daemon(mach.token, {
    [BUS_MAX_CAPS_HEADER]: String(MAX_CAPS),
  });
  d.send({ ...hello(fid("h")), caps } as ClientFrame);
  const ok = await waitFor(d, "hello_ok");
  return { mach, d, ok };
}

type LocalStdioReqFrame = {
  type: "local_stdio_request";
  id: string;
  op: "list_connectors" | "list_tools" | "call_tool";
  connector_id?: string;
  tool?: string;
  arguments_json?: string;
};

function respondTo(
  d: Daemon,
  re: string,
  payload: Record<string, unknown>,
): void {
  d.send({
    v: 1,
    id: fid("r"),
    type: "local_stdio_response",
    re,
    ...payload,
  } as unknown as ClientFrame);
}

describe("local stdio MCP connector routes — flag gating & authz (#5309)", () => {
  it("fails closed with 404 before auth when ai.local_stdio_connectors is off (default)", async () => {
    const m = await member();
    const flagOffEnvs = [
      envWithFlags(""),
      envWithFlags(`${AI_CONNECTORS_FLAG}=true`),
      envWithFlags(`${AI_LOCAL_STDIO_CONNECTORS_FLAG}=true`),
    ];
    for (const env of flagOffEnvs) {
      for (const [method, path, body] of [
        ["GET", R.aiLocalStdioConnectors, undefined],
        ["GET", R.aiLocalStdioConnectorTools("conn_1"), undefined],
        [
          "POST",
          R.aiLocalStdioConnectorCall("conn_1"),
          { tool: "ping", args: {} },
        ],
      ] as const) {
        // Signed-in member gets 404
        const authed = await req(env, method, path, {
          cookie: m.cookie,
          body,
        });
        expect(authed.status, `${method} ${path}`).toBe(404);
        // Anonymous caller also gets 404 before auth
        const anon = await req(env, method, path, { body });
        expect(anon.status, `anon ${method} ${path}`).toBe(404);
      }
    }
  });

  it("refuses guests, PATs, and embed requests when both flags are on", async () => {
    const onEnv = envWithFlags(
      `${AI_CONNECTORS_FLAG}=true,${AI_LOCAL_STDIO_CONNECTORS_FLAG}=true`,
    );
    const guest = await member("guest");
    const m = await member("member");
    const pat = await createPat(onEnv, m.userId, "stdio-test");

    expect(
      (
        await req(onEnv, "GET", R.aiLocalStdioConnectors, {
          cookie: guest.cookie,
        })
      ).status,
    ).toBe(403);
    expect(
      (await req(onEnv, "GET", R.aiLocalStdioConnectors, { token: pat.token }))
        .status,
    ).toBe(403);
    expect(
      (
        await req(onEnv, "GET", R.aiLocalStdioConnectors, {
          cookie: m.cookie,
          headers: { "x-oa-embed": "1" },
        })
      ).status,
    ).toBe(403);
  });
});

describe("local stdio MCP connector BusHub relay (#5309)", () => {
  const onEnv = () =>
    envWithFlags(
      `${AI_CONNECTORS_FLAG}=true,${AI_LOCAL_STDIO_CONNECTORS_FLAG}=true`,
    );

  it("negotiates local_stdio_mcp, rejects responses from non-capable sockets, and relays list/tools/read calls", async () => {
    const m = await member();
    const env = onEnv();

    // A daemon WITHOUT local_stdio_mcp has local_stdio_response rejected as bad_frame.
    const legacy = await connectCapableDaemon(m.userId, "OldMac", [
      BUS_CAPS.ids,
    ]);
    legacy.d.send({
      v: 1,
      id: fid("bad"),
      type: "local_stdio_response",
      re: "missing",
      ok: true,
      connectors: [],
    } as unknown as ClientFrame);
    const errFrame = await waitFor(legacy.d, "error");
    expect(errFrame).toMatchObject({ code: "bad_frame" });

    // A capable daemon receives list_connectors, list_tools, and call_tool over the authenticated hub.
    const cap = await connectCapableDaemon(m.userId, "DevLaptop");
    expect((cap.ok as { caps?: string[] }).caps).toContain(
      BUS_CAPS.localStdioMcp,
    );

    // 1. GET /api/v1/ai/connectors/local
    const listPromise = req(env, "GET", R.aiLocalStdioConnectors, {
      cookie: m.cookie,
    });
    const listFrame = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(listFrame.op).toBe("list_connectors");
    respondTo(cap.d, listFrame.id, {
      ok: true,
      connectors: [
        {
          id: "c_sqlite",
          slug: "sqlite",
          name: "Local SQLite",
          write_policy: "ask_to_write",
          status: "ready",
        },
        {
          id: "c_ro",
          slug: "docs-ro",
          name: "Local Docs RO",
          write_policy: "read_only",
          status: "ready",
        },
        {
          id: "c_rw",
          slug: "local-rw",
          name: "Local RW",
          write_policy: "allow_writes",
          status: "ready",
        },
      ],
    });
    const listRes = await listPromise;
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      machinesOnline: number;
      connectors: Array<{ id: string; machineId: string; writePolicy: string }>;
    };
    expect(listBody.machinesOnline).toBe(1);
    expect(listBody.connectors.map((c) => c.id)).toEqual([
      "c_sqlite",
      "c_ro",
      "c_rw",
    ]);
    expect(listBody.connectors[0]?.machineId).toBe(cap.mach.id);

    // 2. GET /api/v1/ai/connectors/local/:id/tools
    const toolsPromise = req(
      env,
      "GET",
      R.aiLocalStdioConnectorTools("c_sqlite"),
      { cookie: m.cookie },
    );
    const toolsFrame = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(toolsFrame.op).toBe("list_tools");
    expect(toolsFrame.connector_id).toBe("c_sqlite");
    respondTo(cap.d, toolsFrame.id, {
      ok: true,
      tools: [
        {
          name: "read_rows",
          description: "Read rows",
          access: "read",
          input_schema_json: JSON.stringify({ type: "object", properties: {} }),
        },
        {
          name: "drop_table",
          description: "Drop table",
          access: "write",
          input_schema_json: JSON.stringify({ type: "object", properties: {} }),
        },
      ],
    });
    const toolsRes = await toolsPromise;
    expect(toolsRes.status).toBe(200);
    expect(await toolsRes.json()).toMatchObject({
      connectorId: "c_sqlite",
      machineId: cap.mach.id,
      tools: [
        { name: "read_rows", access: "read" },
        { name: "drop_table", access: "write" },
      ],
    });

    // 3. POST /api/v1/ai/connectors/local/c_sqlite/call (write tool blocked by ask_to_write BEFORE call_tool is sent!)
    let callSent = false;
    const writeBlockedPromise = req(
      env,
      "POST",
      R.aiLocalStdioConnectorCall("c_sqlite"),
      {
        cookie: m.cookie,
        body: { tool: "drop_table", args: { table: "users" } },
      },
    );
    const list2 = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(list2.op).toBe("list_connectors");
    respondTo(cap.d, list2.id, {
      ok: true,
      connectors: [
        {
          id: "c_sqlite",
          slug: "sqlite",
          name: "Local SQLite",
          write_policy: "ask_to_write",
          status: "ready",
        },
      ],
    });
    const tools2 = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(tools2.op).toBe("list_tools");
    respondTo(cap.d, tools2.id, {
      ok: true,
      tools: [
        {
          name: "drop_table",
          access: "write",
          input_schema_json: "{}",
        },
      ],
    });
    const writeBlockedRes = await writeBlockedPromise;
    expect(writeBlockedRes.status).toBe(403);
    expect(callSent).toBe(false);

    // 4. POST /api/v1/ai/connectors/local/c_sqlite/call (read tool succeeds)
    const readCallPromise = req(
      env,
      "POST",
      R.aiLocalStdioConnectorCall("c_sqlite"),
      {
        cookie: m.cookie,
        body: { tool: "read_rows", args: { limit: 5 } },
      },
    );
    const list3 = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(list3.op).toBe("list_connectors");
    respondTo(cap.d, list3.id, {
      ok: true,
      connectors: [
        {
          id: "c_sqlite",
          slug: "sqlite",
          name: "Local SQLite",
          write_policy: "ask_to_write",
          status: "ready",
        },
      ],
    });
    const tools3 = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(tools3.op).toBe("list_tools");
    respondTo(cap.d, tools3.id, {
      ok: true,
      tools: [
        {
          name: "read_rows",
          access: "read",
          input_schema_json: "{}",
        },
      ],
    });
    const call3 = (await waitFor(
      cap.d,
      "local_stdio_request",
    )) as unknown as LocalStdioReqFrame;
    expect(call3.op).toBe("call_tool");
    callSent = true;
    expect(call3.tool).toBe("read_rows");
    expect(JSON.parse(call3.arguments_json ?? "{}")).toEqual({ limit: 5 });
    respondTo(cap.d, call3.id, {
      ok: true,
      result_json: JSON.stringify({ rows: [1, 2, 3] }),
    });

    const readCallRes = await readCallPromise;
    expect(readCallRes.status).toBe(200);
    expect(await readCallRes.json()).toEqual({
      ok: true,
      connectorId: "c_sqlite",
      machineId: cap.mach.id,
      tool: "read_rows",
      access: "read",
      output: { rows: [1, 2, 3] },
    });
  });

  it("enforces strict cross-user isolation so user B cannot list or call user A's local connectors (#5309 R2)", async () => {
    const userA = await member();
    const userB = await member();
    const env = onEnv();

    const capA = await connectCapableDaemon(userA.userId, "AliceLaptop");
    expect((capA.ok as { caps?: string[] }).caps).toContain(
      BUS_CAPS.localStdioMcp,
    );

    // User B lists local connectors -> sees 0 machines and 0 connectors (never touches user A's BusHub).
    const listB = await req(env, "GET", R.aiLocalStdioConnectors, {
      cookie: userB.cookie,
    });
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual({ connectors: [], machinesOnline: 0 });

    // User B tries to inspect tools or call a tool on user A's machineId -> 404 not_found.
    const toolsB = await req(
      env,
      "GET",
      `${R.aiLocalStdioConnectorTools("c_alice")}?machineId=${encodeURIComponent(capA.mach.id)}`,
      { cookie: userB.cookie },
    );
    expect(toolsB.status).toBe(404);

    const callB = await req(
      env,
      "POST",
      R.aiLocalStdioConnectorCall("c_alice"),
      {
        cookie: userB.cookie,
        body: { machineId: capA.mach.id, tool: "read_rows", args: {} },
      },
    );
    expect(callB.status).toBe(404);
  });

  it("enforces per-member sliding-window rate limit with HTTP 429 rate_limited (#5309 R2)", async () => {
    const m = await member();
    const env = onEnv();

    // No daemon online -> fast 200 responses that still count toward the 60/min sliding window.
    for (let i = 0; i < 60; i++) {
      const r = await req(env, "GET", R.aiLocalStdioConnectors, {
        cookie: m.cookie,
      });
      expect(r.status).toBe(200);
    }
    const limited = await req(env, "GET", R.aiLocalStdioConnectors, {
      cookie: m.cookie,
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({
      error: { code: "rate_limited" },
    });
  });
});
