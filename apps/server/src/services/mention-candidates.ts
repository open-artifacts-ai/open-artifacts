// #2770: the people an owner or editor may @mention on an artifact: members who
// can read it, as faces (name and the roster's disambiguation, never an email).
// A search by the start of a name or of any word in it (also the local-part prefix for a nameless pending invite, or an exact email), 8 at most, rate limited.
import {
  MENTION_CANDIDATES_MAX,
  MENTION_CANDIDATES_Q_MAX,
  type Member,
  type MentionCandidate,
  type MentionCandidates,
} from "@oa/shared";
import { accessLevels, callerOf } from "../auth/authz.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { askerFaces, type CommentViewer } from "./comments.js";
import { isOutsideUser } from "./mention-guards.js";
import { getUsers } from "./users.js";

/** Searches one member may make per minute. */
export const MENTION_SEARCHES_PER_MIN = 60;
/** Rows read before the access check: enough that a big team's readers aren't crowded out by people who can't read the page. */
const SCAN = 200;

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, "\\$&");

export async function mentionCandidates(
  env: Env,
  artifactId: string,
  me: Member,
  viewer: CommentViewer,
  rawQ: string,
  now = Date.now(),
): Promise<MentionCandidates> {
  const q = rawQ.trim().toLowerCase();
  if (q.length < 1 || q.length > MENTION_CANDIDATES_Q_MAX)
    throw new ApiError("bad_request", "Invalid search");
  const minute = new Date(now).toISOString().slice(0, 16);
  if (
    (await takeAll(env, [
      [`prefs:mc:${me.id}`, MENTION_SEARCHES_PER_MIN, minute],
    ])) !== -1
  )
    throw new ApiError("rate_limited", "Too many searches. Try again shortly.");
  const p = `${likeEscape(q)}%`;
  const { results } = await stmt(
    env.DB,
    `select id from users
      where status = 'active' and id <> ?1
        and (lower(name) like ?2 escape '\\' or lower(name) like '% ' || ?2 escape '\\'
             or lower(display_name) like ?2 escape '\\'
             or lower(display_name) like '% ' || ?2 escape '\\'
             or handle like ?2 escape '\\'
             or (invited_at is not null and last_seen_at is null and coalesce(display_name,'') = ''
                 and (name = '' or lower(name) in (lower(email),lower(substr(email,1,instr(email,'@')-1))))
                 and lower(substr(email,1,instr(email,'@')-1)) like ?2 escape '\\')
             or lower(email) = ?4)
      order by name, id limit ?3`,
  )
    .bind(me.id, p, SCAN, q)
    .all<{ id: string }>();
  if (results.length === 0) return { items: [] };
  const users = await getUsers(
    env,
    results.map((r) => r.id),
  );
  const people = results
    .map((r) => users.get(r.id))
    .filter((u): u is Member => !!u && !isOutsideUser(env, u));
  if (people.length === 0) return { items: [] };
  const levels = await accessLevels(
    env,
    people.map((u) => callerOf(u)),
    artifactId,
  );
  // #3376 part 2: list every inside member who matches, readers first.
  const readers: Member[] = [];
  const nonReaders: Member[] = [];
  for (let i = 0; i < people.length; i++) {
    const u = people[i] as Member;
    if (levels[i]?.artifact) readers.push(u);
    else nonReaders.push(u);
  }
  const readableIds = new Set(readers.map((u) => u.id));
  const top = [...readers, ...nonReaders].slice(0, MENTION_CANDIDATES_MAX);
  const faces = await askerFaces(
    env,
    viewer,
    top.map((u) => ({ kind: "user", ref: u.id })),
  );
  const items: MentionCandidate[] = faces.map((f, i) => ({
    ...f,
    canRead: readableIds.has((top[i] as Member).id),
  }));
  return { items };
}
