import { DESIGN_SOURCE, DesignSourceSchema } from "@oa/shared";
import type { Env } from "../env.js";

/** Largest Design source this check parses (the quote check's cap). */
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;

/**
 * #4540: true when the version's Design source has an artboard with this id;
 * false for a missing source, one too big to parse, or no such board.
 */
export async function designBoardInVersion(
  env: Pick<Env, "DB" | "FILES">,
  artifactId: string,
  version: number,
  artboardId: string,
): Promise<boolean> {
  const row = await env.DB.prepare(
    "select manifest from versions where artifact_id = ? and version = ?",
  )
    .bind(artifactId, version)
    .first<{ manifest: string }>();
  if (!row) return false;
  const entry = (
    JSON.parse(row.manifest) as { path: string; key: string; size?: number }[]
  ).find((e) => e.path === DESIGN_SOURCE);
  if (!entry || (entry.size ?? 0) > MAX_SOURCE_BYTES) return false;
  const body = await env.FILES.get(entry.key);
  if (!body || body.size > MAX_SOURCE_BYTES) return false;
  const source = DesignSourceSchema.safeParse(await body.json());
  if (!source.success) return false;
  return (source.data.native?.layout.value ?? []).some(({ boards }) =>
    boards.some(({ id }) => id === artboardId),
  );
}
