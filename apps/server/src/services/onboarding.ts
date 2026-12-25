// The first-run "Get started" checklist's state, install-wide, in the
// settings table: one row per flag, written once (the first time is kept).
// The dashboard derives each step from real data (a connection, an artifact,
// an invited member); the server keeps only what data cannot say: that the
// owner hid the list, and that every step was once done (so removing a
// member later never brings it back).

import {
  type Member,
  type MemberSetup,
  ONBOARDING_INSPIRATION_FLAG,
  type Onboarding,
  type OnboardingPatch,
  setupSteps,
} from "@oa/shared";
import { accessLevel, callerOf } from "../auth/authz.js";
import { DESKTOP_TOKEN_SQL } from "../auth/desktop-token.js";
import { isGuestRole, isInstanceOwner } from "../auth/policy.js";
import { notSealedRaw } from "../auth/sealed.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import { CONNECTED_AGENTS } from "../onboarding/agent-connected.js";
import {
  TOUCHED_PREFIX,
  untouchedWelcomeSql,
  WELCOME_PREFIX,
} from "../onboarding/untouched.js";
import { WELCOME_TITLE, welcomeHtml } from "../onboarding/welcome.js";
import { publish, purgeNow } from "./artifacts.js";
import { busView, hasConnectedMachine } from "./bus.js";
import {
  askAnsweredKey,
  commentedKey,
  MENTION_STALLED_MS,
  mentionedKey,
  mentionRepliedKey,
  namedKey,
  parseFirstComment,
} from "./onboarding-firsts.js";
import { getUser, idpName } from "./users.js";

// #2632: every flag is per person, `onboarding:<flag>:<userId>`. The owner's
// install-wide rows from before (the four below) still read as the owner's, so
// nothing resets for an existing owner.
export const DISMISSED_KEY = "onboarding:dismissed";
export const COMPLETED_KEY = "onboarding:completed";

/** #2287: {userId, artifactId} of the seeded Welcome; written once, kept after a delete. Now per person (welcomeKey); this one is the owner's from before. */
export const WELCOME_KEY = "onboarding:welcome";
export const WELCOME_OPENED_KEY = "onboarding:welcome-opened";
export const dismissedKey = (userId: string) =>
  `onboarding:dismissed:${userId}`;
export const completedKey = (userId: string) =>
  `onboarding:completed:${userId}`;
export const welcomeKey = (userId: string) => `onboarding:welcome:${userId}`;
export const welcomeOpenedKey = (userId: string) =>
  `onboarding:welcome-opened:${userId}`;
/** Recorded once, when the person comments on an artifact another user owns. */
export const teamStepKey = (userId: string) => `onboarding:teamstep:${userId}`;
/** The id of whoever added the person (invite); absent for seeded and pre-existing members. */
export const invitedByKey = (userId: string) =>
  `onboarding:invited-by:${userId}`;
/**
 * The provisioner's create self-test page (a private markdown artifact
 * the owner holds, #2422). It is not the user's work: it never makes an
 * instance "not fresh" and never counts as their first artifact.
 */
export const SELF_TEST = `(title = 'Welcome to Open Artifacts' and format = 'markdown')`;
/** A seeded Welcome (anyone's, the owner's legacy row included) is not the person's work either. */
export const NOT_A_WELCOME = `id not in (select coalesce(json_extract(value, '$.artifactId'), '') from settings
    where key = '${WELCOME_KEY}' or substr(key, 1, ${WELCOME_KEY.length + 1}) = '${WELCOME_KEY}:')`;

/** #2577: recorded once, when the person was asked about "listens to". */
export const listensAskedKey = (userId: string) =>
  `onboarding:listens-asked:${userId}`;
/** #5851: recorded once, when the person permanently dismisses the returning-user Desktop line. */
export const desktopNudgeDismissedKey = (userId: string) =>
  `onboarding:desktop-nudge-dismissed:${userId}`;

