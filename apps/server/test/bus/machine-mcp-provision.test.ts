import { env } from "cloudflare:test";
import {
  BUS_CAPS,
  BUS_ROUTES,
  type ClientFrame,
  isMachineToken,
  LINK_KIND_HEADER,
  LINK_PROOF_HEADER,
} from "@oa/bus-protocol";
import { AgentViaSchema, MCP_PATH, R } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { machineLinkState } from "../../src/services/bus.js";
import { sha256Hex } from "../../src/util/crypto.js";
import {
  daemon,
  hello,
  hubOf,
  machine,
  member,
  ns,
  up,
  waitFor,
  workerFetch,
} from "./helpers.js";

const APP = "http://app.localhost";

let linkSeq = 0;
const proofOf = () =>
  `${"m".repeat(11)}${crypto.randomUUID().replaceAll("-", "")}`;

async function mcpPost(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return workerFetch(
    new Request(`${APP}${MCP_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}

async function parseMcpResult(res: Response): Promise<{
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}> {
  const text = await res.text();
  const sse = (res.headers.get("content-type") ?? "").includes(
    "text/event-stream",
  );
  if (!sse) {
    return (JSON.parse(text) as { result?: Record<string, unknown> })
      .result as never;
  }
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const msg = JSON.parse(data) as {
        id?: unknown;
        result?: Record<string, unknown>;
      };
      if (msg.id === 1 && msg.result !== undefined) return msg.result as never;
    } catch {}
  }
  throw new Error(`No JSON-RPC result in response: ${text.slice(0, 200)}`);
}

function hiddenValue(html: string, name: string): string {
  const m = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  if (!m?.[1]) throw new Error(`missing hidden field ${name}`);
  return m[1];
}

async function approveDeviceCode(
  cookie: string,
  userCode: string,
): Promise<{ confirmHtml: string; approvedHtml: string }> {
  const entryRes = await workerFetch(
    new Request(`${APP}${BUS_ROUTES.approve}`, {
      method: "GET",
      headers: { cookie },
    }),
  );
  expect(entryRes.status).toBe(200);
  const entryCsrf = hiddenValue(await entryRes.text(), "csrf");

  const codeForm = new URLSearchParams({
    csrf: entryCsrf,
    step: "code",
    code: userCode,
  }).toString();
  const confirmRes = await workerFetch(
    new Request(`${APP}${BUS_ROUTES.approve}`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(codeForm.length),
      },
      body: codeForm,
    }),
  );
  expect(confirmRes.status).toBe(200);
  const confirmHtml = await confirmRes.text();
  const decideCsrf = hiddenValue(confirmHtml, "csrf");

  const decideForm = new URLSearchParams({
    csrf: decideCsrf,
    step: "decide",
    code: userCode,
    decision: "approve",
  }).toString();
  const approvedRes = await workerFetch(
    new Request(`${APP}${BUS_ROUTES.approve}`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(decideForm.length),
      },
      body: decideForm,
    }),
  );
  expect(approvedRes.status).toBe(200);
  return { confirmHtml, approvedHtml: await approvedRes.text() };
}

describe("Machine token /mcp auth & batch browser-approved SSH provisioning (#3995)", () => {
  it("authenticates /mcp with oa_machine_..., hydrates audit via=agent, and rejects after revocation", async () => {
    const user = await member("owner");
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
          visibility: "team",
          content: "# Hello from machine proxy",
        },
      }),
    ]);
    expect(listRes.status).toBe(200);
    expect(pubRes.status).toBe(200);
    const pubText = await pubRes.text();
    const idMatch = /"id"\s*:\s*"([1-9A-HJ-NP-Za-km-z]{16})"/.exec(pubText);
    const artifactId = idMatch?.[1];
    expect(artifactId).toBeDefined();
    if (!artifactId) return;

    // Deleting the artifact via machine token writes an audited event with cred.kind === "machine"
    const delRes = await mcpPost(m.token, "tools/call", {
      name: "delete_artifact",
      arguments: { id: artifactId },
    });
    expect(delRes.status).toBe(200);

    // AgentViaSchema accepts m:<machineId>
    expect(AgentViaSchema.safeParse(`m:${m.id}`).success).toBe(true);

    // Audit log via=agent includes machine-authenticated publish with hydrated credLabel
    const auditRes = await workerFetch(
      new Request(`${APP}${R.audit}?via=agent`, {
        method: "GET",
        headers: { cookie: user.cookie },
      }),
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      items: Array<{
        actor: { cred: { kind: string; id: string | null } | null };
        display?: { credLabel?: string };
      }>;
    };
    const machineEvent = auditBody.items.find(
      (e) => e.actor.cred?.kind === "machine" && e.actor.cred.id === m.id,
    );
    expect(machineEvent).toBeDefined();
    expect(machineEvent?.display?.credLabel).toBe("mac-studio");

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

  it("handles concurrent first /mcp calls on a brand-new machine without spurious 401s", async () => {
    const user = await member("member");
    const m = await machine("concurrent-first-box", user.userId);

    // Confirm brand-new machine starts with last_used_at IS NULL
    const before = await env.DB.prepare(
      "select last_used_at as lastUsedAt from bus_machines where id = ?1",
    )
      .bind(m.id)
      .first<{ lastUsedAt: number | null }>();
    expect(before?.lastUsedAt).toBeNull();

    // Fire concurrent /mcp requests against the brand-new machine so they race on FIRST_TOUCH
    const responses = await Promise.all([
      mcpPost(m.token, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "oa-bus-artifacts-proxy", version: "0.1.0" },
      }),
      mcpPost(m.token, "tools/list", {}),
      mcpPost(m.token, "tools/list", {}),
      mcpPost(m.token, "tools/list", {}),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);

    const after = await env.DB.prepare(
      "select last_used_at as lastUsedAt from bus_machines where id = ?1",
    )
      .bind(m.id)
      .first<{ lastUsedAt: number | null }>();
    // /mcp calls alone must NOT set last_used_at from NULL to non-null:
    // machineLinkState() uses last_used_at IS NOT NULL to mean a bus daemon connected.
    expect(after?.lastUsedAt).toBeNull();
    expect(await machineLinkState(env, user.userId)).toBe("pending");
  });

  it("rejects guest machine tokens at /mcp without touching last_used_at", async () => {
    const guest = await member("guest");
    const m = await machine("guest-box", guest.userId);
    const res = await mcpPost(m.token, "tools/list", {});
    expect(res.status).toBe(401);

    const row = await env.DB.prepare(
      "select last_used_at as lastUsedAt from bus_machines where id = ?1",
    )
      .bind(m.id)
      .first<{ lastUsedAt: number | null }>();
    expect(row?.lastUsedAt).toBeNull();
  });

  it("enforces must-link (#3593) for machine:<id> credentials in BusHub.linkVerdict", async () => {
    const user = await member("member");
    const m = await machine("link-box", user.userId);
    const hub = await hubOf(user.userId);
    const cred = `machine:${m.id}`;

    // Before first link: not must-link
    expect(await hub.linkVerdict({ cred, linked: false, call: true })).toEqual({
      mustLink: false,
    });

    // Linked once: now must-link
    expect(
      await hub.linkVerdict({
        cred,
        linked: true,
        ref: "sess-1",
        call: true,
      }),
    ).toEqual({ mustLink: true });

    // Proof-less write afterwards: mustLink true and recorded in link_misses
    expect(
      await hub.linkVerdict({
        cred,
        linked: false,
        why: "no_proof",
        call: true,
      }),
    ).toEqual({ mustLink: true });

    const report = await hub.linkReport();
    expect(report.creds.some((c) => c.cred === cred)).toBe(true);
    expect(
      report.misses.some(
        (miss) => miss.cred === cred && miss.outstanding === true,
      ),
    ).toBe(true);
  });

  it("provisions independent revocable machine keys via batch browser-approved device flow (and has no wormable machine-provision endpoint)", async () => {
    const user = await member("member");
    const parent = await machine("local-mac", user.userId);

    // No wormable /api/v1/bus/machines/provision route exists
    const wormRes = await workerFetch(
      new Request(`${APP}/api/v1/bus/machines/provision`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${parent.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ machine_label: "remote-linux" }),
      }),
    );
    expect(wormRes.status).toBe(404);

    // Start one browser-approved batch device flow for 2 remote hosts
    const startRes = await workerFetch(
      new Request(`${APP}${BUS_ROUTES.device}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hosts: ["remote-linux-1", "remote-linux-2"] }),
      }),
    );
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as {
      device_code: string;
      user_code: string;
    };

    // Browser approval page displays the exact hostnames
    const { confirmHtml } = await approveDeviceCode(
      user.cookie,
      started.user_code,
    );
    expect(confirmHtml).toContain("remote-linux-1, remote-linux-2");

    // Redeem returns 2 independent revocable machine keys
    const pollRes = await workerFetch(
      new Request(`${APP}${BUS_ROUTES.deviceToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: started.device_code }),
      }),
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.headers.get("cache-control")).toContain("no-store");
    const poll = (await pollRes.json()) as {
      status: string;
      machine_token: string;
      machines: Array<{
        machine_id: string;
        label: string;
        machine_token: string;
      }>;
    };
    expect(poll.status).toBe("approved");
    expect(poll.machines).toHaveLength(2);
    const [m1, m2] = poll.machines;
    expect(m1).toBeDefined();
    expect(m2).toBeDefined();
    if (!m1 || !m2) return;
    expect(m1.label).toBe("remote-linux-1");
    expect(m2.label).toBe("remote-linux-2");
    expect(m1.machine_id).not.toBe(m2.machine_id);
    expect(isMachineToken(m1.machine_token)).toBe(true);
    expect(isMachineToken(m2.machine_token)).toBe(true);
    expect(m1.machine_token).not.toBe(m2.machine_token);

    // Both remote machines can call /mcp immediately
    expect((await mcpPost(m1.machine_token, "tools/list", {})).status).toBe(
      200,
    );
    expect((await mcpPost(m2.machine_token, "tools/list", {})).status).toBe(
      200,
    );

    // Revoking remote-linux-1 invalidates only remote-linux-1, not remote-linux-2 or parent
    const revoke1 = await workerFetch(
      new Request(`${APP}${R.busMachine(m1.machine_id)}`, {
        method: "DELETE",
        headers: { cookie: user.cookie, origin: APP, "x-oa-request": "1" },
      }),
    );
    expect(revoke1.status).toBe(204);

    expect((await mcpPost(m1.machine_token, "tools/list", {})).status).toBe(
      401,
    );
    expect((await mcpPost(m2.machine_token, "tools/list", {})).status).toBe(
      200,
    );
    expect((await mcpPost(parent.token, "tools/list", {})).status).toBe(200);
  });

  it("links /mcp requests on oa_machine_... via X-OA-Agent-Proof-Token to distinct bus sessions, enforces must-link on forged/missing proofs, and rejects on revocation", async () => {
    const user = await member("member");
    const m = await machine("shared-workstation", user.userId);
    const d = await daemon(m.token);
    try {
      d.send({
        ...hello(`h-link-${++linkSeq}`),
        caps: [BUS_CAPS.link],
      } as ClientFrame);
      await waitFor(d, "hello_ok");

      const refAlpha = `sess-alpha-${++linkSeq}`;
      const refBeta = `sess-beta-${++linkSeq}`;
      const proofAlpha = proofOf();
      const proofBeta = proofOf();
      const forgedProof = proofOf();

      d.send({
        ...up(`u-${++linkSeq}`, refAlpha, "AgentAlpha", ns("proxy-link")),
        kind: "claude-code",
      } as ClientFrame);
      await waitFor(d, "agent_ok");
      d.send(up(`u-${++linkSeq}`, refBeta, "AgentBeta", ns("proxy-link")));
      await waitFor(d, "agent_ok");

      d.send({
        v: 1,
        id: `b-${++linkSeq}`,
        type: "link_bind",
        agent_ref: refAlpha,
        hash: await sha256Hex(proofAlpha),
      } as never);
      await waitFor(d, "link_bound");

      d.send({
        v: 1,
        id: `b-${++linkSeq}`,
        type: "link_bind",
        agent_ref: refBeta,
        hash: await sha256Hex(proofBeta),
      } as never);
      await waitFor(d, "link_bound");

      // 1. Even on a separate never-linked machine, a forged proof fails closed
      //    on writes (never publishes or impersonates AgentAlpha/AgentBeta).
      const unlinkedMachine = await machine("unlinked-box", user.userId);
      const forgedOnNew = await mcpPost(
        unlinkedMachine.token,
        "tools/call",
        {
          name: "publish_artifact",
          arguments: {
            title: "Forged on never-linked",
            format: "markdown",
            content: "hello",
          },
        },
        { [LINK_PROOF_HEADER]: forgedProof },
      );
      expect(forgedOnNew.status).toBe(200);
      const forgedOnNewRes = await parseMcpResult(forgedOnNew);
      expect(forgedOnNewRes.isError).toBe(true);
      expect(forgedOnNewRes.content?.[0]?.text).toMatch(/^not_linked: /);
      expect(forgedOnNewRes.content?.[0]?.text).toContain("oa-bus doctor");
      expect(forgedOnNewRes.content?.[0]?.text).not.toContain(
        "/mcp then Reconnect",
      );

      // 2. Two distinct bus sessions sharing the SAME oa_machine_... with their
      //    own proofs resolve to their two distinct bus identities on publish + comment.
      const [pubAlphaRes, pubBetaRes] = await Promise.all([
        mcpPost(
          m.token,
          "tools/call",
          {
            name: "publish_artifact",
            arguments: {
              title: "Alpha Plan",
              format: "markdown",
              visibility: "team",
              content: "# Plan from Alpha",
            },
          },
          { [LINK_PROOF_HEADER]: proofAlpha },
        ),
        mcpPost(
          m.token,
          "tools/call",
          {
            name: "publish_artifact",
            arguments: {
              title: "Beta Plan",
              format: "markdown",
              visibility: "team",
              content: "# Plan from Beta",
            },
          },
          { [LINK_PROOF_HEADER]: proofBeta },
        ),
      ]);
      expect(pubAlphaRes.status).toBe(200);
      expect(pubBetaRes.status).toBe(200);
      const alphaParsed = await parseMcpResult(pubAlphaRes);
      const betaParsed = await parseMcpResult(pubBetaRes);
      expect(alphaParsed.isError).toBeFalsy();
      expect(betaParsed.isError).toBeFalsy();
      expect(alphaParsed.structuredContent?.notLinked).toBeUndefined();
      expect(betaParsed.structuredContent?.notLinked).toBeUndefined();

      const alphaArtId = alphaParsed.structuredContent?.id as string;
      const betaArtId = betaParsed.structuredContent?.id as string;
      expect(alphaArtId).toBeTruthy();
      expect(betaArtId).toBeTruthy();

      // Verify versions rows carry the exact bus session identity (not just machine label)
      const alphaVer = await env.DB.prepare(
        "select agent_name as agentName, agent_identity as agentIdentity from versions where artifact_id = ?1",
      )
        .bind(alphaArtId)
        .first<{ agentName: string | null; agentIdentity: string | null }>();
      const betaVer = await env.DB.prepare(
        "select agent_name as agentName, agent_identity as agentIdentity from versions where artifact_id = ?1",
      )
        .bind(betaArtId)
        .first<{ agentName: string | null; agentIdentity: string | null }>();
      const alphaId = JSON.parse(alphaVer?.agentIdentity ?? "null") as {
        identityId: string;
        name: string;
        namespace: string;
      } | null;
      const betaId = JSON.parse(betaVer?.agentIdentity ?? "null") as {
        identityId: string;
        name: string;
        namespace: string;
      } | null;
      expect(alphaId).toMatchObject({ name: "AgentAlpha" });
      expect(betaId).toMatchObject({ name: "AgentBeta" });
      expect(alphaId?.identityId).toBeTruthy();
      expect(betaId?.identityId).toBeTruthy();
      expect(alphaId?.identityId).not.toBe(betaId?.identityId);

      const publishedVersions = await workerFetch(
        new Request(`${APP}${R.versions(alphaArtId)}`, {
          headers: { cookie: user.cookie },
        }),
      );
      expect(publishedVersions.status).toBe(200);
      expect(await publishedVersions.json()).toMatchObject([
        { agent: { linked: true, name: "AgentAlpha", product: "Claude Code" } },
      ]);

      // Comments from both sessions on Alpha's artifact are attributed distinctly
      const cAlpha = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "add_comment",
          arguments: { id: alphaArtId, body: "Note from Alpha" },
        },
        { [LINK_PROOF_HEADER]: proofAlpha },
      );
      const cBeta = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "add_comment",
          arguments: { id: alphaArtId, body: "Note from Beta" },
        },
        { [LINK_PROOF_HEADER]: proofBeta },
      );
      expect((await parseMcpResult(cAlpha)).isError).toBeFalsy();
      expect((await parseMcpResult(cBeta)).isError).toBeFalsy();

      const listedComments = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "list_comments",
          arguments: { id: alphaArtId },
        },
        { [LINK_PROOF_HEADER]: proofAlpha },
      );
      const listedParsed = await parseMcpResult(listedComments);
      expect(listedParsed.isError).toBeFalsy();
      expect(listedParsed.structuredContent?.threads).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            comments: expect.arrayContaining([
              expect.objectContaining({
                author: expect.objectContaining({
                  name: "AgentAlpha",
                  linked: true,
                  product: "Claude Code",
                }),
              }),
            ]),
          }),
        ]),
      );
      const threadsJson = JSON.stringify(listedParsed.structuredContent);
      expect(threadsJson).toContain("Note from Alpha");
      expect(threadsJson).toContain("AgentAlpha");
      expect(threadsJson).toContain("Note from Beta");
      expect(threadsJson).toContain("AgentBeta");

      // 3. Because machine:<id>:claude-code is now must-link:
      //    (a) a forged proof on a write is refused fail-closed,
      //    (b) a proof-less write from the same harness (e.g. daemon down,
      //        carrying X-OA-Agent-Link-Kind: claude-code) is refused fail-closed
      //        with the machine-specific `oa-bus doctor` hint,
      //    (c) reads still succeed without a proof, AND
      //    (d) a separate legitimate unlinked caller on the same machine (no proof,
      //        no X-OA-Agent-Link-Kind — e.g. Pi, Cursor, script, headless claude -p)
      //        is NOT locked out and still writes attributed to the machine label.
      const forgedWrite = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "publish_artifact",
          arguments: {
            title: "Should Be Refused",
            format: "markdown",
            content: "nope",
          },
        },
        { [LINK_PROOF_HEADER]: forgedProof },
      );
      expect(forgedWrite.status).toBe(200);
      const forgedWriteParsed = await parseMcpResult(forgedWrite);
      expect(forgedWriteParsed.isError).toBe(true);
      expect(forgedWriteParsed.content?.[0]?.text).toMatch(/^not_linked: /);
      expect(forgedWriteParsed.content?.[0]?.text).toContain("oa-bus doctor");

      const daemonDownWrite = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "publish_artifact",
          arguments: {
            title: "Should Be Refused Daemon Down",
            format: "markdown",
            content: "nope",
          },
        },
        { [LINK_KIND_HEADER]: "opencode" },
      );
      expect(daemonDownWrite.status).toBe(200);
      const daemonDownParsed = await parseMcpResult(daemonDownWrite);
      expect(daemonDownParsed.isError).toBe(true);
      expect(daemonDownParsed.content?.[0]?.text).toMatch(/^not_linked: /);
      expect(daemonDownParsed.content?.[0]?.text).toContain("oa-bus doctor");

      const separateCallerWrite = await mcpPost(m.token, "tools/call", {
        name: "publish_artifact",
        arguments: {
          title: "Unlinked Script Artifact",
          format: "markdown",
          content: "ok from separate harness",
        },
      });
      expect(separateCallerWrite.status).toBe(200);
      const separateCallerParsed = await parseMcpResult(separateCallerWrite);
      expect(separateCallerParsed.isError).toBeFalsy();
      const separateArtId = separateCallerParsed.structuredContent
        ?.id as string;
      const separateVer = await env.DB.prepare(
        "select agent_name as agentName, agent_identity as agentIdentity from versions where artifact_id = ?1",
      )
        .bind(separateArtId)
        .first<{ agentName: string | null; agentIdentity: string | null }>();
      expect(separateVer?.agentIdentity).toBeNull();
      expect(separateVer?.agentName).toBe("shared-workstation");

      const readNoProof = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "list_artifacts",
          arguments: {},
        },
        { [LINK_KIND_HEADER]: "opencode" },
      );
      expect(readNoProof.status).toBe(200);
      const readParsed = await parseMcpResult(readNoProof);
      expect(readParsed.isError).toBeFalsy();
      expect(JSON.stringify(readParsed.structuredContent)).not.toContain(
        "Should Be Refused",
      );

      // 4. Revoking the machine rejects subsequent linked requests immediately with 401
      const revokeRes = await workerFetch(
        new Request(`${APP}${R.busMachine(m.id)}`, {
          method: "DELETE",
          headers: { cookie: user.cookie, origin: APP, "x-oa-request": "1" },
        }),
      );
      expect(revokeRes.status).toBe(204);

      const afterRevoke = await mcpPost(
        m.token,
        "tools/call",
        {
          name: "list_artifacts",
          arguments: {},
        },
        { [LINK_PROOF_HEADER]: proofAlpha },
      );
      expect(afterRevoke.status).toBe(401);
    } finally {
      d.close();
    }
  });
});
