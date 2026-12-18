import { env } from "cloudflare:workers";
import { type AuditEvent, newId, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { audit as auditRow, userActor } from "../src/services/audit.js";
import { purgeSealed } from "../src/services/members.js";
import { insertFolder } from "./folder-fixtures.js";
import { api, login } from "./helpers.js";

// #1499, Leo's open ask on Memory in the audit log, the stricter side: an audit
// admin sees NOTHING about a member's sealed folder or pages: no row for
// creating, renaming, trashing or sharing them, no title, no count. An
// ordinary private page still shows its title (#2458).

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();
const SEALED_TITLE = `Memory page ${tag}`;
const PRIVATE_TITLE = `Plain page ${tag}`;

let admin: { cookie: string; userId: string };
let maker: { cookie: string; userId: string };
let sealedPage: string;
let plainPage: string;

const page = async (title: string) => {
  const r = await api(app, R.artifacts, maker.cookie, {
    method: "POST",
    body: { title, format: "markdown", content: "# hi" },
  });
  return ((await r.json()) as { id: string }).id;
};

type Page = { items: AuditEvent[]; total?: number };
const auditPage = async (query = ""): Promise<Page> => {
  const r = await api(app, `${R.audit}?limit=100${query}`, admin.cookie);
  expect(r.status).toBe(200);
  return (await r.json()) as Page;
};

beforeAll(async () => {
  admin = await login(`an-admin-${tag}@a.com`, "owner");
  maker = await login(`an-maker-${tag}@a.com`, "member");
  plainPage = await page(PRIVATE_TITLE);
  sealedPage = await page(SEALED_TITLE);
  // One audited event of each kind on both pages (what a real visibility
  // change, a delete and a restore write), named by the page.
  for (const id of [plainPage, sealedPage])
    for (const action of ["artifact.visibility", "artifact.delete"] as const)
      await auditRow(
        env,
        action,
        { type: "artifact", id },
        userActor(maker.userId),
        action === "artifact.visibility"
          ? { detail: { from: "private", to: "team" } }
          : {},
      ).run();
  const folder = await insertFolder({
    spaceId: maker.userId,
    createdBy: maker.userId,
    kind: "sealed",
    name: `mem-${newId()}`,
  });
  await env.DB.prepare("update artifacts set folder_id = ? where id = ?")
    .bind(folder, sealedPage)
    .run();
});

const rowsFor = async (id: string, extra = "") =>
  (await auditPage(`&target=artifact:${id}${extra}`)).items;

describe("audit: a member's Memory leaves no trace for an audit admin", () => {
  it("control: the ordinary private page has rows and the admin reads its title", async () => {
    const rows = await rowsFor(plainPage);
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).toContain(PRIVATE_TITLE);
  });

  it("the sealed page has no row under its own target filter", async () => {
    expect(await rowsFor(sealedPage)).toEqual([]);
  });

  it("the unfiltered log carries no row, title or word of it, and its total counts none of it", async () => {
    const all = await auditPage();
    const text = JSON.stringify(all);
    expect(text).not.toContain(SEALED_TITLE);
    expect(text).not.toContain(sealedPage);
    // The plain page's rows are still there beside it.
    expect(text).toContain(plainPage);
    // The count and the list agree (no hidden row is counted).
    const counted = await auditPage(`&target=artifact:${sealedPage}`);
    expect(counted.total).toBe(0);
  });

  it("an export carries nothing of it either", async () => {
    const r = await api(app, `${R.auditExport}`, admin.cookie);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(sealedPage);
    expect(text).not.toContain(SEALED_TITLE);
    expect(text).toContain(plainPage);
  });

  it("purging a sealed page (member erase, or the trash sweep) removes its rows and writes none", async () => {
    // Un-hide the page's rows by looking at the table directly: they exist
    // while the page lives, and are gone once it is purged.
    const before = await env.DB.prepare(
      "select count(*) as n from audit_events where target_type = 'artifact' and target_id = ?",
    )
      .bind(sealedPage)
      .first<{ n: number }>();
    expect(before?.n).toBeGreaterThan(0);
    expect(await purgeSealed(env, maker.userId)).toBe(true);
    const after = await env.DB.prepare(
      "select count(*) as n from audit_events where target_type = 'artifact' and target_id = ?",
    )
      .bind(sealedPage)
      .first<{ n: number }>();
    expect(after?.n).toBe(0);
    expect(await rowsFor(plainPage)).not.toEqual([]);
  });
});