/** One row per user who has posted a comment (any thread or reply); see onboarding-firsts.ts. */
export { commentedKey };

const SET = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do nothing`;

/**
 * The flags, plus facts about `user`: owns a live artifact (#1832), and for
 * #2287 the Welcome, the first agent connection, the first other artifact and
 * the first comment. welcomeId and welcomeOpened are for the user Welcome was
 * seeded for only.
 */
export async function getOnboarding(
  env: Env,
  user: Pick<Member, "id" | "role">,
  opts?: { excludeMemory?: boolean; desktopFirst?: boolean },
): Promise<Onboarding> {
  const userId = user.id;
  // The owner's rows from before #2632 are install-wide: read as theirs.
  const legacy = isInstanceOwner(user);
  const [flags, own, agent, first, firsts] = await env.DB.batch([
    stmt(
      env.DB,
      `select key, value from settings where key in (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    ).bind(
      dismissedKey(userId),
      completedKey(userId),
      welcomeKey(userId),
      welcomeOpenedKey(userId),
      teamStepKey(userId),
      invitedByKey(userId),
      legacy ? DISMISSED_KEY : "",
      legacy ? COMPLETED_KEY : "",
      WELCOME_KEY,
      legacy ? WELCOME_OPENED_KEY : "",
      listensAskedKey(userId),
      // The legacy flag and the typed first comment are one row (commentedKey).
      commentedKey(userId),
    ),
    stmt(
      env.DB,
      `select 1 as x from artifacts where owner_id = ?1 and deleted_at is null and not ${SELF_TEST}
       and ${NOT_A_WELCOME} ${opts?.excludeMemory ? `and ${notSealedRaw()}` : ""}
       limit 1`,
    ).bind(userId),
    stmt(
      env.DB,
      `select 1 from (${CONNECTED_AGENTS}) where id = ?1 limit 1`,
    ).bind(userId),
    stmt(
      env.DB,
      `select id, title from artifacts where owner_id = ?1 and deleted_at is null
       and not ${SELF_TEST}
       and ${NOT_A_WELCOME} ${opts?.excludeMemory ? `and ${notSealedRaw()}` : ""}
       order by created_at, id limit 1`,
    ).bind(userId),
    // #2478: the first times of the three new steps, and of the first mention.
    stmt(
      env.DB,
      "select key, value from settings where key in (?1, ?2, ?3, ?4)",
    ).bind(
      namedKey(userId),
      mentionedKey(userId),
      mentionRepliedKey(userId),
      askAnsweredKey(userId),
    ),
  ]);
  const rows = flags.results as { key: string; value: string }[];
  const keys = new Set(rows.map((r) => r.key));
  const val = (k: string) => rows.find((r) => r.key === k)?.value;
  const mineOf = (v: string | undefined) => {
    const w = parseWelcome(v);
    return w !== null && w.userId === userId ? w : null;
  };
  // Per person first; the owner's row from before when it names this person.
  const w = mineOf(val(welcomeKey(userId))) ?? mineOf(val(WELCOME_KEY));
  const mine = w !== null;
  const completed = keys.has(completedKey(userId)) || keys.has(COMPLETED_KEY);
  let welcomeId: string | null = null;
  if (w) {
    const live = await stmt(
      env.DB,
      "select 1 as x from artifacts where id = ?1 and deleted_at is null",
    )
      .bind(w.artifactId)
      .first();
    welcomeId = live ? w.artifactId : null;
  }
  const f = first.results[0] as { id: string; title: string } | undefined;
  const at = new Map(
    (firsts.results as { key: string; value: string }[]).map((r) => [
      r.key,
      Number(r.value),
    ]),
  );
  const agentNamed = at.has(namedKey(userId));
  const mentionReplied = at.has(mentionRepliedKey(userId));
  const mentionedAt = at.get(mentionedKey(userId));
  const inviter = val(invitedByKey(userId));
  // #2890: someone who only uses OA from a chat (OAuth MCP) never ticks the bus-only
  // steps. A recorded name or reply proves the bus too (a machine may be gone since).
  const busConnected =
    agentNamed || mentionReplied || (await hasConnectedMachine(env, userId));
  const desktopExtras = opts?.desktopFirst
    ? await env.DB.batch([
        stmt(
          env.DB,
          `select 1 as x from tokens t where t.user_id = ?1 and ${DESKTOP_TOKEN_SQL} limit 1`,
        ).bind(userId),
        stmt(env.DB, "select 1 as x from settings where key = ?1").bind(
          desktopNudgeDismissedKey(userId),
        ),
      ])
    : null;
  return {
    dismissed: keys.has(dismissedKey(userId)) || keys.has(DISMISSED_KEY),
    completed,
    hasArtifacts: own.results.length > 0,
    welcomeId,
    welcomeOpened:
      mine &&
      (keys.has(welcomeOpenedKey(userId)) || keys.has(WELCOME_OPENED_KEY)),
    agentConnected: agent.results.length > 0,
    firstArtifact: f ? { id: f.id, title: f.title } : null,
    // Legacy true for either shape of the row; the page only for typed metadata.
    commented: keys.has(commentedKey(userId)),
    firstComment: await firstCommentOf(
      env,
      userId,
      parseFirstComment(val(commentedKey(userId))),
      opts?.excludeMemory,
    ),
    agentNamed,
    agentName: agentNamed && !completed ? await agentName(env, userId) : null,
    mentionReplied,
    mentionStalled:
      !mentionReplied &&
      mentionedAt !== undefined &&
      Date.now() - mentionedAt >= MENTION_STALLED_MS,
    askAnswered: at.has(askAnsweredKey(userId)),
    busConnected,
    teamStep: keys.has(teamStepKey(userId)),
    listensAsked: keys.has(listensAskedKey(userId)),
    invitedBy: inviter ? { name: await realName(env, inviter) } : null,
    ...(desktopExtras
      ? {
          desktopConnected: desktopExtras[0].results.length > 0,
          desktopNudgeDismissed: desktopExtras[1].results.length > 0,
        }
      : {}),
  };
}

