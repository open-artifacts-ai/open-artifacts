import { DOC_STATE_SV_MAX_BYTES } from "@oa/shared";
import { HTTPException } from "hono/http-exception";
import { accessLevel } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { docsUnavailable } from "../services/doc-format.js";
import { docsCreationEnabled } from "../services/docs-available.js";
import { b64urlDecode } from "../util/crypto.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";

/** Only a signed-in reader can retrieve a replica of the live room. */
export async function readDocState(
  env: Env,
  request: RequestCaller,
  artifactId: string,
  rawSv?: string,
) {
  const who = requestCallerOf(request);
  if (who.kind !== "user")
    throw new ApiError("unauthorized", "Log in to read a doc's state");
  const r = await accessLevel(env, who, artifactId);
  if (!r) throw new ApiError("not_found", "Not found");
  if (!r.artifact.doc)
    throw new ApiError(
      "bad_request",
      "This artifact is not a doc, so it has no live state. Read its files from its current version instead.",
      { path: "id", reason: "not_a_doc" },
    );
  if (!(await docsCreationEnabled(env, who.user))) throw docsUnavailable();
  const rooms = env.DOC_ROOM;
  if (!rooms)
    throw new HTTPException(503, { message: "doc rooms unavailable" });
  const badSv = (reason: string, message: string) =>
    new ApiError("bad_request", message, { path: "sv", reason });
  let sv: Uint8Array | undefined;
  if (rawSv !== undefined) {
    if (rawSv.length > Math.ceil((DOC_STATE_SV_MAX_BYTES * 4) / 3))
      throw badSv(
        "state_vector_too_large",
        `sv holds at most ${DOC_STATE_SV_MAX_BYTES} bytes. Leave sv out to read the whole state.`,
      );
    const bytes = b64urlDecode(rawSv);
    if (bytes) sv = bytes;
  }
  const res =
    rawSv !== undefined && sv === undefined
      ? ({ refused: "bad_state_vector" } as const)
      : await rooms
          .get(rooms.idFromName(artifactId))
          .state(`u:${who.user.id}`, sv);
  if ("refused" in res) {
    if (res.refused === "rate_limited")
      throw new ApiError(
        "rate_limited",
        "Too many state reads for this doc; try again shortly.",
        undefined,
        { "Retry-After": "10" },
      );
    throw badSv(
      "bad_state_vector",
      "sv is not a base64url Yjs state vector. Send Y.encodeStateVector(doc) as base64url, or leave sv out to read the whole state.",
    );
  }
  return { ...res, version: r.artifact.currentVersion };
}

/** Validate comment metadata against the live room, never expose its contents. */
export async function matchesLiveQuote(
  env: Env,
  request: RequestCaller,
  id: string,
  from: Uint8Array,
  to: Uint8Array,
  exact: string,
) {
  const who = requestCallerOf(request);
  const flags = await runtimeFlags(env, flagUserOf(who), undefined, {
    allowStale: false,
  });
  const rooms = env.DOC_ROOM;
  if (!rooms || !flags["docs.enabled"] || !(await accessLevel(env, who, id)))
    return false;
  const actor = who.kind === "user" ? `u:${who.user.id}` : "ip:anon";
  return rooms.get(rooms.idFromName(id)).matchesQuote(from, to, exact, actor);
}
