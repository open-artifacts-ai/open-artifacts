// #3424: a role holder's same-machine /clear (`agent_up` with `replaces`)
// re-keys the holder's row so its role(s), name, and mail stay on the
// continuing session — no `<name>-2`, no handover card. Any move to another
// session, another machine, another harness/scope/chosen name, or a gone/
// expired row still goes through #3132's handover consent flow.
import { runInDurableObject } from "cloudflare:test";
import {
  BUS_CAPS,
  type ClientFrame,
  MAILBOX_RETAIN_MS,
  type ServerFrame,
} from "@oa/bus-protocol";
import { type BusNotice, NOTICE_SENDER, newId } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { BusHub } from "../../src/bus/hub.js";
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
});