/** What a first comment reads as once its page is out of reach: the step stays done, nothing of the page is named. */
const FIRST_COMMENT_KEPT = { artifactId: "", title: "a page" } as const;

/**
 * #2953: the person's first typed comment for the checklist. The progress is
 * earned for good, but the page's id and title are shown only while the
 * person can still open it now (a removed share, a lost space seat, a delete
 * or a purge keeps the step done and names no page). Null: none yet.
 */
async function firstCommentOf(
  env: Env,
  userId: string,
  fc: { artifactId: string; at: number } | null,
  excludeMemory?: boolean,
): Promise<{ artifactId: string; title: string } | null> {
  if (!fc) return null;
  try {
    const me = await getUser(env, userId);
    if (!me) return { ...FIRST_COMMENT_KEPT };
    const access = await accessLevel(env, callerOf(me), fc.artifactId);
    if (!access || (excludeMemory && access.sealed))
      return { ...FIRST_COMMENT_KEPT };
    return { artifactId: access.artifact.id, title: access.artifact.title };
  } catch (e) {
    logWarn("onboarding_first_comment_read_failed", {
      code: e instanceof Error ? e.name : "error",
    });
    return { ...FIRST_COMMENT_KEPT };
  }
}

/** #2632: the instance owner's real name for a guest's "ask {owner}"; null when there is none or it can't be read. */
export async function instanceOwnerName(
  env: Env,
): Promise<{ name: string } | null> {
  try {
    const r = await stmt(
      env.DB,
      `select display_name as d, name as n, email as e from users
       where role = 'owner' and status = 'active' order by created_at, id limit 1`,
    ).first<{ d: string | null; n: string | null; e: string }>();
    const name = r ? r.d?.trim() || idpName(r.n, r.e) : null;
    return name ? { name } : null;
  } catch {
    return null;
  }
}

