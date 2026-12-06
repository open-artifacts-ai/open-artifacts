import { BUS_ROUTES, isMachineToken } from "@oa/bus-protocol";
import { MCP_PATH, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { machine, member, workerFetch } from "./helpers.js";

const APP = "http://app.localhost";

async function mcpPost(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<Response> {
  return workerFetch(
    new Request(`${APP}${MCP_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}

describe("Machine token /mcp auth & SSH machine provisioning (#3995)", () => {
  it("authenticates /mcp with oa_machine_... and immediately rejects after revocation", async () => {
    const user = await member("member");
    const m = await machine("mac-studio", user.userId);

    const initRes = await mcpPost(m.token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "oa-bus-artifacts-proxy", version: "0.1.0" },
    });
    expect(initRes.status).toBe(200);

    // Concurrent calls on the same machine token both succeed
    const [listRes, pubRes] = await Promise.all([
      mcpPost(m.token, "tools/list", {}),
      mcpPost(m.token, "tools/call", {
        name: "publish_artifact",
        arguments: {
          title: "Machine proxy test",
          format: "markdown",
          content: "# Hello from machine proxy",
        },
      }),
    ]);
    expect(listRes.status).toBe(200);
    expect(pubRes.status).toBe(200);

    // Revoke the machine in one click from Settings > Machines
    const revokeRes = await workerFetch(
      new Request(`${APP}${R.busMachine(m.id)}`, {
        method: "DELETE",
        headers: { cookie: user.cookie, origin: APP, "x-oa-request": "1" },
      }),
    );
    expect(revokeRes.status).toBe(204);

    // The very next /mcp call is rejected immediately with 401
    const afterRevoke = await mcpPost(m.token, "tools/list", {});
    expect(afterRevoke.status).toBe(401);
  });

  it("rejects guest machine tokens at /mcp", async () => {
    const guest = await member("guest");
    const m = await machine("guest-box", guest.userId);
    const res = await mcpPost(m.token, "tools/list", {});
    expect(res.status).toBe(401);
  });

  it("provisions an independent revocable machine key via POST /api/v1/bus/machines/provision", async () => {
    const user = await member("member");
    const parent = await machine("local-mac", user.userId);

    const provRes = await workerFetch(
      new Request(`${APP}${BUS_ROUTES.provision}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${parent.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ machine_label: "remote-linux" }),
      }),
    );
    expect(provRes.status).toBe(201);
    expect(provRes.headers.get("cache-control")).toContain("no-store");
    const body = (await provRes.json()) as {
      machine_id: string;
      label: string;
      machine_token: string;
    };
    expect(body.label).toBe("remote-linux");
    expect(body.machine_id).not.toBe(parent.id);
    expect(isMachineToken(body.machine_token)).toBe(true);
    expect(body.machine_token).not.toBe(parent.token);

    // Provisioned remote machine can call /mcp immediately
    const remoteCall = await mcpPost(body.machine_token, "tools/list", {});
    expect(remoteCall.status).toBe(200);

    // Revoking the remote machine invalidates only the remote machine, not the parent
    const revokeRemote = await workerFetch(
      new Request(`${APP}${R.busMachine(body.machine_id)}`, {
        method: "DELETE",
        headers: { cookie: user.cookie, origin: APP, "x-oa-request": "1" },
      }),
    );
    expect(revokeRemote.status).toBe(204);

    expect((await mcpPost(body.machine_token, "tools/list", {})).status).toBe(
      401,
    );
    expect((await mcpPost(parent.token, "tools/list", {})).status).toBe(200);
  });

  it("rejects unauthenticated or non-machine requests to POST /api/v1/bus/machines/provision", async () => {
    const user = await member("member");
    const noAuth = await workerFetch(
      new Request(`${APP}${BUS_ROUTES.provision}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ machine_label: "remote-1" }),
      }),
    );
    expect(noAuth.status).toBe(401);

    const cookieAuth = await workerFetch(
      new Request(`${APP}${BUS_ROUTES.provision}`, {
        method: "POST",
        headers: {
          cookie: user.cookie,
          origin: APP,
          "x-oa-request": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ machine_label: "remote-1" }),
      }),
    );
    expect(cookieAuth.status).toBe(401);
  });
});
