// The self tool's status, and `oa-bus status` rows, from the hub roster.
import { connect } from "node:net";
import { daemonStatus, LineDecoder } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(stopAll);

/** Any version: nothing gates on it. */
const GATE = "0.106.0";
const AT = "2026-10-29T12:00:00.000Z";

/** A daemon whose hub has said hello_ok and answers `list` (unless `silent`). */
async function bus(
  name: string,
  silent = false,
  selfRole?: { name: string; namespace: string } | null,
) {
  const h = await daemonHarness({ version: GATE, statusRosterMs: 300 });
  h.hubSock()?.on("message", (d) => {
    const f = JSON.parse(String(d));
    if (f.type !== "list" || silent) return;
    h.toDaemon({
      id: f.id,
      type: "roster",
      ...(selfRole === undefined ? {} : { self_role: selfRole }),
      agents: [
        {
          bus_name: "other",
          kind: "claude-code",
          name_chosen: false,
          namespace: "ns",
          global: false,
          state: "live",
        },
        {
          bus_name: name,
          kind: "claude-code",
          namespace: "ns",
          global: false,
          state: "live",
          status: "working",
          status_label: "writing tests",
          status_at: AT,
        },
      ],
    });
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: GATE,
  });
  await vi.waitFor(async () =>
    expect(
      (await daemonStatus({ path: h.socketPath, timeoutMs: 3000 })).hub_version,
    ).toBe(GATE),
  );
  return h;
}

describe("self with row", () => {
  it("reports a disconnected instance while keeping local identity available (#4995)", async () => {
    const h = await bus("A");
    const client = await h.adapter("A");
    h.daemon.hub.stop();
    expect(await client.request({ type: "self", row: true })).toMatchObject({
      type: "error",
      code: "hub_unavailable",
      message:
        "The bus daemon cannot reach this Open Artifacts instance. Run `oa-bus doctor` to check the connection.",
    });
    expect(await client.request({ type: "self" })).toMatchObject({
      type: "agent",
      agent: { name: "A" },
    });
  });

  it("reports an explicit registration failure without repeating the hub's diagnostics (#4995)", async () => {
    const h = await bus("A", true);
    const client = await h.adapter("A");
    const pending = client.request({ type: "self", row: true });
    const list = await h.next("list");
    h.toDaemon({
      id: list.id,
      type: "error",
      code: "not_registered",
      message:
        "from_ref is not registered on this socket /private/path oa_pat_SECRET",
    });
    expect(await pending).toMatchObject({
      type: "error",
      code: "not_registered",
      message:
        "The bus has not registered this session yet. Run `oa-bus status`. If this session is still missing, ask the user to run `oa-bus install` and restart the session.",
    });
  });

  it("the agent's own row's status, from one hub list", async () => {
    const h = await bus("A", false, { name: "Design", namespace: "team" });
    const a = await h.adapter("A", { client_version: GATE });
    const before = h.of("list").length;
    const r = await a.request({ type: "self", row: true });
    expect(r).toMatchObject({
      type: "agent",
      agent: {
        name: "A",
        role: { name: "Design", namespace: "team" },
        namespace: "ns",
        status: "working",
        status_label: "writing tests",
        status_at: AT,
      },
    });
    expect(h.of("list").slice(before)).toEqual([
      expect.objectContaining({ from_ref: "A" }),
    ]);
  });

  it("keeps status but omits role when an older hub omits self_role", async () => {
    const h = await bus("A");
    const a = await h.adapter("A");
    const r = await a.request({ type: "self", row: true });
    expect(r).toMatchObject({
      type: "agent",
      agent: {
        status: "working",
        status_label: "writing tests",
        status_at: AT,
      },
    });
    expect(r.type === "agent" && r.agent).not.toHaveProperty("role");
  });

  it("reports a confirmed absence of a role", async () => {
    const h = await bus("B", false, null);
    const b = await h.adapter("B");
    expect(await b.request({ type: "self", row: true })).toMatchObject({
      type: "agent",
      agent: { role: null },
    });
  });

  it("without row: no hub round trip and no status", async () => {
    const h = await bus("A");
    const a = await h.adapter("A", { client_version: GATE });
    const before = h.of("list").length;
    const r = await a.request({ type: "self" });
    expect(r.type === "agent" && r.agent).not.toHaveProperty("role");
    expect(r.type === "agent" && r.agent).not.toHaveProperty("status");
    await h.quiet();
    expect(h.of("list").length).toBe(before);
  });

  it("a hub that does not answer: the entry alone, once the roster wait ends", async () => {
    const h = await bus("A", true);
    const a = await h.adapter("A", { client_version: GATE });
    const r = await a.request({ type: "self", row: true });
    expect(r).toMatchObject({ type: "agent", agent: { name: "A" } });
    expect(r.type === "agent" && r.agent).not.toHaveProperty("role");
    expect(r.type === "agent" && r.agent).not.toHaveProperty("status");
  });
});

/** A raw status request with `marker`, as `oa-bus status` sends it. */
function status(path: string, marker: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    const decoder = new LineDecoder();
    sock.once("error", reject);
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({ v: 1, id: "st", type: "status", client_version: marker })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      const [f] = decoder.push(chunk);
      if (f) {
        sock.destroy();
        resolve(f);
      }
    });
  });
}

describe("status rows", () => {
  const rowsOf = (st: unknown) =>
    (st as { namespaces: { agents: object[] }[] }).namespaces[0]?.agents;

  it("carry the status", async () => {
    const h = await bus("A");
    await h.adapter("A", {
      kind: "claude-code",
      name_chosen: true,
      client_version: GATE,
    });
    expect(rowsOf(await status(h.socketPath, GATE))).toEqual([
      expect.objectContaining({ name: "other", name_chosen: false }),
      expect.objectContaining({
        name: "A",
        name_chosen: true,
        status: "working",
        status_label: "writing tests",
        status_at: AT,
      }),
    ]);
  });
});