/** A person's real name (display name or a real IdP name), never their email: null when they have none. */
export async function realName(
  env: Env,
  userId: string,
): Promise<string | null> {
  try {
    const r = await stmt(
      env.DB,
      "select display_name as d, name as n, email as e from users where id = ?1",
    )
      .bind(userId)
      .first<{ d: string | null; n: string | null; e: string }>();
    return r ? r.d?.trim() || idpName(r.n, r.e) : null;
  } catch {
    return null;
  }
}

/**
 * The name the checklist calls the owner's agent: the most recently active
 * agent that is not on a harness default name. Read live, never stored; null
 * when none or the hub can't be read (the page then says "your agent").
 */
async function agentName(env: Env, userId: string): Promise<string | null> {
  try {
    const { agents } = await busView(env, userId);
    const named = agents
      .filter((a) => a.unnamed !== true)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
    return named?.name ?? null;
  } catch {
    return null;
  }
}

function parseWelcome(
  v: string | undefined,
): { userId: string; artifactId: string } | null {
  if (!v) return null;
  try {
    const j = JSON.parse(v) as { userId?: unknown; artifactId?: unknown };
    return typeof j.userId === "string" && typeof j.artifactId === "string"
      ? { userId: j.userId, artifactId: j.artifactId }
      : null;
  } catch {
    return null;
  }
}

/**
 * Records that `userId` commented (any thread or reply), and, once, that they
 * commented on an artifact another user owns (the optional team step); never
 * throws (a comment must not fail on it).
 */
