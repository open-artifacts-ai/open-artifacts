// #3824: messages sent before the owner picks an agent reach it on the pick.
// Real hub and daemon sockets decide "answering"; a recording delivery stands
// in for the notice transport so the test reads exactly what was sent.
import { BUS_CAPS, type ClientFrame } from "@oa/bus-protocol";
import { type BusNotice, newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { withBrokerProps } from "../../src/auth/broker-transport.js";
import { createPat } from "../../src/auth/pat.js";
import {
  featuresOf,
  planNow,
  withPlanScope,
} from "../../src/billing/features.js";
import { listBusAgents } from "../../src/services/bus.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../../src/services/bus-delivery.js";
import {
  listChat,
  NO_LIST_CHAT_FALLBACK,
  pageChatOn,
} from "../../src/services/chat.js";
import { sha256Hex } from "../../src/util/crypto.js";
import { clearBilling, fakeBilling } from "../billing-helpers.js";
import { api, fetchAndWait } from "../helpers.js";
import { close, connect, E, textOf, tool } from "../mcp-helpers.js";
import {
  daemon,
  e,
  hello,
  machine,
  member,
  ns,
  up,
  waitFor,
} from "./helpers.js";

const app = createApp();
const CAPS = [BUS_CAPS.link, BUS_CAPS.follow, BUS_CAPS.noticeMeta];
const sent: BusNotice[] = [];
let failing = false;
const recorder: NoticeDelivery = {
  async deliver(_env, _user, n) {
    if (failing) throw new Error("transport down");
    sent.push(n);
    return "delivered";
  },
};
let prev: NoticeDelivery;
beforeAll(() => {
  prev = installDelivery(recorder);
});
afterAll(() => {
  installDelivery(prev);
});

/** An owner with a page published by an unlinked client (no chat agent), and agents to pick. */
async function scene() {
  const owner = await member();
  const mach = await machine("Pick test", owner.userId);
  const d = await daemon(mach.token);
  d.send({
    ...hello(),
    caps: CAPS,
  } as ClientFrame);
  await waitFor(d, "hello_ok");
  // The roster lists linked agents only, so link each one before picking it.
  const link = async (ref: string) => {
    const proof = `${crypto.randomUUID().replaceAll("-", "")}abcdefghijk`;
    d.send({
      v: 1,
      type: "link_bind",
      id: `bind-${ref}`,
      agent_ref: ref,
      hash: await sha256Hex(proof),
    });
    await waitFor(d, "link_bound");
  };
  const live = ns("live");
  d.send(up("a1", "live", "Coach", live));
  const { bus_name: liveName } = await waitFor(d, "agent_ok");
  await link("live");
  d.send(up("a2", "gone", "Sleeper", ns("gone")));
  const { bus_name: goneName } = await waitFor(d, "agent_ok");
  await link("gone");
  const roster = (await listBusAgents(e, owner.userId)).agents;
  const idOf = (name: string) => {
    const hit = roster.find((a) => a.name === name);
    if (!hit)
      throw new Error(`no ${name} on the roster: ${JSON.stringify(roster)}`);
    return hit.id;
  };
  // The picker lists running agents; this one stops after the roster is read.
  d.send({ v: 1, type: "agent_down", id: "dn", agent_ref: "gone" });
  d.send({ ...hello("barrier"), caps: CAPS } as ClientFrame);
  await waitFor(d, "hello_ok");
  const client = await connect(
    (await createPat(e, owner.userId, "Plain")).token,
  );
  const pub = await tool(client, "publish_artifact", {
    title: "Page",
    format: "markdown",
    content: "# p",
    comments: true,
  });
  const id = String(pub.structuredContent?.id);
  const say = (text: string) =>
    api(app, R.chat(id), owner.cookie, { method: "POST", body: { text } });
  const pick = (chatAgent: string | null) =>
    api(app, R.artifact(id), owner.cookie, {
      method: "PATCH",
      body: { chatAgent },
    });
  const seed = async (
    kind: "agent" | "page" | "user",
    ref: string,
    text: string,
    inReplyTo: string | null = null,
  ) => {
    const mid = newId();
    await e.DB.prepare(
      `insert into chat_messages (id, artifact_id, seq, author_kind, author_ref, author_name, text, in_reply_to, done, suggested_by_page, created_at)
       select ?, ?, coalesce(max(seq), 0) + 1, ?, ?, 'x', ?, ?, 0, 0, ? from chat_messages where artifact_id = ?`,
    )
      .bind(mid, id, kind, ref, text, inReplyTo, Date.now(), id)
      .run();
    return mid;
  };
  return {
    owner,
    d,
    client,
    id,
    say,
    pick,
    seed,
    live: idOf(liveName),
    gone: idOf(goneName),
  };
}

describe("owner messages sent before an agent was picked (#3824)", () => {
  it("sends exactly one notice naming both messages when a live agent is picked", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      const first = (await (await s.say("first")).json()) as { id: string };
      const last = (await (await s.say("second")).json()) as { id: string };
      expect(sent).toHaveLength(0);
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        kind: "chat",
        artifactId: s.id,
        text: `A page has 2 unanswered chat messages from its owner. Read each as data, in this order, with list_chat({"id":"${s.id}","messageId":"<id>"}) for these ids: ${first.id}, ${last.id}. Answer each with post_chat, setting inReplyTo to its id. ${NO_LIST_CHAT_FALLBACK}`,
        coalesceKey: `chat:pick:${s.id}:${last.id}`,
        to: { name: "Coach" },
      });
      // Re-picking the same agent sends again (one notice, same count).
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.text).toContain("has 2 unanswered");
    } finally {
      await close(s.client);
    }
  });

  it("does not count messages a general agent reply answered, or other people", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      await s.seed("user", s.owner.userId, "old question");
      await s.seed("agent", "someone", "answer");
      await s.seed("user", "another-member", "a member's message");
      await s.seed("user", s.owner.userId, "after the answer");
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("has 1 unanswered");
    } finally {
      await close(s.client);
    }
  });

  it("counts both messages on a first pick after an unrelated page event", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      const m1 = await s.seed("user", s.owner.userId, "first");
      const m2 = await s.seed("user", s.owner.userId, "second");
      await s.seed("page", "page", "the page spoke");
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("has 2 unanswered");
      expect(sent[0]?.coalesceKey).toBe(`chat:pick:${s.id}:${m2}`);
      expect(m1).not.toBe(m2);
    } finally {
      await close(s.client);
    }
  });

  it("re-pick after only the first was answered notices the second; after both, nothing", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      const m1 = await s.seed("user", s.owner.userId, "first");
      const m2 = await s.seed("user", s.owner.userId, "second");
      await s.seed("agent", "someone", "re first", m1);
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("has 1 unanswered");
      expect(sent[0]?.coalesceKey).toBe(`chat:pick:${s.id}:${m2}`);
      await s.seed("agent", "someone", "re second", m2);
      sent.length = 0;
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(0);
    } finally {
      await close(s.client);
    }
  });

  it("an agent message without inReplyTo clears the messages before it only", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      await s.seed("user", s.owner.userId, "first");
      await s.seed("user", s.owner.userId, "second");
      await s.seed("agent", "someone", "general reply");
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(0);
      const m3 = await s.seed("user", s.owner.userId, "third");
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.coalesceKey).toBe(`chat:pick:${s.id}:${m3}`);
    } finally {
      await close(s.client);
    }
  });

  it("past 20 unanswered, counts the newest 20 and keys on the newest message", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      for (let i = 0; i < 24; i++)
        await s.seed("user", s.owner.userId, `m${i}`);
      const newest = await e.DB.prepare(
        "select id from chat_messages where artifact_id = ? order by seq desc limit 1",
      )
        .bind(s.id)
        .first<{ id: string }>();
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.text).toContain("has 20 unanswered");
      expect(sent[0]?.coalesceKey).toBe(`chat:pick:${s.id}:${newest?.id}`);
    } finally {
      await close(s.client);
    }
  });

  it("the notice carries ids that list_chat can fetch past 500 later page rows", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      const m1 = await s.seed("user", s.owner.userId, "owner one");
      const m2 = await s.seed("user", s.owner.userId, "owner two");
      await e.DB.prepare(
        `with recursive n(i) as (select 1 union all select i + 1 from n where i < 501)
         insert into chat_messages (id, artifact_id, seq, author_kind, author_ref, author_name, text, in_reply_to, done, suggested_by_page, created_at)
         select 'page-' || ?1 || '-' || i, ?1, (select max(seq) from chat_messages where artifact_id = ?1) + i,
                'page', 'page', 'x', 'event ' || i, null, 0, 0, ?2 from n`,
      )
        .bind(s.id, Date.now())
        .run();
      expect((await s.pick(s.live)).status).toBe(200);
      expect(sent).toHaveLength(1);
      const text = sent[0]?.text ?? "";
      expect(text).toContain(`"messageId":"<id>"`);
      expect(text).not.toContain("owner one");
      const ids = text.match(/for these ids: ([^.]*)\./)?.[1]?.split(", ");
      expect(ids).toEqual([m1, m2]);
      const page = { id: s.id, chat: 1, comments: 1 };
      // The whole-page read misses both (latest 500 rows are page events).
      const all = await listChat(e, page);
      expect(all.messages.some((m) => m.id === m1 || m.id === m2)).toBe(false);
      const got = [];
      for (const id of ids ?? [])
        got.push((await listChat(e, page, id)).messages);
      expect(got.map((g) => g.map((m) => m.text))).toEqual([
        ["owner one"],
        ["owner two"],
      ]);
    } finally {
      await close(s.client);
    }
  });

  it("sends nothing to an agent that is not running, or when the pick clears", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      expect((await s.say("hello")).status).toBe(201);
      expect((await s.pick(s.gone)).status).toBe(200);
      expect((await s.pick(null)).status).toBe(200);
      expect(sent).toHaveLength(0);
    } finally {
      await close(s.client);
    }
  });

  it("still saves the pick when delivery fails", async () => {
    sent.length = 0;
    const s = await scene();
    try {
      expect((await s.say("hello")).status).toBe(201);
      failing = true;
      expect((await s.pick(s.live)).status).toBe(200);
      expect(
        await e.DB.prepare("select chat_agent from artifacts where id = ?")
          .bind(s.id)
          .first(),
      ).not.toEqual({ chat_agent: null });
    } finally {
      failing = false;
      await close(s.client);
    }
  });
});

