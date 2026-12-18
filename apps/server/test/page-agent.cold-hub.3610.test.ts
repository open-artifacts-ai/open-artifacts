// #3610: a page's agent must not vanish because its owner's hub was cold. The
// first lookup of a sleeping hub can miss its bound (it wakes the hub); the
// composer then showed no "Notifying" chip, and a cold first note notified
// nobody. A miss is asked once more; a gone agent is still none.
import { env } from "cloudflare:workers";
import { type BusNotice, type Member, newId } from "@oa/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Env } from "../src/env.js";
import type { AgentAttr } from "../src/services/agent-usage.js";
import { publish } from "../src/services/artifacts.js";
import {
  installDelivery,
  type NoticeDelivery,
} from "../src/services/bus-delivery.js";
import { addThread, pageAgentFor } from "../src/services/comments.js";
import { getUser } from "../src/services/users.js";
import { connectedMachine, FakeHubs } from "./comment-hub.js";
import { login } from "./helpers.js";

const E = env as unknown as Env;
const tag = newId().slice(0, 6).toLowerCase();

class FakeBus implements NoticeDelivery {
  sent: { userId: string; notice: BusNotice }[] = [];
  async deliver(_e: Env, userId: string, notice: BusNotice) {
    this.sent.push({ userId, notice });
    return "delivered" as const;
  }
}
const bus = new FakeBus();
let prev: NoticeDelivery;
beforeAll(() => {
  prev = installDelivery(bus);
});
afterAll(() => installDelivery(prev));
beforeEach(() => {
  bus.sent = [];
});

let owner: { userId: string; member: Member };
beforeAll(async () => {
  const l = await login(`cold-owner-${tag}@x.com`, "member");
  owner = { userId: l.userId, member: (await getUser(E, l.userId)) as Member };
  await connectedMachine(E.DB, owner.userId);
});

const IDN = `id-cold-${tag}`;
const attr = (identityId: string): AgentAttr => ({
  name: "Design",
  version: null,
  identity: { identityId, namespace: "ns-c", name: "Design", kind: "claude" },
});
async function scene(identityId = IDN) {
  const a = await publish(
    E,
    owner.member,
    {
      title: "doc",
      format: "html",
      content: "<p>x</p>",
      comments: "everyone",
    } as never,
    attr(identityId),
    undefined,
    "create",
  );
  const hubs = new FakeHubs();
  hubs.set({
    identityId: IDN,
    namespace: "ns-c",
    name: "Design",
    owner: owner.userId,
  });
  return { art: { id: a.id, currentVersion: 1 }, hubs };
}
const NOTE = { kind: "note" } as const;

describe("#3610 a cold hub", () => {
  it("GET R.artifact's pageAgent: a first faces lookup that misses its bound is asked once more", async () => {
    const { art, hubs } = await scene();
    hubs.coldNames = 1;
    const p = await pageAgentFor(hubs.env(), art, owner.userId);
    expect(p?.name).toBe("Design");
    expect(hubs.asked.filter((x) => x === "namesOf")).toHaveLength(2);
  });

  it("and a first snapshot that misses its bound", async () => {
    const { art, hubs } = await scene();
    hubs.coldSnapshots = 1;
    expect((await pageAgentFor(hubs.env(), art, owner.userId))?.name).toBe(
      "Design",
    );
  });

  it("the first note on a cold page still notifies the page agent, and the answer shows it", async () => {
    const { art, hubs } = await scene();
    hubs.coldNames = 1;
    const t = await addThread(
      hubs.env(),
      { ...art, format: "html" } as never,
      { kind: "user", id: owner.userId, typed: true },
      { userId: owner.userId, short: null, owner: true },
      { anchor: NOTE, body: "first" },
    );
    expect(t.agents?.map((a) => a.name)).toEqual(["Design"]);
    expect(t.comments[0]?.mentions?.map((m) => m.delivery)).toEqual([
      "delivered",
    ]);
    expect(bus.sent.map((s) => s.notice.to.name)).toEqual(["Design"]);
  });

  it("a gone agent is still none, asked at most twice", async () => {
    const { art, hubs } = await scene(`id-gone-${tag}`);
    expect(await pageAgentFor(hubs.env(), art, owner.userId)).toBeNull();
    expect(hubs.asked.filter((x) => x === "namesOf")).toHaveLength(2);
  });
});