export async function noteCommented(
  env: Env,
  userId: string,
  artifactId?: string,
): Promise<void> {
  try {
    const now = String(Date.now());
    await env.DB.batch([
      stmt(env.DB, SET).bind(commentedKey(userId), now),
      stmt(
        env.DB,
        `insert into settings (key, value)
         select ?1, ?2 where exists (select 1 from artifacts where id = ?3 and owner_id <> ?4)
         on conflict (key) do nothing`,
      ).bind(teamStepKey(userId), now, artifactId ?? "", userId),
    ]);
  } catch (e) {
    logWarn("onboarding_commented_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * #2287, #2632: seeds each non-guest member's own private Welcome, once per
 * person, on every sign-in path, hosted or not. The per-person settings row
 * is claimed first (insert-or-nothing), so a second sign-in, a race, or a
 * delete of Welcome never seeds again. A failed publish releases the claim so
 * the next sign-in retries. Only at a person's real first sign-in (no earlier
 * auth.signin on record, nothing owned), so an upgrade never seeds long-time
 * members. Quick start records a skipped claim for every new user, so a
 * later flag change or onboarding read can't give them a second first run.
 * The legacy "fresh instance" check applies to the owner: on an instance
 * that already has any artifact row (deleted ones too) their claim is kept as
 * "skipped" (no user, no artifact) so Welcome never appears later; every
 * member gets theirs. Never throws: sign-in must not block.
 */
export async function seedWelcome(env: Env, user: Member): Promise<void> {
  if (isGuestRole(user.role)) return;
  try {
    const quickStart = (
      await runtimeFlags(env, user, undefined, {
        only: [ONBOARDING_INSPIRATION_FLAG],
      })
    )[ONBOARDING_INSPIRATION_FLAG];
    const key = welcomeKey(user.id);
    const seeded = JSON.stringify({ userId: user.id, artifactId: "" });
    const skipped = JSON.stringify({ userId: "", artifactId: "" });
    const claim = await stmt(
      env.DB,
      `insert into settings (key, value)
       select ?1, case
         when ?5 = 1 then ?2
         when ?7 = 1 and exists (select 1 from artifacts where not ${SELF_TEST}) then ?2
         else ?3 end
       where not exists (select 1 from settings where key = ?4 and json_extract(value, '$.userId') = ?6)
         -- Only at the person's real first sign-in: this one is the first auth.signin
         -- on record (written with the sign-in itself), and they own nothing yet.
         and (select count(*) from audit_events where action = 'auth.signin' and target_id = ?6) <= 1
         and (?7 = 1 or not exists (select 1 from artifacts where owner_id = ?6 and not ${SELF_TEST}))
       on conflict (key) do nothing`,
    )
      .bind(
        key,
        skipped,
        seeded,
        WELCOME_KEY,
        quickStart ? 1 : 0,
        user.id,
        isInstanceOwner(user) ? 1 : 0,
      )
      .run();
    if (!claim.meta.changes || quickStart) return;
    const held = await stmt(env.DB, "select value from settings where key = ?1")
      .bind(key)
      .first<{ value: string }>();
    if (parseWelcome(held?.value)?.userId !== user.id) return;
    let id: string;
    try {
      id = (
        await publish(
          env,
          user,
          {
            title: WELCOME_TITLE,
            format: "html",
            content: welcomeHtml(appOrigin(env)),
            visibility: "private",
          },
          null,
          undefined,
          "create",
          { noCreator: true },
        )
      ).id;
    } catch (e) {
      // Nothing was published: release the claim so the next sign-in retries.
      await stmt(env.DB, "delete from settings where key = ?1").bind(key).run();
      throw e;
    }
    // Published: keep the claim whatever happens (a retry would seed twice).
    await stmt(env.DB, "update settings set value = ?2 where key = ?1")
      .bind(key, JSON.stringify({ userId: user.id, artifactId: id }))
      .run();
  } catch (e) {
    logWarn("welcome_seed_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

const signInCount = async (env: Env, userId: string): Promise<number> =>
  (
    await stmt(
      env.DB,
      "select count(*) as n from audit_events where action = 'auth.signin' and target_id = ?1",
    )
      .bind(userId)
      .first<{ n: number }>()
  )?.n ?? 0;

const WELCOME_WAIT_STEP_MS = 100;
const WELCOME_WAIT_MAX = 30;

/**
 * #2632: the Welcome is seeded after sign-in answers, so a read that gets
 * there first must still find it. When no claim exists for the person yet,
 * seed here through the same claim-then-publish path (a no-op unless this is
 * their first sign-in); when the background run holds the claim and is still
 * publishing, wait for it (about 3 s at most). The claim is atomic, so the
 * Welcome is never seeded twice. Never throws.
 */
export async function ensureWelcome(
  env: Env,
  user: Member,
  capped = false,
): Promise<void> {
  if (isGuestRole(user.role)) return;
  try {
    const read = () =>
      stmt(env.DB, "select value from settings where key = ?1")
        .bind(welcomeKey(user.id))
        .first<{ value: string }>();
    let row = await read();
    // A GET is readable under a cap, and a capped caller must not publish: it never starts a seed.
    // And only after a real first sign-in (exactly one on record): a login with no
    // sign-in row (a test hook, a token) is never seeded by a read.
    if (!row && !capped && (await signInCount(env, user.id)) === 1) {
      await seedWelcome(env, user);
      row = await read();
    }
    for (let i = 0; i < WELCOME_WAIT_MAX; i++) {
      const w = parseWelcome(row?.value);
      // In flight: claimed for this person, the page not recorded yet.
      if (!w || w.userId !== user.id || w.artifactId !== "") return;
      await new Promise((r) => setTimeout(r, WELCOME_WAIT_STEP_MS));
      row = await read();
    }
  } catch (e) {
    logWarn("welcome_ensure_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/**
 * Sets the flags in `patch`, for `user` only (`dismissed: false` clears the
 * hide, the owner's install-wide row from before included). When their `completed` is
 * written for the first time, whoever added them (else the owner) gets one
 * inbox line, "{name} is set up".
 */
export async function setOnboarding(
  env: Env,
  user: Pick<Member, "id" | "role">,
  patch: OnboardingPatch,
  opts?: { excludeMemory?: boolean; desktopFirst?: boolean },
): Promise<Onboarding> {
  const userId = user.id;
  const now = String(Date.now());
  const writes = [
    patch.dismissed === true
      ? stmt(env.DB, SET).bind(dismissedKey(userId), now)
      : null,
    patch.dismissed === false
      ? stmt(env.DB, "delete from settings where key in (?1, ?2)").bind(
          dismissedKey(userId),
          isInstanceOwner(user) ? DISMISSED_KEY : "",
        )
      : null,
    patch.desktopNudgeDismissed === true && opts?.desktopFirst === true
      ? stmt(env.DB, SET).bind(desktopNudgeDismissedKey(userId), now)
      : null,
    // Only for the user Welcome was seeded for; anyone else's is a no-op.
    patch.welcomeOpened
      ? stmt(
          env.DB,
          `insert into settings (key, value) select ?1, ?2
           where ?4 in (coalesce(json_extract((select value from settings where key = ?3), '$.userId'), ''),
                        coalesce(json_extract((select value from settings where key = ?5), '$.userId'), ''))
           on conflict (key) do nothing`,
        ).bind(
          welcomeOpenedKey(userId),
          now,
          welcomeKey(userId),
          userId,
          WELCOME_KEY,
        )
      : null,
  ].filter((s) => s !== null);
  if (writes.length) await env.DB.batch(writes);
  if (patch.completed) await markCompleted(env, user, now);
  return getOnboarding(env, user, opts);
}

/** Writes the person's `completed` once; the call that wrote it tells their inviter (or the owner). */
async function markCompleted(
  env: Env,
  user: Pick<Member, "id" | "role">,
  now: string,
): Promise<void> {
  // The owner's install-wide row from before already said it: not a first time.
  if (isInstanceOwner(user)) {
    const old = await stmt(env.DB, "select 1 as x from settings where key = ?1")
      .bind(COMPLETED_KEY)
      .first();
    if (old) {
      await stmt(env.DB, SET).bind(completedKey(user.id), now).run();
      return;
    }
  }
  // #3024 step 5: no inbox line is written for it. The For you list shows
  // activity on pages, not a member's own set-up.
  await stmt(env.DB, SET).bind(completedKey(user.id), now).run();
}

/**
 * Erasing a removed person takes their untouched seeded Welcome with them (it
 * is not their work, so it must not block the erase). A Welcome that was
 * edited, shared or commented on is theirs like any page: it blocks until
 * transferred or deleted. Never throws.
 */

export async function purgeSeededWelcome(
  env: Env,
  userId: string,
): Promise<void> {
  try {
    const row = await stmt(env.DB, "select value from settings where key = ?1")
      .bind(welcomeKey(userId))
      .first<{ value: string }>();
    const w = parseWelcome(row?.value);
    if (!w || w.userId !== userId || !w.artifactId) return;
    // Only an untouched one (version 1, private, no share, no comment): the
    // rest is their work, and erase waits for it to be transferred or deleted.
    const own = await stmt(
      env.DB,
      `select 1 as x from artifacts a where a.id = ?1 and a.owner_id = ?2 and ${untouchedWelcomeSql("a")}`,
    )
      .bind(w.artifactId, userId)
      .first();
    if (own) await purgeNow(env, w.artifactId);
  } catch (e) {
    logWarn("welcome_purge_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

type SetupRow = Pick<Member, "id" | "role" | "lastSeenAt">;

/**
 * #2632: the Members column. Each person's setup from three reads for the
 * whole list (their settings rows, who has a used agent, who owns a page that
 * is not a Welcome), never one per row. A guest has none.
 */
export async function memberSetups(
  env: Env,
  members: SetupRow[],
): Promise<Map<string, MemberSetup>> {
  const out = new Map<string, MemberSetup>();
  const people = members.filter((m) => !isGuestRole(m.role));
  if (!people.length) return out;
  const [settings, agents, owners, buses] = await env.DB.batch([
    stmt(
      env.DB,
      `select key, value from settings where substr(key, 1, 11) = 'onboarding:'`,
    ),
    stmt(env.DB, `select distinct id from (${CONNECTED_AGENTS})`),
    stmt(
      env.DB,
      `select distinct owner_id as id from artifacts where deleted_at is null and not ${SELF_TEST}
       and ${NOT_A_WELCOME} and ${notSealedRaw()}`,
    ),
    // #2890: who ever connected the bus (the same fact as hasConnectedMachine).
    stmt(
      env.DB,
      "select distinct user_id as id from bus_machines where last_used_at is not null",
    ),
  ]);
  const values = new Map(
    (settings.results as { key: string; value: string }[]).map((r) => [
      r.key,
      r.value,
    ]),
  );
  const keys = new Set(values.keys());
  const connected = new Set(
    (agents.results as { id: string }[]).map((r) => r.id),
  );
  const published = new Set(
    (owners.results as { id: string }[]).map((r) => r.id),
  );
  const onBus = new Set((buses.results as { id: string }[]).map((r) => r.id));
  for (const m of people) {
    const p = setupSteps({
      busConnected:
        onBus.has(m.id) ||
        keys.has(namedKey(m.id)) ||
        keys.has(mentionRepliedKey(m.id)),
      agentConnected: connected.has(m.id),
      agentNamed: keys.has(namedKey(m.id)),
      firstArtifact: published.has(m.id) ? true : null,
      mentionReplied: keys.has(mentionRepliedKey(m.id)),
      askAnswered: keys.has(askAnsweredKey(m.id)),
      // #2953: only that it happened (earned for good); never a page here.
      // A legacy timestamp is not it: only valid typed metadata.
      firstComment: parseFirstComment(values.get(commentedKey(m.id)))
        ? { artifactId: "", title: "" }
        : null,
    });
    const set =
      keys.has(completedKey(m.id)) ||
      (isInstanceOwner(m) && keys.has(COMPLETED_KEY)) ||
      p.done === p.total;
    // When the one reminder went (setup-reminder.ts writes the time).
    const reminded = Number(values.get(`onboarding:reminded:${m.id}`));
    out.set(m.id, {
      state: set ? "set" : m.lastSeenAt === null ? "invited" : "partial",
      done: p.done,
      total: p.total,
      ...(!set && p.stalled ? { stalled: p.stalled } : {}),
      ...(reminded > 0 ? { remindedAt: new Date(reminded).toISOString() } : {}),
    });
  }
  return out;
}

/**
 * A comment thread was added to `artifactId`: if it is somebody's seeded
 * Welcome, remember it is no longer untouched (the thread lives in the page's
 * own store, which SQL cannot see). Never throws.
 */
export async function markWelcomeTouched(
  env: Env,
  artifactId: string,
): Promise<void> {
  try {
    await stmt(
      env.DB,
      `insert into settings (key, value)
       select '${TOUCHED_PREFIX}' || a.id, ?2 from artifacts a
       where a.id = ?1 and exists (select 1 from settings s
         where s.key = '${WELCOME_PREFIX}' || a.owner_id
           and json_extract(s.value, '$.artifactId') = a.id)
       on conflict (key) do nothing`,
    )
      .bind(artifactId, String(Date.now()))
      .run();
  } catch (e) {
    logWarn("welcome_touched_failed", {
      code: e instanceof Error ? e.name : "error",
    });
  }
}

/** #2577: the person was asked about "listens to". The first time is kept; a repeat changes nothing. */
export async function markListensAsked(
  env: Env,
  userId: string,
): Promise<void> {
  await stmt(env.DB, SET)
    .bind(listensAskedKey(userId), String(Date.now()))
    .run();
}
