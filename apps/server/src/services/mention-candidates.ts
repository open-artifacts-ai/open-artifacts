// #2770: the people an owner or editor may @mention on an artifact: members who
// can read it, as faces (name and the roster's disambiguation, never an email).
// A search by the start of a name or of any word in it (also the local-part prefix for a nameless pending invite, or an exact email), 8 at most, rate limited.
import {
  MENTION_CANDIDATES_MAX,
  MENTION_CANDIDATES_Q_MAX,
  type Member,
  type MentionCandidate,
  type MentionCandidates,
  type PassCandidates,
} from "@oa/shared";
import { accessLevels, callerOf } from "../auth/authz.js";
import { pageGranteesRaw } from "../auth/grants.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { runtimeStub } from "../runtime/do.js";
import { askerFaces, type CommentViewer, eligibleDecider } from "./comments.js";
import { isGuestUser, isOutsideUser } from "./mention-guards.js";
import { getUsers } from "./users.js";

/** Searches one member may make per minute. */
export const MENTION_SEARCHES_PER_MIN = 60;
/** Rows read before the access check: enough that a big team's readers aren't crowded out by people who can't read the page. */
const SCAN = 200;

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, "\\$&");

/**
 * #3432: bare `@` suggestions when `q === ""`:
 * 1. people in `threadId` (authors & mentioned people)
 * 2. page owner and people the page is shared with
 * 3. other active inside members (readers first, then non-readers)
 */
async function defaultCandidateOrder(
  env: Env,
  artifactId: string,
  me: Member,
  threadId?: string,
): Promise<{
  threadIds: Set<string>;
  pageIds: Set<string>;
  orderedIds: string[];
}> {
  const threadList: string[] = [];
  if (threadId) {
    try {
      // page-read-ok: after-authorize orders candidates by a thread's authors, after authorize(comments.write)
      const thread = await runtimeStub(env, artifactId).commentsGet(threadId);
      for (const c of thread.comments) {
        if (c.author.kind === "user" && c.author.ref !== me.id)
          threadList.push(c.author.ref);
        for (const uid of c.people ?? []) {
          if (uid !== me.id) threadList.push(uid);
        }
      }
    } catch {
      // Unknown or deleted threadId: fall back to page-level ordering.
    }
  }

  const [artRow, sharedRows, otherRows] = await Promise.all([
    stmt(env.DB, "select owner_id from artifacts where id = ?1")
      .bind(artifactId)
      .first<{ owner_id: string }>(),
    stmt(
      env.DB,
      // The page's own share rows and the rows on its live folders above it.
      `select u.id from (${pageGranteesRaw("?1")}) s
         join users u on lower(u.email) = s.email
        where u.status = 'active' and u.id <> ?2
        order by u.name, u.id`,
    )
      .bind(artifactId, me.id)
      .all<{ id: string }>(),
    stmt(
      env.DB,
      `select id from users
        where status = 'active' and id <> ?1
        order by name, id limit ?2`,
    )
      .bind(me.id, SCAN)
      .all<{ id: string }>(),
  ]);

  const threadIds = new Set<string>(threadList);
  const pageIds = new Set<string>();
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const push = (uid: string) => {
    if (!uid || uid === me.id || seen.has(uid)) return;
    seen.add(uid);
    orderedIds.push(uid);
  };

  for (const uid of threadList) push(uid);
  if (artRow?.owner_id && artRow.owner_id !== me.id) {
    if (!threadIds.has(artRow.owner_id)) pageIds.add(artRow.owner_id);
    push(artRow.owner_id);
  }
  for (const r of sharedRows.results) {
    if (!threadIds.has(r.id)) pageIds.add(r.id);
    push(r.id);
  }
  for (const r of otherRows.results) push(r.id);

  return { threadIds, pageIds, orderedIds };
}

