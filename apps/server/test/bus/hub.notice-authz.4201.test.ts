// #4201 (P0): a queued comment or ask-answer notice in BusHub must NOT be
// replayed on alarm sweep or daemon reconnect after the agent's owner loses
// comments.read (e.g. downgraded to Viewer) or comments are turned off on the
// artifact. Unauthorized queued notices are dropped/deleted instead of sent.
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { BUS_CAPS, type ServerFrame } from "@oa/bus-protocol";
import { type BusNotice, NOTICE_SENDER, newId, R } from "@oa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { BusHub } from "../../src/bus/hub.js";
import { publish } from "../../src/services/artifacts.js";
import { getUser } from "../../src/services/users.js";
import { api } from "../helpers.js";
import {
  type Daemon,
  daemon,
  e,
  framesSeen,
  hubOf,
  machine,
  member,
  ns,
  hello as plainHello,
  up,
  waitFor,
} from "./helpers.js";
import { eventually } from "./helpers.ts";

const app = createApp();

const CAPS = [BUS_CAPS.follow, BUS_CAPS.noticeMeta, BUS_CAPS.noticeAck];
const hello = (hid: string) => ({ ...plainHello(hid), caps: CAPS }) as never;

type Deliver = Extract<ServerFrame, { type: "deliver" }>;
const delivers = (d: Daemon): Deliver[] =>
  framesSeen(d).filter((f): f is Deliver => f.type === "deliver");

let seq = 0;
const id = (t: string) => `${t}${++seq}`;
const uniq = (t: string) => `${t}-${++seq}x${Date.now() % 1e8}`;
const baseClock = () => Date.now() + 3_600_000 + ++seq * 1000;

const inHub = async <R>(
  userId: string,
  fn: (i: BusHub, s: DurableObjectState) => R,
) => runInDurableObject(await hubOf(userId), fn);
const setClock = (userId: string, ms: number | null) =>
  inHub(userId, (i) => BusHub.setTestClock(i, ms));
const runAlarm = async (userId: string) =>
  runDurableObjectAlarm(await hubOf(userId));
const waiting = (userId: string) =>
  inHub(
    userId,
    (_, s) =>
      s.storage.sql.exec("select count(*) as n from notices").one().n as number,
  );

const clocked = new Set<string>();
afterEach(async () => {
  for (const u of clocked) await setClock(u, null);
  clocked.clear();
});

async function settled(d: Daemon, from: string): Promise<void> {
  const fid = id("l");
  d.send({ v: 1, id: fid, type: "list", from_ref: from });
  for (;;) {
    const f = await d.next();
    if (f.type === "roster" && f.id === fid) return;
  }
}

async function goOffline(
  d: Daemon,
  machineId: string,
  userId: string,
): Promise<void> {
  d.close();
  await d.closed;
  await eventually(
    async () =>
      expect(
        await inHub(
          userId,
          (_, s) =>
            s.storage.sql
              .exec(
                "select disconnected_at as t from machines where id = ?",
                machineId,
              )
              .one().t,
        ),
      ).not.toBeNull(),
    { timeout: 10_000 },
  );
}

async function connectAgent(
  token: string,
  namespace: string,
  ref: string,
  name: string,
) {
  const d = await daemon(token);
  d.send(hello(id("h")));
  await waitFor(d, "hello_ok");
  d.send(up(id("u"), ref, name, namespace));
  const ok = await waitFor(d, "agent_ok");
  return { d, name: ok.bus_name };
}

