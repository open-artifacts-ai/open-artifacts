// #3424: a role holder's same-machine /clear (`agent_up` with `replaces`)
// re-keys the holder's row so its role(s), name, and mail stay on the
// continuing session — no `<name>-2`, no handover card. Any move to another
// session, another machine, another harness/scope/chosen name, or a gone/
// expired row still goes through #3132's handover consent flow.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  LIMITS,
  MAILBOX_RETAIN_MS,
  type ServerFrame,
} from "@oa/bus-protocol";
import { type BusNotice, NOTICE_SENDER, newId } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { BusHub, OWNER_ORG_ID } from "../../src/bus/hub.js";
import {
  type Daemon,
  daemon,
  eventually,
  framesSeen,
  hubOf,
  machine,
  ns,
  up as plainUp,
  waitFor,
} from "./helpers.js";

const up = (...a: Parameters<typeof plainUp>): ReturnType<typeof plainUp> =>
  ({ ...plainUp(...a), name_chosen: true }) as ClientFrame;

const inHub = async <R>(fn: (i: BusHub, s: DurableObjectState) => R) =>
  runInDurableObject(await hubOf(), fn);
const setClock = (ms: number | null) =>
  inHub((i) => BusHub.setTestClock(i, ms));
const sqlOf = <T extends Record<string, SqlStorageValue>>(
  q: string,
  ...binds: SqlStorageValue[]
) =>
  inHub(
    (_, s) => s.storage.sql.exec<T>(q, ...binds).toArray() as unknown as T[],
  );

afterEach(async () => {
  await setClock(null);
});

let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;
const base = () => Date.now() + 3_600_000 + ++seq * 1000;

const CAPS = [
  BUS_CAPS.ids,
  BUS_CAPS.follow,
  BUS_CAPS.roles,
  BUS_CAPS.mailbox,
  BUS_CAPS.nameChosen,
  BUS_CAPS.sessionsGone,
];

async function connect(token: string, caps: string[] = CAPS): Promise<Daemon> {
  const d = await daemon(token);
  d.send({
    v: 1,
    id: id("h"),
    type: "hello",
    machine_label: "M",
    client_version: "0.0.0",
    caps,
  });
  await waitFor(d, "hello_ok");
  return d;
}

async function reg(
  d: Daemon,
  ref: string,
  name: string,
  namespace: string,
  opts: { global?: boolean; kind?: string } = {},
): Promise<string> {
  const f = up(id("u"), ref, name, namespace, opts.global ?? false);
  d.send({
    ...f,
    ...(opts.kind === undefined ? {} : { kind: opts.kind }),
  } as ClientFrame);
  return (await waitFor(d, "agent_ok")).bus_name;
}

async function sendMail(
  d: Daemon,
  fromRef: string,
  toName: string,
  body: string,
) {
  const fid = id("s");
  d.send({
    v: 1,
    id: fid,
    type: "send",
    from_ref: fromRef,
    to_name: toName,
    body,
  } as ClientFrame);
  return await waitFor(d, "receipt");
}

const close = async (d: Daemon, ref: string, gone = false) => {
  d.send({
    v: 1,
    id: id("c"),
    type: "sessions",
    open: [],
    closed: [ref],
    ...(gone ? { gone: [ref] } : {}),
  } as ClientFrame);
  await eventually(async () => {
    const r = await sqlOf<{ live: number }>(
      "select live from agents where native_ref = ? order by rowid desc limit 1",
      ref,
    );
    expect(r[0]?.live).toBe(0);
  });
};

type Deliver = Extract<ServerFrame, { type: "deliver" }>;
const deliversTo = (d: Daemon, ref: string): Deliver[] =>
  framesSeen(d)
    .flatMap((f) => (f.type === "deliver" ? [f as Deliver] : []))
    .filter((f) => f.to_ref === ref);

const agentIdOf = async (ref: string) =>
  (
    await sqlOf<{ id: string }>(
      "select id from agents where native_ref = ? order by rowid desc limit 1",
      ref,
    )
  )[0]?.id ?? "";

const asks = (ref: string) =>
  sqlOf<{ name: string; action: string; credential: string | null }>(
    "select p.name as name, p.action as action, p.credential as credential from role_proposals p join agents a on a.id = p.agent_id where a.native_ref = ? and p.status = 'pending'",
    ref,
  );

