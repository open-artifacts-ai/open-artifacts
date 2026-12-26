// Ported from OpenBus v0.63.0 apps/server/test/hub.machines.test.ts (#1291).
// Dropped: createMachine, verifyToken, listMachines, token hashing, the
// machine cap, label validation, last_used throttling and the machines_list
// query plans (machines and tokens are D1 bus_machines rows now). Kept: the
// hub's machine mirror (written on first accept), revokeMachine, connected
// liveness (now snapshot().connected), the RPC surface and the schema.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newId, WORKING_STATUS_TTL_MS } from "@oa/bus-protocol";
import { describe, expect, it } from "vitest";
import {
  AUTHZ_AT_HEADER,
  BusHub,
  CONNECT_DO_PATH,
  MACHINE_ID_HEADER,
  MACHINE_LABEL_HEADER,
  OWNER_ORG_ID,
} from "../../src/bus/hub.js";
import { HUB_SCHEMA } from "../../src/bus/schema.js";
import type { Env } from "../../src/env.js";
import { trackSocket } from "./helpers.js";

const e = env as unknown as Env;

type BusHubStub = DurableObjectStub<BusHub>;
const busNs = () => e.BUS_HUB as DurableObjectNamespace<BusHub>;

/** A hub of its own, so counts and ordering are not shared with other tests. */
const freshHub = (): BusHubStub => busNs().get(busNs().newUniqueId());