export async function mentionCandidates(
  env: Env,
  artifactId: string,
  me: Member,
  viewer: CommentViewer,
  rawQ: string,
  now = Date.now(),
  threadId?: string,
  pass?: {
    within?: string[];
    onAsk?: string[];
    ownerId?: string;
    sharedSpace?: {
      spaceId: string;
      allMembersEdit: boolean;
    };
  },
  decidersOnly = false,
): Promise<MentionCandidates | PassCandidates> {
  if (pass ? isGuestUser(me) : isOutsideUser(env, me)) return { items: [] };
  const q = rawQ.trim().toLowerCase();
  if (q.length > MENTION_CANDIDATES_Q_MAX)
    throw new ApiError("bad_request", "Invalid search");
  const minute = new Date(now).toISOString().slice(0, 16);
  if (
    (await takeAll(env, [
      [`prefs:mc:${me.id}`, MENTION_SEARCHES_PER_MIN, minute],
    ])) !== -1
  )
    throw new ApiError("rate_limited", "Too many searches. Try again shortly.");

  if (pass?.onAsk) {
    // At ten participants only people already on the ask remain eligible.
    const named = new Map(pass.onAsk.map((id, i) => [id, i]));
    // Personal pages need only their owner and explicit/inherited shares.
    // Shared spaces can also grant edit access through space_members, org group
    // mappings, or their all_members_role (bounded by SCAN).
    const possibleEditors =
      pass.within ??
      (pass.sharedSpace
        ? [
            ...(
              await stmt(
                env.DB,
                `select distinct u.id from users u
                  where u.status = 'active' and u.id <> ?2
                    and (
                      lower(u.email) in (select email from (${pageGranteesRaw("?1")}))
                      or u.id in (
                        select sm.user_id from space_members sm
                         where sm.space_id = ?3 and sm.role in ('editor', 'manager')
                      )
                      or u.id in (
                        select dm.user_id from org_group_mappings ogm
                          cross join directory_members dm on dm.group_id = ogm.group_id
                         where ogm.role in ('editor', 'manager')
                      )
                    )
                  order by u.name, u.id limit ?4`,
              )
                .bind(artifactId, me.id, pass.sharedSpace.spaceId, SCAN)
                .all<{ id: string }>()
            ).results.map((u) => u.id),
            ...(pass.sharedSpace.allMembersEdit
              ? (
                  await stmt(
                    env.DB,
                    `select u.id from users u
                      where u.status = 'active' and u.id <> ?1
                        and u.role in ('owner', 'admin', 'member')
                        and u.restricted_manual = 0 and u.restricted_sync = 0
                      order by u.name, u.id limit ?2`,
                  )
                    .bind(me.id, SCAN)
                    .all<{ id: string }>()
                ).results.map((u) => u.id)
              : []),
          ]
        : [
            ...(pass.ownerId ? [pass.ownerId] : []),
            ...(
              await stmt(
                env.DB,
                `select u.id from (${pageGranteesRaw("?1")}) g
                   join users u on lower(u.email) = g.email
                  where u.status = 'active' and u.id <> ?2`,
              )
                .bind(artifactId, me.id)
                .all<{ id: string }>()
            ).results.map((u) => u.id),
          ]);
    const ids = new Set([...possibleEditors, ...named.keys()]);
    ids.delete(me.id);
    const members = await getUsers(env, [...ids]);
    const people = [...members.values()];
    const levels = await accessLevels(env, people.map(callerOf), artifactId);
    const guests = new Set<string>();
    const visible = people.filter((p, i) => {
      if (eligibleDecider(p, levels[i]?.level)) return true;
      if (!named.has(p.id) || !levels[i] || !isGuestUser(p)) return false;
      guests.add(p.id);
      return true;
    });
    const faces = await askerFaces(
      env,
      viewer,
      visible.map((u) => ({ kind: "user", ref: u.id })),
    );
    const items = faces.map((p) => ({
      ...p,
      ...(p.id && guests.has(p.id) ? { guest: true as const } : {}),
    }));
    items.sort(
      (a, b) =>
        (named.get(a.id ?? "") ?? named.size) -
          (named.get(b.id ?? "") ?? named.size) ||
        a.name.localeCompare(b.name) ||
        (a.id ?? "").localeCompare(b.id ?? ""),
    );
    return { items };
  }

  if (q.length === 0) {
    const { threadIds, pageIds, orderedIds } = await defaultCandidateOrder(
      env,
      artifactId,
      me,
      threadId,
    );
    if (orderedIds.length === 0) return { items: [] };
    const users = await getUsers(env, orderedIds);
    const people = orderedIds
      .map((uid) => users.get(uid))
      .filter(
        (u): u is Member =>
          !!u &&
          (pass
            ? !pass.within || pass.within.includes(u.id)
            : !isOutsideUser(env, u)),
      );
    if (people.length === 0) return { items: [] };
    const levels = await accessLevels(
      env,
      people.map((u) => callerOf(u)),
      artifactId,
    );
    const readableIds = new Set<string>();
    const tierThread: Member[] = [];
    const tierPage: Member[] = [];
    const otherReaders: Member[] = [];
    const otherNonReaders: Member[] = [];
    for (let i = 0; i < people.length; i++) {
      const u = people[i] as Member;
      const level = levels[i]?.level;
      if ((pass || decidersOnly) && !eligibleDecider(u, level)) continue;
      const canRead = Boolean(levels[i]?.artifact);
      if (canRead) readableIds.add(u.id);
      if (threadIds.has(u.id)) tierThread.push(u);
      else if (pageIds.has(u.id)) tierPage.push(u);
      else if (canRead) otherReaders.push(u);
      else otherNonReaders.push(u);
    }
    const top = [
      ...tierThread,
      ...tierPage,
      ...otherReaders,
      ...otherNonReaders,
    ].slice(0, MENTION_CANDIDATES_MAX);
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
    .filter(
      (u): u is Member =>
        !!u &&
        (pass
          ? !pass.within || pass.within.includes(u.id)
          : !isOutsideUser(env, u)),
    );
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
    const level = levels[i]?.level;
    if ((pass || decidersOnly) && !eligibleDecider(u, level)) continue;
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
