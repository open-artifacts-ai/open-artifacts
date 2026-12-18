// #1499 slice 1, PR 3: under a plan lock, make, rename, trash and restore in
// My Artifacts are the owner's own page edits (the share-row contract, "Who can
// do what with folders"), on every transport: cookie, PAT and MCP give the
// same answer. A shared space's folders stay refused under the cap. Creating a
// page is not covered by `folder.file` (it files an existing page), so publish
// and copy with folderId keep artifact.create's plan behaviour.
import { env } from "cloudflare:workers";
import { type Folder, newId, R } from "@oa/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { getDb } from "../src/db/client.js";
import { spaceMembers, spaces } from "../src/db/schema.js";
import {
  type BillingRow,
  cachePlan,
  clearBilling,
  fakeBilling,
  H,
  send,
} from "./billing-helpers.js";
import { login } from "./helpers.js";
import { close, connect, textOf, tool } from "./mcp-helpers.js";
import { pinMiddayUtc } from "./midday.js";

const tag = newId().slice(0, 6).toLowerCase();
const { s: fake, props } = fakeBilling();
// #1499: folders are runtime-flagged off in production; these tests exercise
// the enabled path.
const HF = { ...H, FLAG_OVERRIDES: "folders.enabled=true" } as typeof H;
const base = { trialEndsAt: 1, graceUntil: null, version: 1 };
const LAPSED: BillingRow = { ...base, tier: "team", status: "lapsed" };
const SUSPENDED: BillingRow = { ...base, tier: "team", status: "suspended" };
let n = 0;
const uniq = () => `${tag}${++n}`;

type U = { cookie: string; userId: string };
let member: U;
let pat: string;
let shared: string;
let version = 1;

const lock = async (row: BillingRow) => {
  await clearBilling();
  await cachePlan({ ...row, version: ++version });
};

beforeAll(async () => {
  pinMiddayUtc();
  await login(`owner-${tag}@a.com`, "owner");
  member = await login(`member-${tag}@a.com`, "member");
  // A token and a Manager role, both made before the lock lands.
  await clearBilling();
  await cachePlan({
    ...base,
    tier: "business",
    status: "active",
    version: ++version,
  });
  pat = (await createPat(H, member.userId, "plan")).token;
  shared = newId();
  const db = getDb(env);
  await db.insert(spaces).values({
    id: shared,
    kind: "shared",
    name: `sp-${shared}`,
    allMembersRole: null,
    publicLinks: 1,
    createdAt: Date.now(),
  });
  await db.insert(spaceMembers).values({
    spaceId: shared,
    userId: member.userId,
    role: "manager",
    source: "manual",
    createdAt: Date.now(),
  });
  await lock(LAPSED);
});
afterAll(async () => {
  vi.useRealTimers();
  fake.down = false;
  await clearBilling();
});

const rest = (auth: string, path: string, method: string, body?: unknown) =>
  send(props, path, auth, { method, body, e: HF });
const folderOf = async (r: Response) => (await r.json()) as Folder;

describe.each([
  ["cookie", () => member.cookie],
  ["PAT", () => pat],
] as const)("a plan-capped member over REST (%s)", (_name, auth) => {
  it("makes, renames, trashes and restores a folder in My Artifacts", async () => {
    const made = await rest(auth(), R.folders, "POST", { name: uniq() });
    expect(made.status).toBe(201);
    const f = await folderOf(made);
    const ren = await rest(auth(), R.folder(f.id), "PATCH", { name: uniq() });
    expect(ren.status).toBe(200);
    const nested = await rest(auth(), R.folders, "POST", {
      name: uniq(),
      parentId: f.id,
    });
    expect(nested.status).toBe(201);
    expect((await rest(auth(), R.trashFolder(f.id), "POST")).status).toBe(200);
    const back = await rest(auth(), R.restoreFolder(f.id), "POST");
    expect(back.status).toBe(200);
    expect((await folderOf(back)).deletedAt).toBeNull();
  });

  it("is refused in a shared space, whatever the route", async () => {
    const r = await rest(auth(), R.folders, "POST", {
      name: uniq(),
      spaceId: shared,
    });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      "space_forbidden",
    );
  });

  it("still cannot create a page in a folder (artifact.create is unchanged)", async () => {
    const f = await folderOf(
      await rest(auth(), R.folders, "POST", { name: uniq() }),
    );
    const r = await rest(auth(), R.artifacts, "POST", {
      title: "t",
      format: "markdown",
      content: "x",
      folderId: f.id,
    });
    expect(r.status).toBe(403);
  });
});

describe("a plan-capped member over MCP", () => {
  it("answers as REST does: personal space allowed, shared space refused", async () => {
    const c = await connect(pat, { env: HF, props });
    try {
      const made = await tool(c, "create_folder", { name: uniq() });
      expect(made.isError).toBeFalsy();
      const f = made.structuredContent as unknown as Folder;
      const ren = await tool(c, "rename_folder", { id: f.id, name: uniq() });
      expect(ren.isError).toBeFalsy();
      expect((await tool(c, "trash_folder", { id: f.id })).isError).toBeFalsy();
      const back = await tool(c, "restore_folder", { id: f.id });
      expect(back.isError).toBeFalsy();
      const sh = await tool(c, "create_folder", {
        name: uniq(),
        spaceId: shared,
      });
      expect(sh.isError).toBe(true);
      expect(textOf(sh)).toContain("space_forbidden");
      const page = await tool(c, "publish_artifact", {
        title: "t",
        format: "markdown",
        content: "x",
        folderId: f.id,
      });
      expect(page.isError).toBe(true);
    } finally {
      await close(c);
    }
  });
});

describe("under a suspension", () => {
  it("REST refuses the folder writes with the plan error", async () => {
    await lock(SUSPENDED);
    for (const auth of [member.cookie, pat]) {
      const r = await rest(auth, R.folders, "POST", { name: uniq() });
      expect(r.status).toBe(403);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
        "plan_read_only",
      );
    }
    await lock(LAPSED);
  });
});