describe("BusHub queued comment/ask notice replay authz (#4201)", () => {
  it("drops a queued ask_answered notice on reconnect after the recipient is downgraded from Commenter to Viewer", async () => {
    const owner = await member("member");
    const recipient = await member("member");
    const ownerUser = await getUser(e, owner.userId);
    const recipientUser = await getUser(e, recipient.userId);
    if (!ownerUser || !recipientUser) throw new Error("missing users");

    const { id: artifactId } = await publish(
      e,
      ownerUser,
      {
        title: "Private Spec",
        format: "html",
        content: "<p>hello</p>",
        visibility: "private",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    expect(
      (
        await api(app, R.shares(artifactId), owner.cookie, {
          method: "PUT",
          body: { email: recipientUser.email, role: "commenter" },
        })
      ).status,
    ).toBe(200);

    const mach = await machine("Laptop", recipient.userId);
    const namespace = ns("authz");
    const ref = id("ref");
    const t0 = baseClock();
    clocked.add(recipient.userId);
    await setClock(recipient.userId, t0);

    const first = await connectAgent(mach.token, namespace, ref, uniq("asker"));
    await goOffline(first.d, mach.id, recipient.userId);

    const hub = await hubOf(recipient.userId);
    const secretAnswer = "TOP-SECRET-WRITTEN-ANSWER-4201";
    const notice: BusNotice = {
      id: newId(),
      kind: "ask_answered",
      from: NOTICE_SENDER,
      artifactId,
      version: 1,
      url: `https://app.test/a/${artifactId}`,
      to: { namespace, name: first.name },
      text: `Open Artifacts: your ask was answered: "${secretAnswer}"`,
      coalesceKey: `${artifactId}:c1:answered`,
      threadId: "t1",
      commentId: "c1",
    };
    expect(await hub.deliverNotice(notice)).toBe("held");
    expect(await waiting(recipient.userId)).toBe(1);

    // Downgrade the recipient from Commenter to Viewer BEFORE their daemon reconnects.
    expect(
      (
        await api(app, R.shares(artifactId), owner.cookie, {
          method: "PUT",
          body: { email: recipientUser.email, role: "viewer" },
        })
      ).status,
    ).toBe(200);

    // Reconnect: the queued ask_answered notice MUST be dropped, never sent.
    const second = await connectAgent(mach.token, namespace, ref, first.name);
    await settled(second.d, ref);
    expect(delivers(second.d)).toEqual([]);
    expect(second.d.raw.join("\n")).not.toContain(secretAnswer);
    expect(await waiting(recipient.userId)).toBe(0);
  });

  it("drops a delayed (notBefore) ask_answered notice on alarm sweep after downgrade to Viewer or comments off, while delivering when authorized", async () => {
    const owner = await member("member");
    const recipient = await member("member");
    const ownerUser = await getUser(e, owner.userId);
    const recipientUser = await getUser(e, recipient.userId);
    if (!ownerUser || !recipientUser) throw new Error("missing users");

    const { id: artifactId } = await publish(
      e,
      ownerUser,
      {
        title: "Delayed Ask Page",
        format: "html",
        content: "<p>hello</p>",
        visibility: "private",
        comments: "everyone",
      } as never,
      null,
      undefined,
      "create",
    );
    expect(
      (
        await api(app, R.shares(artifactId), owner.cookie, {
          method: "PUT",
          body: { email: recipientUser.email, role: "commenter" },
        })
      ).status,
    ).toBe(200);

    const mach = await machine("Workstation", recipient.userId);
    const namespace = ns("sweep");
    const ref = id("ref");
    const t0 = baseClock();
    clocked.add(recipient.userId);
    await setClock(recipient.userId, t0);

    const conn = await connectAgent(
      mach.token,
      namespace,
      ref,
      uniq("sweeper"),
    );
    const hub = await hubOf(recipient.userId);

    // 1. Authorized delayed ask_answered IS delivered when alarm fires.
    const okText = "AUTHORIZED-ANSWER-4201";
    expect(
      await hub.deliverNotice({
        id: newId(),
        kind: "ask_answered",
        from: NOTICE_SENDER,
        artifactId,
        version: 1,
        url: `https://app.test/a/${artifactId}`,
        to: { namespace, name: conn.name },
        text: okText,
        coalesceKey: `${artifactId}:c-ok:answered`,
        notBefore: t0 + 10_000,
        threadId: "t1",
        commentId: "c-ok",
      }),
    ).toBe("held");
    await setClock(recipient.userId, t0 + 11_000);
    await runAlarm(recipient.userId);
    const okFrame = await waitFor(conn.d, "deliver");
    expect(okFrame.body).toBe(okText);

    // 2. Delayed ask_answered queued while Commenter, then comments turned OFF before due -> dropped!
    const offSecret = "COMMENTS-OFF-SECRET-4201";
    expect(
      await hub.deliverNotice({
        id: newId(),
        kind: "ask_answered",
        from: NOTICE_SENDER,
        artifactId,
        version: 1,
        url: `https://app.test/a/${artifactId}`,
        to: { namespace, name: conn.name },
        text: offSecret,
        coalesceKey: `${artifactId}:c-off:answered`,
        notBefore: t0 + 20_000,
        threadId: "t2",
        commentId: "c-off",
      }),
    ).toBe("held");
    expect(
      (
        await api(app, R.artifact(artifactId), owner.cookie, {
          method: "PATCH",
          body: { comments: "off" },
        })
      ).status,
    ).toBe(200);
    await setClock(recipient.userId, t0 + 21_000);
    await runAlarm(recipient.userId);
    await settled(conn.d, ref);
    expect(conn.d.raw.join("\n")).not.toContain(offSecret);
    expect(await waiting(recipient.userId)).toBe(0);

    // 3. Re-enable comments, queue delayed ask_answered, downgrade to Viewer before due -> dropped!
    expect(
      (
        await api(app, R.artifact(artifactId), owner.cookie, {
          method: "PATCH",
          body: { comments: "everyone" },
        })
      ).status,
    ).toBe(200);
    const viewerSecret = "VIEWER-DOWNGRADE-SECRET-4201";
    expect(
      await hub.deliverNotice({
        id: newId(),
        kind: "ask_answered",
        from: NOTICE_SENDER,
        artifactId,
        version: 1,
        url: `https://app.test/a/${artifactId}`,
        to: { namespace, name: conn.name },
        text: viewerSecret,
        coalesceKey: `${artifactId}:c-vw:answered`,
        notBefore: t0 + 30_000,
        threadId: "t3",
        commentId: "c-vw",
      }),
    ).toBe("held");
    expect(
      (
        await api(app, R.shares(artifactId), owner.cookie, {
          method: "PUT",
          body: { email: recipientUser.email, role: "viewer" },
        })
      ).status,
    ).toBe(200);
    await setClock(recipient.userId, t0 + 31_000);
    await runAlarm(recipient.userId);
    await settled(conn.d, ref);
    expect(conn.d.raw.join("\n")).not.toContain(viewerSecret);
    expect(await waiting(recipient.userId)).toBe(0);
  });
});