const inHub = <R>(h: BusHubStub, fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(h, (i: BusHub, s) => fn(i, s));

/** The Worker's forward of a verified upgrade (bus/routes.ts connect). */
const forward = (h: BusHubStub, id: string, label = "MacBook") =>
  h.fetch(`https://hub.internal${CONNECT_DO_PATH}`, {
    headers: {
      Upgrade: "websocket",
      [MACHINE_ID_HEADER]: id,
      [MACHINE_LABEL_HEADER]: label,
      [AUTHZ_AT_HEADER]: String(Date.now()),
    },
  });

/** Connects machine `id` to `h` and returns the client end. */
async function connect(
  h: BusHubStub,
  id: string,
  label = "MacBook",
): Promise<WebSocket> {
  const r = await forward(h, id, label);
  expect(r.status).toBe(101);
  const ws = r.webSocket as WebSocket;
  ws.accept();
  trackSocket(ws);
  return ws;
}

const closedOf = (ws: WebSocket) =>
  new Promise<number>((resolve) =>
    ws.addEventListener("close", (ev) => resolve(ev.code)),
  );

const mirror = (h: BusHubStub) =>
  inHub(h, (_, s) =>
    s.storage.sql
      .exec<{
        id: string;
        org_id: string;
        label: string;
        revoked_at: number | null;
      }>("select id, org_id, label, revoked_at from machines order by rowid")
      .toArray(),
  );

/** The deliberate RPC surface. Adding a public method means adding it here. */
const RPC_ALLOWLIST = [
  "actOnAwayRole",
  "activeWaitingKeys",
  "agentByNativeRef",
  "agentByProof",
  "assistantListAgents",
  "assistantSelf",
  "assistantSendMessage",
  "assistantSendStates",
  "assistantSetStatus",
  "assistantStatus",
  // #3290: sends proof_seen and waits event-driven for guest link_bind.
  "awaitProofLink",
  // #3425: read-only; returns live connected agent ids/roles/names and working start times.
  "busyOf",
  "childCallDecision",
  "clearedRolesAcknowledged",
  "closeAll",
  "codexCallCheck",
  "codexCallDecision",
  "codexCallVerdict",
  "codexVersionTarget",
  "confirmNativeRef",
  "currentAssistantStatus",
  "decideLinkProposal",
  "decideReachProposal",
  "decideRoleProposal",
  "decideRoleProposalById",
  "deleteLink",
  "deleteReach",
  "deleteRole",
  "deliverNotice",
  "dismissClearedRole",
  "expireLinkProposalsOf",
  "expireRoleProposalsOf",
  "exportMigrationSnapshot",
  // #3132: the holder hands its role on (only from MCP bus_role_propose by the linked holder).
  "handOverRole",
  "identityOf",
  "importMigrationSnapshot",
  // #2552: a fieldless frame to one machine of the member; the named version changed.
  "installNow",
  "linkReport",
  "linkVerdict",
  "listClearedRoles",
  "listLinks",
  // #5309: local stdio MCP connector discovery & relay over authenticated member sockets.
  "listLocalStdioConnectors",
  "listReach",
  "listRoleProposals",
  "listRoles",
  "localStdioRequest",
  "nameReservations",
  "namesOf",
  "observeRelease",
  "ownedProfile",
  "ownerAwayChanged",
  "pendingNamespaceProposals",
  "pendingProposalSources",
  "pendingRoleMoveAudits",
  "ping",
  // #4904: read-only session and role presence for the member's Inbox.
  "presenceOf",
  "profileOf",
  "proofMissReason",
  "proofSeen",
  "proposeLink",
  "proposeReach",
  "proposeRole",
  "putLink",
  "putReach",
  "putRole",
  "restoreClearedRole",
  "revokeMachine",
  // #3132: read-only; the live holder a moved role names, as an address.
  "roleAskOwner",
  "roleHolderFor",
  // #3335: read-only; current role name and holder for role-keyed comment views.
  "rolesOf",
  "runVersionChanged",
  "setClearedRolesAcknowledged",
  "settleRoleMoveAudits",
  "snapshot",
  "viewLinkProposal",
  "viewReachProposal",
  "viewRoleProposal",
  // #2512: read-only; returns identity ids and times only.
  "waitingOf",
  "wipe",
  "withdrawHeld",
];

/**
 * DurableObject handlers (B5). On the prototype, but workerd reserves these
 * names: a stub cannot call them over RPC (DurableObjectStub omits them).
 */
const DO_HANDLERS = [
  "alarm",
  "fetch",
  "webSocketClose",
  "webSocketError",
  "webSocketMessage",
];

describe("hub machines", () => {
  it("writes the machine mirror on first accept, stamped with org_id, label kept current", async () => {
    const h = freshHub();
    const id = newId();
    expect(await mirror(h)).toEqual([]);
    const a = await connect(h, id, "MacBook");
    expect(await mirror(h)).toEqual([
      { id, org_id: OWNER_ORG_ID, label: "MacBook", revoked_at: null },
    ]);
    // A reconnect under a new label updates it; one row per machine.
    const aClosed = closedOf(a);
    const b = await connect(h, id, "Renamed");
    expect(await aClosed).toBe(1000);
    expect((await mirror(h)).map((r) => [r.id, r.label])).toEqual([
      [id, "Renamed"],
    ]);
    b.close(1000, "done");
  });

  it("revokeMachine: true once, false for unknown, malformed or already revoked", async () => {
    const h = freshHub();
    const id = newId();
    const ws = await connect(h, id);
    const closed = closedOf(ws);
    expect(await h.revokeMachine(id)).toBe(true);
    expect(await closed).toBe(4403);
    expect(await h.revokeMachine(id)).toBe(false);
    expect(await h.revokeMachine(newId())).toBe(false);
    expect(await h.revokeMachine("not an id")).toBe(false);
    const rows = await mirror(h);
    expect(rows[0]?.revoked_at).toEqual(expect.any(Number));
  });

  it("a revoked machine stays revoked: its forward is refused 401 and its label kept", async () => {
    const h = freshHub();
    const id = newId();
    const ws = await connect(h, id, "Old laptop");
    const closed = closedOf(ws);
    await h.revokeMachine(id);
    await closed;
    expect((await forward(h, id, "New label")).status).toBe(401);
    expect((await mirror(h)).map((r) => r.label)).toEqual(["Old laptop"]);
  });

  it("refuses a forward with a malformed id, label or authz time", async () => {
    const h = freshHub();
    const url = `https://hub.internal${CONNECT_DO_PATH}`;
    const base = {
      Upgrade: "websocket",
      [MACHINE_ID_HEADER]: newId(),
      [MACHINE_LABEL_HEADER]: "MacBook",
      [AUTHZ_AT_HEADER]: String(Date.now()),
    };
    for (const bad of [
      { [MACHINE_ID_HEADER]: "1" },
      { [MACHINE_LABEL_HEADER]: "" },
      { [MACHINE_LABEL_HEADER]: "a".repeat(129) },
      { [AUTHZ_AT_HEADER]: "soon" },
    ])
      expect(
        (await h.fetch(url, { headers: { ...base, ...bad } })).status,
      ).toBe(400);
    expect(await mirror(h)).toEqual([]);
  });

  it("reports connected from a socket tagged with the machine id, never for a revoked one", async () => {
    const h = freshHub();
    const on = newId();
    const off = newId();
    const cut = newId();
    const onWs = await connect(h, on, "On");
    const offWs = await connect(h, off, "Off");
    const cutWs = await connect(h, cut, "Cut");
    const offClosed = closedOf(offWs);
    offWs.close(1000, "bye");
    await offClosed;
    const cutClosed = closedOf(cutWs);
    await h.revokeMachine(cut);
    await cutClosed;
    expect((await h.snapshot()).connected).toEqual([on]);
    onWs.close(1000, "done");
  });

  it("keeps the test clock off the RPC surface", async () => {
    // RPC exposes the class's prototype methods; calling a missing one over the
    // stub rejects but workerd also logs it as uncaught, so check the shape.
    const rpc = Object.getOwnPropertyNames(BusHub.prototype);
    expect(rpc).not.toContain("setClock");
    expect(rpc).not.toContain("setTestClock");
    expect(typeof BusHub.setTestClock).toBe("function");
    await inHub(freshHub(), (i) => {
      expect("setClock" in i).toBe(false);
      expect("setTestClock" in i).toBe(false);
    });
  });

  it("refuses the socket handlers over RPC", async () => {
    const stub = freshHub() as unknown as Record<
      string,
      (...a: unknown[]) => Promise<unknown>
    >;
    for (const n of [
      "alarm",
      "webSocketMessage",
      "webSocketClose",
      "webSocketError",
    ])
      await expect(
        Promise.resolve().then(() => stub[n]?.(null, "x")),
        n,
      ).rejects.toThrow(/reserved method/);
  });

  it("exposes exactly the allowlisted methods over RPC (ADV-1)", async () => {
    const own = Object.getOwnPropertyNames(BusHub.prototype)
      .filter((n) => n !== "constructor" && !DO_HANDLERS.includes(n))
      .sort();
    expect(own).toEqual(RPC_ALLOWLIST);
    for (const n of DO_HANDLERS)
      expect(Object.getOwnPropertyNames(BusHub.prototype)).toContain(n);
    await inHub(freshHub(), (i) => {
      for (const n of ["all", "one", "now", "machine", "withLiveness"])
        expect(n in i).toBe(false);
    });
  });

  it("the schema is idempotent", async () => {
    const h = freshHub();
    const id = newId();
    const ws = await connect(h, id, "Keep");
    await inHub(h, (_, s) => {
      s.storage.sql.exec(HUB_SCHEMA);
      s.storage.sql.exec(HUB_SCHEMA);
      new BusHub(s, e);
    });
    expect((await mirror(h)).map((r) => r.label)).toEqual(["Keep"]);
    // freshHub has no name, so it keeps no index row to await; wait for the
    // close itself so the file does not end with it in flight.
    const closed = closedOf(ws);
    ws.close(1000, "done");
    await closed;
  });

  it("busyOf (#3425, #4138): only fresh work on a live session has a start and expiry", async () => {
    const h = freshHub();
    const onlineId = newId();
    const offlineId = newId();
    const ws = await connect(h, onlineId, "Laptop");
    const wsOff = await connect(h, offlineId, "AwayBox");
    const offClosed = closedOf(wsOff);
    wsOff.close(1000, "offline");
    await offClosed;

    const now = Date.now();
    const busyAt = now - 25 * 60_000;
    await inHub(h, (_, s) => {
      const sql = s.storage.sql;
      // 1. Live + connected + working (identity lookup); refreshed just now
      // (#4138), so 25 min of work is still live and keeps its since.
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, identity_id, status, status_at, status_seen_at)
         values ('a-work', ?, 'ns', 'OA Agy Link', 'codex', ?, 'r1', 0, 1, ?, 'id-work', 'working', ?, ?)`,
        OWNER_ORG_ID,
        onlineId,
        now,
        busyAt,
        now,
      );
      // 2. Live + connected + idle (no busySince)
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, identity_id, status, status_at)
         values ('a-idle', ?, 'ns', 'Idle Codex', 'codex', ?, 'r2', 0, 1, ?, 'id-idle', 'idle', ?)`,
        OWNER_ORG_ID,
        onlineId,
        now,
        busyAt,
      );
      // 3. Closed / away (live = 0) on connected machine
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, identity_id, status, status_at, away_since)
         values ('a-away', ?, 'ns', 'Away Agent', 'codex', ?, 'r3', 0, 0, ?, 'id-away', 'working', ?, ?)`,
        OWNER_ORG_ID,
        onlineId,
        now,
        busyAt,
        now,
      );
      // 4. Live row on disconnected machine (offline)
      sql.exec(
        `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at, identity_id, status, status_at)
         values ('a-off', ?, 'ns', 'Offline Agent', 'codex', ?, 'r4', 0, 1, ?, 'id-off', 'working', ?)`,
        OWNER_ORG_ID,
        offlineId,
        now,
        busyAt,
      );
      // 5. Role held by the live working agent
      sql.exec(
        `insert into roles (id, org_id, namespace, name, lname, agent_id, set_at)
         values ('role-work', ?, 'ns', 'OA Agy Link', 'oa agy link', 'a-work', ?)`,
        OWNER_ORG_ID,
        now,
      );
    });

    const owned = await h.ownedProfile("a-work", false);
    expect(owned).toMatchObject({
      session: { id: "a-work", role: "OA Agy Link" },
      identityId: "id-work",
    });
    expect(await h.ownedProfile("role-work", true)).toEqual(owned);
    expect(await h.ownedProfile("role-work", false)).toBeNull();
    expect(await freshHub().ownedProfile("a-work", false)).toBeNull();
    const res = await h.busyOf({
      identities: ["id-work", "id-idle", "id-away", "id-off"],
      roles: ["role-work"],
      names: ["OA Agy Link", "Away Agent", "Offline Agent"],
    });
    const work = { since: busyAt, until: now + WORKING_STATUS_TTL_MS };
    expect(res.identities).toEqual(
      expect.arrayContaining([
        { id: "id-work", ...work },
        { id: "id-idle" },
        { id: "id-away", offline: true },
        { id: "id-off", offline: true },
      ]),
    );
    expect(res.roles).toEqual([{ id: "role-work", ...work }]);
    expect(res.names).toEqual(
      expect.arrayContaining([
        { name: "oa agy link", ...work },
        { name: "away agent", offline: true },
        { name: "offline agent", offline: true },
      ]),
    );

    await inHub(h, (i) => BusHub.setTestClock(i, now + WORKING_STATUS_TTL_MS));
    const expired = await h.busyOf({
      identities: ["id-work"],
      roles: ["role-work"],
      names: ["OA Agy Link"],
    });
    expect(expired).toEqual({
      identities: [{ id: "id-work" }],
      roles: [{ id: "role-work" }],
      names: [{ name: "oa agy link" }],
    });
    await inHub(h, (i) => BusHub.setTestClock(i, null));
    const closed = closedOf(ws);
    ws.close(1000, "done");
    await closed;
  });
});