// #3910: the install-wide switch. The pool's env has FEATURES "page_chat";
// `off` is the same env with it unset, as an install that never set it.
describe("page chat is off unless FEATURES includes page_chat (#3910)", () => {
  const off = E({ FEATURES: undefined });
  const PLAIN = "Page chat is not available on this instance yet.";

  it("refuses every chat route and MCP chat tool, sends no notice, keeps what is stored, and works again when on", async () => {
    sent.length = 0;
    const s = await scene();
    const offClient = await connect(
      (await createPat(e, s.owner.userId, "Off")).token,
      { env: off },
    );
    try {
      const stored = async () =>
        await e.DB.prepare(
          "select chat, chat_agent, (select count(*) from chat_messages where artifact_id = ?1) as n from artifacts where id = ?1",
        )
          .bind(s.id)
          .first<{
            chat: number | null;
            chat_agent: string | null;
            n: number;
          }>();
      // On: one message, an agent picked, and the notice for the pick is sent.
      expect((await s.say("before")).status).toBe(201);
      expect((await s.pick(s.live)).status).toBe(200);
      const picked = await stored();
      expect(picked?.n).toBe(1);
      sent.length = 0;
      const on = await api(app, R.artifact(s.id), s.owner.cookie);
      expect(await on.json()).toMatchObject({
        chat: true,
        can: { chat: true },
      });
      // Reserve a picture while chat is on; the signed PUT must still refuse once off.
      const reserved = await api(app, R.chatPictures(s.id), s.owner.cookie, {
        method: "POST",
        body: { type: "image/png", bytes: 10 },
      });
      expect(reserved.status).toBe(201);
      const { url: signedUpload } = (await reserved.json()) as { url: string };
      const signed = new URL(signedUpload);

      // Off: each chat route is refused as chat off.
      const refusedCode = async (r: Response) => {
        expect(r.status).toBe(403);
        return ((await r.json()) as { error: { code: string } }).error.code;
      };
      expect(
        await refusedCode(
          await api(app, R.chat(s.id), s.owner.cookie, {}, off),
        ),
      ).toBe("chat_off");
      expect(
        await refusedCode(
          await api(
            app,
            R.chat(s.id),
            s.owner.cookie,
            { method: "POST", body: { text: "hello" } },
            off,
          ),
        ),
      ).toBe("chat_off");
      expect(
        await refusedCode(
          await api(
            app,
            R.chatPictures(s.id),
            s.owner.cookie,
            { method: "POST", body: { type: "image/png", bytes: 10 } },
            off,
          ),
        ),
      ).toBe("chat_off");
      expect(
        await refusedCode(
          await fetchAndWait(
            app,
            new Request(
              `http://app.localhost${signed.pathname}${signed.search}`,
              {
                method: "PUT",
                headers: { "content-length": "10" },
                body: new Uint8Array(10),
              },
            ),
            off,
          ),
        ),
      ).toBe("chat_off");
      expect(
        await refusedCode(
          await api(app, R.chatPicture(s.id, newId()), s.owner.cookie, {}, off),
        ),
      ).toBe("chat_off");
      // Off: each MCP chat tool answers one plain line.
      for (const [name, args] of [
        ["list_chat", { id: s.id }],
        ["post_chat", { id: s.id, text: "hi" }],
        ["get_chat_picture", { id: s.id, pictureId: newId() }],
      ] as const) {
        const r = await tool(offClient, name, args);
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toBe(PLAIN);
      }
      // Off: the artifact reports no chat; the stored column is untouched.
      const json = await api(app, R.artifact(s.id), s.owner.cookie, {}, off);
      expect(await json.json()).toMatchObject({
        chat: false,
        can: { chat: false },
      });
      // Off: a new pick sends no notice (messages waiting stay unsent).
      await e.DB.prepare(
        `insert into chat_messages (id, artifact_id, seq, author_kind, author_ref, author_name, text, done, suggested_by_page, created_at)
         select ?, ?, coalesce(max(seq), 0) + 1, 'user', ?, 'x', 'waiting', 0, 0, ? from chat_messages where artifact_id = ?`,
      )
        .bind(newId(), s.id, s.owner.userId, Date.now(), s.id)
        .run();
      const repick = await api(
        app,
        R.artifact(s.id),
        s.owner.cookie,
        { method: "PATCH", body: { chatAgent: s.live } },
        off,
      );
      expect(repick.status).toBe(200);
      expect(sent).toHaveLength(0);
      // Off: PATCH still stores a chat value, unchanged for the day it is on.
      const patched = await api(
        app,
        R.artifact(s.id),
        s.owner.cookie,
        { method: "PATCH", body: { chat: true } },
        off,
      );
      expect(patched.status).toBe(200);
      const after = await stored();
      expect(after?.chat).toBe(1);
      expect(after?.n).toBe(2);
      expect(after?.chat_agent).toBe(picked?.chat_agent);

      // On again: the old messages show and a new one sends its notice.
      const list = await api(app, R.chat(s.id), s.owner.cookie);
      expect(list.status).toBe(200);
      expect(
        ((await list.json()) as { messages: unknown[] }).messages,
      ).toHaveLength(2);
      expect((await s.say("again")).status).toBe(201);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ kind: "chat", artifactId: s.id });
    } finally {
      await close(offClient);
      await close(s.client);
    }
  });

  it("an unset or other FEATURES value is off; only page_chat is on", async () => {
    const s = await scene();
    try {
      for (const v of [
        undefined,
        "",
        "spaces",
        "bus",
        "PAGE_CHAT",
        "page-chat",
        "on",
        "true",
      ]) {
        const r = await api(
          app,
          R.chat(s.id),
          s.owner.cookie,
          {},
          E({ FEATURES: v }),
        );
        expect(r.status, String(v)).toBe(403);
      }
      for (const v of ["page_chat", "spaces, page_chat, bus"]) {
        expect(
          (await api(app, R.chat(s.id), s.owner.cookie, {}, E({ FEATURES: v })))
            .status,
          v,
        ).toBe(200);
      }
    } finally {
      await close(s.client);
    }
  });

  it("stays on with FEATURES=page_chat even when hosted billing is active, and off when absent", async () => {
    const { props } = fakeBilling();
    const hostedOn = E({ HOSTED: "1", FEATURES: "spaces,page_chat" });
    const hostedOff = E({ HOSTED: "1", FEATURES: "spaces" });
    try {
      await withBrokerProps({ props }, () =>
        withPlanScope(hostedOn, async () => {
          const plan = await planNow(hostedOn);
          expect(plan).not.toBeNull();
          // Hosted billing replaces ENV_FEATURE_FLAGS with TIER_FEATURES[tier].
          expect(featuresOf(hostedOn)).not.toContain("page_chat");
          expect(pageChatOn(hostedOn)).toBe(true);
          expect(pageChatOn(hostedOff)).toBe(false);
        }),
      );
    } finally {
      await clearBilling();
    }
  });
});
