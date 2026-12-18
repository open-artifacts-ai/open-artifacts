import { env } from "cloudflare:workers";
import { type AuditEvent, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { addThread } from "../src/services/comments.js";
import { insertFolder } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #1499 review block 3, finding 2: the audit list never carries words from a
// sealed page (memory, #1218), as it never names its title.

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const WORDS = `Secret option ${tag}`;

let admin: { cookie: string; userId: string };
let maker: { cookie: string; userId: string };

async function approvedAsk(inSealed: boolean) {
  const r = await api(app, R.artifacts, maker.cookie, {
    method: "POST",
    body: { title: `Ask page ${tag}`, format: "markdown", content: "# hi" },
  });
  const id = ((await r.json()) as { id: string }).id;
  if (inSealed) {
    const folder = await insertFolder({
      spaceId: maker.userId,
      createdBy: maker.userId,
      kind: "sealed",
      name: `mem-${newId()}`,
    });
    await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
      .bind(folder, id)
      .run();
  }
  const thread = await addThread(
    env,
    { id, format: "markdown", currentVersion: 1 } as never,
    { kind: "user", id: maker.userId, agent: null, typed: true } as never,
    { userId: maker.userId, short: null, moderator: true },
    {
      anchor: { kind: "note" } as never,
      body: "Which way?",
      ask: {
        question: "Which way?",
        options: [
          // An action on any option makes the decision audited.
          { id: "a", label: "Go ahead", action: "share" as const },
          { id: "b", label: WORDS },
        ] as never,
        to: [{ key: maker.userId }],
      },
    },
    { moderator: true },
  );
  const commentId = thread.comments[0]?.id as string;
  const ans = await api(
    app,
    R.commentAnswer(id, thread.id, commentId),
    maker.cookie,
    { method: "POST", body: { optionId: "b" } },
  );
  expect(ans.status).toBe(200);
  return id;
}

const auditOf = async (id: string) => {
  const r = await api(
    app,
    `${R.audit}?target=artifact:${id}&category=agents&limit=10`,
    admin.cookie,
  );
  expect(r.status).toBe(200);
  return (await r.json()) as { items: AuditEvent[] };
};

beforeAll(async () => {
  admin = await login(`as-admin-${tag}@a.com`, "owner");
  maker = await login(`as-maker-${tag}@a.com`, "member");
});

describe("audit: an ask approved on a sealed page", () => {
  it("control: on an ordinary page the admin reads the option label", async () => {
    const b = await auditOf(await approvedAsk(false));
    const row = b.items.find((x) => x.action === "ask.approve");
    expect(row?.display?.refs?.optionLabel).toBe(WORDS);
  });

  it("on a sealed page the admin's list has no row at all, so no label, title or action", async () => {
    const id = await approvedAsk(true);
    const b = await auditOf(id);
    // The stricter side (Leo's pick): the audit log shows nothing about Memory.
    expect(b.items).toEqual([]);
    expect(JSON.stringify(b)).not.toContain(WORDS);
    expect(JSON.stringify(b)).not.toContain(`Ask page ${tag}`);
  });
});
