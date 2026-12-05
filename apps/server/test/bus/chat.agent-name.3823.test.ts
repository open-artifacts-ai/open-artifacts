import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env.js";
import { publish } from "../../src/services/artifacts.js";
import { listChat } from "../../src/services/chat.js";
import { getUser } from "../../src/services/users.js";
import { e, machine, member } from "./helpers.js";

// #3823 review: the stopped notice's name for a publisher-only page, and a
// slow hub lookup that must not overwrite a newer pick's cached name.

type Target = {
  namespace: string;
  name: string;
  identityId: string;
  answering: boolean;
} | null;

/** An env whose hub answers chatTarget with whatever `target` returns. */
const withHub = (target: (ref: string) => Promise<Target>) =>
  ({
    ...e,
    BUS_HUB: {
      idFromName: (n: string) => n,
      get: () => ({ chatTarget: target }),
    },
  }) as unknown as Env;

async function page(publisherName: string | null) {
  const m = await member();
  const user = await getUser(e, m.userId);
  if (!user) throw new Error("no user");
  const { id } = await publish(
    e,
    user as never,
    { title: "p", format: "markdown", content: "# x", comments: true } as never,
    null,
    undefined,
    "create",
  );
  if (publisherName)
    await e.DB.prepare(
      "update versions set agent_identity = ? where artifact_id = ? and version = 1",
    )
      .bind(
        JSON.stringify({
          identityId: "id-coach-a",
          namespace: "ns",
          name: publisherName,
          kind: "claude-code",
        }),
        id,
      )
      .run();
  return { ...m, id };
}
const chatOf = (id: string) => ({ id, chat: null, comments: 1 });
const nameOf = async (id: string) =>
  (
    await e.DB.prepare(
      "select chat_agent as ref, chat_agent_name as name from artifacts where id = ?",
    )
      .bind(id)
      .first<{ ref: string | null; name: string | null }>()
  )?.name;

describe("chat agent name (#3823)", () => {
  it("names the verified publisher with no explicit binding and no earlier chat read", async () => {
    const p = await page("Coach A");
    // The machine never connected, so the hub is not even asked.
    const env = withHub(() => Promise.reject(new Error("not asked")));
    expect(await listChat(env, chatOf(p.id))).toMatchObject({
      agent: "Coach A",
      answering: false,
    });
    // A connected machine whose hub no longer knows the agent: still named.
    const mach = await machine("m", p.userId);
    await e.DB.prepare("update bus_machines set last_used_at = ? where id = ?")
      .bind(Date.now(), mach.id)
      .run();
    expect(
      await listChat(
        withHub(async () => null),
        chatOf(p.id),
      ),
    ).toMatchObject({ agent: "Coach A", answering: false });
  });

  it("keeps a never-bound page with no publisher at no agent", async () => {
    const p = await page(null);
    const env = withHub(() => Promise.reject(new Error("not asked")));
    expect(await listChat(env, chatOf(p.id))).toMatchObject({
      agent: null,
      answering: false,
    });
  });

  it("a held lookup for the old binding does not overwrite a newer pick's name", async () => {
    const p = await page(null);
    const mach = await machine("m", p.userId);
    await e.DB.prepare("update bus_machines set last_used_at = ? where id = ?")
      .bind(Date.now(), mach.id)
      .run();
    await e.DB.prepare("update artifacts set chat_agent = 'A' where id = ?")
      .bind(p.id)
      .run();
    let release: (t: Target) => void = () => {};
    let asked: () => void = () => {};
    const reached = new Promise<void>((r) => {
      asked = r;
    });
    const held = new Promise<Target>((r) => {
      release = r;
    });
    const env = withHub(() => {
      asked();
      return held;
    });
    const read = listChat(env, chatOf(p.id));
    await reached;
    await e.DB.prepare(
      "update artifacts set chat_agent = 'B', chat_agent_name = 'Agent B' where id = ?",
    )
      .bind(p.id)
      .run();
    release({
      namespace: "ns",
      name: "Agent A",
      identityId: "A",
      answering: true,
    });
    await read;
    expect(await nameOf(p.id)).toBe("Agent B");
    // An offline read now answers for B.
    expect(
      await listChat(
        withHub(async () => null),
        chatOf(p.id),
      ),
    ).toMatchObject({ agent: "Agent B", answering: false });
  });
});