const roleOf = (namespace: string, name: string) =>
  sqlOf<{ ref: string | null }>(
    "select a.native_ref as ref from roles r left join agents a on a.id = r.agent_id where r.namespace = ? and r.lname = ?",
    namespace,
    name.toLowerCase(),
  );

const notice = (
  namespace: string,
  name: string,
  text: string,
  toRoleId?: string,
): BusNotice => ({
  id: newId(),
  kind: "comment",
  from: NOTICE_SENDER,
  artifactId: "doc",
  version: 1,
  url: "https://app.test/a/doc",
  to: { namespace, name },
  ...(toRoleId ? { toRoleId } : {}),
  text,
  coalesceKey: text,
});

async function fenceCaps(d: Daemon): Promise<void> {
  d.send({
    v: 1,
    id: id("f"),
    type: "hello",
    machine_label: "M",
    client_version: "0.0.0",
    caps: CAPS,
  });
  await waitFor(d, "hello_ok");
}

describe("bus /clear continuity for role holders (#3424)", () => {
  it.each([
    { away: false, global: false, assignedRole: false },
    { away: true, global: false, assignedRole: false },
    { away: false, global: false, assignedRole: true },
    { away: false, global: true, assignedRole: true },
  ])(
    "same-machine /clear (away: $away, global: $global, assignedRole: $assignedRole) keeps row, role, name, mail, and notices with no -2 or handover card",
    async ({ away, global, assignedRole }) => {
      await setClock(base());
      const n = ns("clr");
      const m = await machine("Laptop");
      const d = await connect(m.token);
      const sm = await machine("Peer");
      const peer = await connect(sm.token);
      await reg(peer, "peer-1", uniq("Peer"), n);

      const name = uniq("Lead");
      const oldRef = uniq("claude-a");
      expect(await reg(d, oldRef, name, n, { global })).toBe(name);
      const hub = await hubOf();
      const priorId = await agentIdOf(oldRef);

      const roleName = assignedRole ? uniq("Manager") : name;
      if (assignedRole) {
        expect((await hub.putRole(n, roleName, priorId)).ok).toBe(true);
      }
      expect(await roleOf(n, roleName)).toEqual([{ ref: oldRef }]);

      if (away) await close(d, oldRef);

      // Queue mail before /clear (and a role-targeted mention notice when away).
      const beforeMail = await sendMail(
        peer,
        "peer-1",
        roleName,
        "before clear",
      );
      if (away && !global) {
        const roleRow = (await hub.listRoles()).find(
          (r) => r.namespace === n && r.name === roleName,
        );
        expect(roleRow).toBeDefined();
        expect(
          await hub.deliverNotice(
            notice(n, roleName, "@lead check this", roleRow!.id),
          ),
        ).toBe("held");
      }

      // Same-machine daemon reports /clear with `replaces: oldRef`.
      const newRef = uniq("claude-b");
      d.send({
        ...plainUp(id("u"), newRef, name, n, global),
        replaces: oldRef,
      } as ClientFrame);
      const ok = await waitFor(d, "agent_ok");
      expect(ok.agent_ref).toBe(newRef);
      expect(ok.bus_name).toBe(roleName);
      expect(ok.bus_name).not.toMatch(/-2$/);

      // Same row re-keyed, role still held by it, zero handover proposals.
      expect(await agentIdOf(newRef)).toBe(priorId);
      expect(await agentIdOf(oldRef)).toBe("");
      expect(await roleOf(n, roleName)).toEqual([{ ref: newRef }]);
      expect(await asks(newRef)).toEqual([]);

      // Snapshot / @ list shows the role once, never a gone session or -2.
      const snap = (await hub.snapshot()).agents.filter(
        (a) => a.namespace === n && a.machineId === m.id,
      );
      expect(snap).toHaveLength(1);
      expect(snap[0]?.id).toBe(priorId);
      expect(snap[0]?.name).toBe(roleName);
      expect(snap[0]?.state).toBe("live");
      expect(snap[0]?.pendingRole).toBeUndefined();

      // Queued mail (and notice when away) reaches the continuing session.
      await eventually(() => {
        expect(
          deliversTo(d, newRef).some((f) => f.msg_id === beforeMail.msg_id),
        ).toBe(true);
        if (away && !global) {
          expect(
            deliversTo(d, newRef).some(
              (f) =>
                f.from_name === NOTICE_SENDER &&
                "body" in f &&
                String(f.body).includes("@lead check this"),
            ),
          ).toBe(true);
        }
      });

      // Normal daemon follow-up `sessions { closed: [oldRef] }` leaves newRef live.
      d.send({
        v: 1,
        id: id("c"),
        type: "sessions",
        open: [newRef],
        closed: [oldRef],
      });
      await fenceCaps(d);
      const afterMail = await sendMail(peer, "peer-1", roleName, "after clear");
      await eventually(() => {
        expect(
          deliversTo(d, newRef).some((f) => f.msg_id === afterMail.msg_id),
        ).toBe(true);
      });

      // Repeated /clear (B -> C) continues cleanly without -2 or proposals.
      const thirdRef = uniq("claude-c");
      d.send({
        ...plainUp(id("u"), thirdRef, roleName, n, global),
        replaces: newRef,
      } as ClientFrame);
      const ok3 = await waitFor(d, "agent_ok");
      expect(ok3.agent_ref).toBe(thirdRef);
      expect(ok3.bus_name).toBe(roleName);
      expect(await agentIdOf(thirdRef)).toBe(priorId);
      expect(await roleOf(n, roleName)).toEqual([{ ref: thirdRef }]);
      expect(await asks(thirdRef)).toEqual([]);

      d.close();
      peer.close();
    },
  );

  it("different machine sending replaces for a role holder is refused and requires #3132 handover consent", async () => {
    await setClock(base());
    const n = ns("clr");
    const m1 = await machine("Laptop");
    const m2 = await machine("Workstation");
    const d1 = await connect(m1.token);
    const d2 = await connect(m2.token);

    const name = uniq("Lead");
    const holderRef = uniq("h");
    expect(await reg(d1, holderRef, name, n)).toBe(name);
    const priorId = await agentIdOf(holderRef);

    const attackerRef = uniq("x");
    d2.send({
      ...up(id("u"), attackerRef, name, n),
      replaces: holderRef,
    } as ClientFrame);
    const ok = await waitFor(d2, "agent_ok");
    expect(ok.bus_name).toBe(`${name}-2`);
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);
    expect(await asks(attackerRef)).toEqual([
      { name, action: "repoint", credential: null },
    ]);

    d1.close();
    d2.close();
  });

  it("second session on the same machine without replaces still requires #3132 handover consent", async () => {
    await setClock(base());
    const n = ns("clr");
    const m = await machine("Laptop");
    const d = await connect(m.token);

    const name = uniq("Lead");
    const holderRef = uniq("h");
    expect(await reg(d, holderRef, name, n)).toBe(name);
    const priorId = await agentIdOf(holderRef);

    const otherRef = uniq("other");
    expect(await reg(d, otherRef, name, n)).toBe(`${name}-2`);
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);
    expect(await asks(otherRef)).toEqual([
      { name, action: "repoint", credential: null },
    ]);

    d.close();
  });

  it("already-known ref, different harness kind, different namespace, or different chosen name cannot steal a role via replaces", async () => {
    await setClock(base());
    const n = ns("clr");
    const n2 = ns("clr-other");
    const m = await machine("Laptop");
    const d = await connect(m.token);

    const name = uniq("Lead");
    const holderRef = uniq("h");
    expect(await reg(d, holderRef, name, n, { kind: "claude-code" })).toBe(
      name,
    );
    const priorId = await agentIdOf(holderRef);

    // 1. Already-known ref on same machine
    const knownRef = uniq("known");
    const knownName = uniq("Helper");
    expect(await reg(d, knownRef, knownName, n)).toBe(knownName);
    d.send({
      ...up(id("u"), knownRef, name, n),
      replaces: holderRef,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);

    // 2. Different harness kind (codex claiming to replace claude-code)
    const codexRef = uniq("codex");
    d.send({
      ...up(id("u"), codexRef, name, n),
      kind: "codex",
      replaces: holderRef,
    } as ClientFrame);
    const codexOk = await waitFor(d, "agent_ok");
    expect(codexOk.bus_name).toMatch(new RegExp(`^${name}-\\d+$`));
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);
    expect(await asks(codexRef)).toEqual([
      { name, action: "repoint", credential: null },
    ]);

    // 3. Different namespace
    const otherNsRef = uniq("ns");
    d.send({
      ...up(id("u"), otherNsRef, name, n2),
      replaces: holderRef,
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);

    // 4. Different person-chosen name (e.g. agy switching to another pre-named conversation)
    const otherChosen = uniq("OtherRole");
    const otherChosenRef = uniq("switch");
    d.send({
      ...up(id("u"), otherChosenRef, otherChosen, n),
      replaces: holderRef,
    } as ClientFrame);
    const switchOk = await waitFor(d, "agent_ok");
    expect(switchOk.bus_name).toBe(otherChosen);
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);
    expect(await roleOf(n, otherChosen)).toEqual([{ ref: otherChosenRef }]);

    d.close();
  });

  it("replaces targeting a gone or expired-away role holder is refused and requires #3132 consent", async () => {
    const t0 = base();
    await setClock(t0);
    const n = ns("clr");
    const m = await machine("Laptop");
    const d = await connect(m.token);

    // Case 1: explicitly marked gone
    const goneName = uniq("GoneLead");
    const goneRef = uniq("gone");
    expect(await reg(d, goneRef, goneName, n)).toBe(goneName);
    const goneId = await agentIdOf(goneRef);
    await close(d, goneRef, true);

    const afterGone = uniq("after-gone");
    d.send({
      ...up(id("u"), afterGone, goneName, n),
      replaces: goneRef,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(`${goneName}-2`);
    expect(await agentIdOf(goneRef)).toBe(goneId);
    expect(await roleOf(n, goneName)).toEqual([{ ref: goneRef }]);
    expect(await asks(afterGone)).toEqual([
      { name: goneName, action: "repoint", credential: null },
    ]);

    // Case 2: away reservation expired (> MAILBOX_RETAIN_MS)
    const expName = uniq("ExpLead");
    const expRef = uniq("exp");
    expect(await reg(d, expRef, expName, n)).toBe(expName);
    const expId = await agentIdOf(expRef);
    await close(d, expRef, false);
    await setClock(t0 + MAILBOX_RETAIN_MS + 1000);

    const afterExp = uniq("after-exp");
    d.send({
      ...up(id("u"), afterExp, expName, n),
      replaces: expRef,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(`${expName}-2`);
    expect(await agentIdOf(expRef)).toBe(expId);
    expect(await roleOf(n, expName)).toEqual([{ ref: expRef }]);
    expect(await asks(afterExp)).toEqual([
      { name: expName, action: "repoint", credential: null },
    ]);

    d.close();
  });

  it("same machine without mailbox cap cannot use replaces on a role holder", async () => {
    await setClock(base());
    const n = ns("clr");
    const m = await machine("Laptop");
    const d1 = await connect(m.token, CAPS);

    const name = uniq("Lead");
    const holderRef = uniq("h");
    expect(await reg(d1, holderRef, name, n)).toBe(name);
    const priorId = await agentIdOf(holderRef);
    await close(d1, holderRef);
    d1.close();

    const d2 = await connect(m.token, [
      BUS_CAPS.ids,
      BUS_CAPS.roles,
      BUS_CAPS.nameChosen,
    ]);
    const freshRef = uniq("legacy");
    d2.send({
      ...up(id("u"), freshRef, name, n),
      replaces: holderRef,
    } as ClientFrame);
    expect((await waitFor(d2, "agent_ok")).bus_name).toBe(`${name}-2`);
    expect(await agentIdOf(holderRef)).toBe(priorId);
    expect(await roleOf(n, name)).toEqual([{ ref: holderRef }]);
    expect(await asks(freshRef)).toEqual([
      { name, action: "repoint", credential: null },
    ]);

    d2.close();
  });

  it("antigravity replaces never transfers a role or pending mail and preserves #3132 consent", async () => {
    await setClock(base());
    const n = ns("clr");
    const m = await machine("Laptop");
    const d = await connect(m.token);
    const sm = await machine("Peer");
    const peerSock = await connect(sm.token);
    const peer = uniq("peer");
    expect(await reg(peerSock, peer, uniq("Peer"), n)).toBeTruthy();

    // Case 1: Antigravity conversation with a person-chosen name-role.
    const leadName = uniq("AgyLead");
    const leadRef = uniq("agy-a");
    expect(await reg(d, leadRef, leadName, n, { kind: "antigravity" })).toBe(
      leadName,
    );
    const leadId = await agentIdOf(leadRef);

    // Queue mail while away so we also verify pending mail stays on the holder.
    await close(d, leadRef);
    const mailBody = `for-agy-lead-${id("m")}`;
    await sendMail(peerSock, peer, leadName, mailBody);

    // Subcase 1a: another Antigravity conversation with the SAME chosen name sends replaces.
    const sameNameRef = uniq("agy-same");
    d.send({
      ...up(id("u"), sameNameRef, leadName, n),
      kind: "antigravity",
      replaces: leadRef,
    } as ClientFrame);
    expect((await waitFor(d, "agent_ok")).bus_name).toBe(`${leadName}-2`);
    expect(await agentIdOf(leadRef)).toBe(leadId);
    expect(await roleOf(n, leadName)).toEqual([{ ref: leadRef }]);
    expect(await asks(sameNameRef)).toEqual([
      { name: leadName, action: "repoint", credential: null },
    ]);
    await fenceCaps(d);
    expect(
      framesSeen(d).some(
        (f) =>
          f.type === "deliver" &&
          f.to_ref === sameNameRef &&
          f.body === mailBody,
      ),
    ).toBe(false);

    // Subcase 1b: an unnamed Antigravity conversation sends replaces for the holder.
    const unnamedRef = uniq("agy-unnamed");
    d.send({
      ...plainUp(id("u"), unnamedRef, "agy", n),
      kind: "antigravity",
      replaces: leadRef,
    } as ClientFrame);
    const unnamedOk = await waitFor(d, "agent_ok");
    expect(unnamedOk.bus_name).not.toBe(leadName);
    expect(await agentIdOf(leadRef)).toBe(leadId);
    expect(await roleOf(n, leadName)).toEqual([{ ref: leadRef }]);
    await fenceCaps(d);
    expect(
      framesSeen(d).some(
        (f) =>
          f.type === "deliver" &&
          f.to_ref === unnamedRef &&
          f.body === mailBody,
      ),
    ).toBe(false);

    // Reopening the original Antigravity holder still flushes its preserved mail.
    expect(await reg(d, leadRef, leadName, n, { kind: "antigravity" })).toBe(
      leadName,
    );
    await eventually(() => {
      expect(deliversTo(d, leadRef).some((f) => f.body === mailBody)).toBe(
        true,
      );
    });

    // Case 2: Antigravity conversation with a manually assigned role (`putRole`).
    const opsRef = uniq("agy-ops");
    d.send({
      ...plainUp(id("u"), opsRef, "agy", n),
      kind: "antigravity",
    } as ClientFrame);
    await waitFor(d, "agent_ok");
    const opsId = await agentIdOf(opsRef);
    const opsRole = uniq("AgyOps");
    const hub = await hubOf();
    expect((await hub.putRole(n, opsRole, opsId)).ok).toBe(true);

    const switchRef = uniq("agy-switch");
    d.send({
      ...plainUp(id("u"), switchRef, "agy", n),
      kind: "antigravity",
      replaces: opsRef,
    } as ClientFrame);
    const switchOk = await waitFor(d, "agent_ok");
    expect(switchOk.bus_name).not.toBe(opsRole);
    expect(await agentIdOf(opsRef)).toBe(opsId);
    expect(await roleOf(n, opsRole)).toEqual([{ ref: opsRef }]);

    peerSock.close();
    d.close();
  });

  it("verified live-to-live Claude /clear succeeds at full machine capacity (200 live), while new sessions, away-to-live, and unverified replaces get rate_limited", async () => {
    await setClock(base());
    const n = ns("clr-cap");
    const m = await machine("FullLaptop");
    const d = await connect(m.token);
    const roleName = uniq("CapLead");
    const holderRef = uniq("cap-h");
    expect(await reg(d, holderRef, roleName, n, { kind: "claude-code" })).toBe(
      roleName,
    );
    const holderId = await agentIdOf(holderRef);

    // Seed remaining slots so this machine has exactly LIMITS.maxAgentsPerMachine (200) live agents.
    const fillerCount = LIMITS.maxAgentsPerMachine - 1;
    const fillerPrefix = uniq("seed");
    await inHub((_, s) => {
      for (let i = 0; i < fillerCount; i++) {
        s.storage.sql.exec(
          `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at)
           values (?, ?, ?, ?, 'claude-code', ?, ?, 0, 1, 0)`,
          newId(),
          OWNER_ORG_ID,
          n,
          `${fillerPrefix}-${i}`,
          m.id,
          `${fillerPrefix}_ref_${i}`,
        );
      }
    });

    const liveOnMachine = async () =>
      (
        await sqlOf<{ c: number }>(
          "select count(*) as c from agents where machine_id = ? and live = 1 and org_id = ?",
          m.id,
          OWNER_ORG_ID,
        )
      )[0]?.c ?? 0;

    try {
      expect(await liveOnMachine()).toBe(LIMITS.maxAgentsPerMachine);

      // 1. A brand-new session (no replaces) at 200 live is refused.
      const extraId = id("u");
      d.send(up(extraId, uniq("extra"), uniq("Extra"), n));
      const extraErr = await waitFor(d, "error");
      expect(extraErr.id).toBe(extraId);
      expect(extraErr.code).toBe("rate_limited");

      // 2. An unverified replaces (wrong kind) at 200 live is also refused.
      const badKindId = id("u");
      d.send({
        ...up(badKindId, uniq("bad-kind"), roleName, n),
        kind: "codex",
        replaces: holderRef,
      } as ClientFrame);
      const badKindErr = await waitFor(d, "error");
      expect(badKindErr.id).toBe(badKindId);
      expect(badKindErr.code).toBe("rate_limited");

      // 3. Verified live-to-live Claude /clear succeeds with zero additional slots.
      const clearedRef = uniq("cap-clear");
      d.send({
        ...plainUp(id("u"), clearedRef, roleName, n),
        kind: "claude-code",
        replaces: holderRef,
      } as ClientFrame);
      const ok = await waitFor(d, "agent_ok");
      expect(ok.bus_name).toBe(roleName);
      expect(await agentIdOf(clearedRef)).toBe(holderId);
      expect(await agentIdOf(holderRef)).toBe("");
      expect(await roleOf(n, roleName)).toEqual([{ ref: clearedRef }]);
      expect(await liveOnMachine()).toBe(LIMITS.maxAgentsPerMachine);

      // 4. Away-to-live replacement STILL needs capacity: close ONLY the holder
      // (via agent_down so the 199 seeded live agents stay live), fill the
      // freed slot back to 200 live, and verify replaces is refused without mutating the away row.
      d.send({
        v: 1,
        id: id("dn"),
        type: "agent_down",
        agent_ref: clearedRef,
      } as ClientFrame);
      await eventually(async () => {
        const r = await sqlOf<{ live: number }>(
          "select live from agents where native_ref = ? order by rowid desc limit 1",
          clearedRef,
        );
        expect(r[0]?.live).toBe(0);
      });
      const fillerRef = `${fillerPrefix}_ref_extra`;
      await inHub((_, s) => {
        s.storage.sql.exec(
          `insert into agents (id, org_id, namespace, name, kind, machine_id, native_ref, global, live, updated_at)
           values (?, ?, ?, ?, 'claude-code', ?, ?, 0, 1, 0)`,
          newId(),
          OWNER_ORG_ID,
          n,
          `${fillerPrefix}-extra`,
          m.id,
          fillerRef,
        );
      });
      expect(await liveOnMachine()).toBe(LIMITS.maxAgentsPerMachine);

      const awayClearId = id("u");
      const awayClearRef = uniq("cap-away-clear");
      d.send({
        ...plainUp(awayClearId, awayClearRef, roleName, n),
        kind: "claude-code",
        replaces: clearedRef,
      } as ClientFrame);
      const awayErr = await waitFor(d, "error");
      expect(awayErr.id).toBe(awayClearId);
      expect(awayErr.code).toBe("rate_limited");
      // Away row must remain intact and unmutated on refusal.
      expect(await agentIdOf(clearedRef)).toBe(holderId);
      expect(await agentIdOf(awayClearRef)).toBe("");
      expect(await roleOf(n, roleName)).toEqual([{ ref: clearedRef }]);
    } finally {
      await inHub((_, s) => {
        s.storage.sql.exec(
          "delete from agents where machine_id = ? and native_ref like ?",
          m.id,
          `${fillerPrefix}_ref_%`,
        );
      });
      d.close();
    }
  });
});
