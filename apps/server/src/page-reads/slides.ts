import type { PresenterNotes, SlidesManifest } from "@oa/shared";
import { and, eq } from "drizzle-orm";
import { artifacts, shares, spaces, versions } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  checkSlidesManifestSize,
  isSlidesEnabled,
  parseSlidesManifest,
} from "../services/slides.js";
import type { RequestCaller } from "./caller.js";
import { capsActionSql, capsInputsSql, capsStaticOf } from "./caps.js";
import { pageDb } from "./db.js";
import { callerNow, callerShareOn, sameUserSql } from "./guard.js";
import { authorizePage } from "./proof.js";

/** Private versioned notes: the same statement checks editor access and reads. */
export async function readPresenterNotes(
  env: Env,
  caller: RequestCaller,
  id: string,
  version: number,
): Promise<{ notes: PresenterNotes }> {
  const missing = () => new ApiError("not_found", "Not found");
  if (!(await isSlidesEnabled(env, caller))) throw missing();
  await authorizePage(env, caller, id, "presenter.notes");
  const who = await callerNow(env, caller);
  if (!who) throw missing();
  const [row] = await pageDb(env)
    .select({ notes: versions.presenterNotes })
    .from(versions)
    .innerJoin(artifacts, eq(artifacts.id, versions.artifactId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(shares, callerShareOn(who))
    .where(
      and(
        eq(versions.artifactId, id),
        eq(versions.version, version),
        eq(versions.slides, 1),
        sameUserSql(who),
        capsActionSql("presenter.notes", capsStaticOf(who), capsInputsSql(who)),
      ),
    )
    .limit(1);
  if (!row) throw missing();
  return { notes: JSON.parse(row.notes ?? "{}") as PresenterNotes };
}

export async function readSlidesManifest(
  env: Pick<Env, "FILES">,
  key: string,
): Promise<SlidesManifest> {
  const obj = await env.FILES.get(key);
  if (!obj)
    throw new ApiError(
      "bad_request",
      "The slides.json upload is missing. Upload it again before publishing.",
      { path: "slides.json", reason: "upload_incomplete" },
    );
  checkSlidesManifestSize(obj.size);
  return parseSlidesManifest(await obj.arrayBuffer());
}
