import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { expect, it } from "vitest";
import {
  publish,
  purgeNow,
  softDelete,
  undelete,
} from "../src/services/artifacts.js";
import { createUpload } from "../src/services/uploads.js";
import { getUser } from "../src/services/users.js";
import { login } from "./helpers.js";

it("additive defaults permit released writes, restore and manual purge without activation", async () => {
  const loginResult = await login(`foundation-${newId()}@x.com`);
  const user = await getUser(env, loginResult.userId);
  if (!user) throw new Error("missing user");
  const page = await publish(
    env,
    user,
    { title: "foundation", format: "html", content: "<p>kept</p>" } as never,
    null,
  );
  const up = await createUpload(env, user, {
    artifactId: page.id,
    path: "pending.bin",
    size: 3,
  });
  expect(
    await env.DB.prepare(
      "select stage_cell, stage_revision, stage_phase, stage_charge, durable_key from uploads where id = ?",
    )
      .bind(up.uploadId)
      .first(),
  ).toEqual({
    stage_cell: null,
    stage_revision: 0,
    stage_phase: null,
    stage_charge: 0,
    durable_key: null,
  });
  // Exact legacy batch shapes must not acquire a protocol/revision obligation.
  await env.DB.batch([
    env.DB.prepare("update uploads set consumed = 1 where id = ?").bind(
      up.uploadId,
    ),
    env.DB.prepare("update uploads set consumed = 0 where id = ?").bind(
      up.uploadId,
    ),
  ]);
  await softDelete(env, user, page.id);
  expect((await undelete(env, user, page.id)).deletedAt).toBeNull();
  const keys = await env.FILES.list({ prefix: `files/${page.id}/` });
  expect(keys.objects.length).toBeGreaterThan(0);
  expect(await purgeNow(env, page.id)).toBe(true);
  expect(
    await env.DB.prepare("select id from uploads where artifact_id = ?")
      .bind(page.id)
      .first(),
  ).toBeNull();
  expect(
    (await env.FILES.list({ prefix: `files/${page.id}/` })).objects,
  ).toEqual([]);
  expect(
    await env.DB.prepare("select value from settings where key = ?")
      .bind("upload_protocol")
      .first(),
  ).toBeNull();
  expect(
    (
      await env.DB.prepare(
        "select name from sqlite_master where type = ? and name like ?",
      )
        .bind("trigger", "uploads_%_guard")
        .all()
    ).results,
  ).toEqual([]);
});
