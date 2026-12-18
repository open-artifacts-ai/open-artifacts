import { type AccessLevel, ASK_TO_MAX, type Member } from "@oa/shared";
import {
  type Access,
  accessLevels,
  callerOf,
  capOfCaller,
  meetsLevel,
} from "../auth/authz.js";
import { pageGranteesRaw } from "../auth/grants.js";
import { capsReads, isGuestRole } from "../auth/policy.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import {
  askMembers,
  type PassLabel,
  type StoredAsk,
} from "../runtime/comments-store.js";
import { publicName } from "./agent-display.js";
import { isGuestUser } from "./mention-guards.js";
import { getUsers } from "./users.js";

const SCAN = 200;

export function eligibleDecider(
  person: Member,
  level: AccessLevel | undefined,
): boolean {
  return (
    !isGuestRole(person.role) &&
    !capsReads(capOfCaller(callerOf(person))) &&
    !!level &&
    meetsLevel(level, "editor")
  );
}

export function passGroup(ask: StoredAsk, asker: string) {
  const labels = new Map<string, PassLabel>();
  for (const move of ask.handoffs ?? []) {
    if (move.toLabel) labels.set(move.to, move.toLabel);
  }
  return { members: [...askMembers(ask, asker)], labels };
}

export type PassGroup = ReturnType<typeof passGroup>;

/** The picker and the pass must resolve the recipient against the same
 * authorized set, even when only one of two people called Sam joins. */
export async function passRoster(
  env: Env,
  artifactId: string,
  me: string,
  group: PassGroup,
  { artifact, personal, allMembersRole }: Access,
) {
  // At ten participants only people already on the ask remain eligible.
  const named = new Map(group.members.map((id, i) => [id, i]));
  // Personal pages need only their owner and explicit/inherited shares.
  // Shared spaces can also grant edit access through space_members, org group
  // mappings, or their all_members_role (bounded by SCAN).
  const possibleEditors =
    group.members.length >= ASK_TO_MAX
      ? group.members
      : !personal && artifact.spaceId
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
                .bind(artifactId, me, artifact.spaceId, SCAN)
                .all<{ id: string }>()
            ).results.map((u) => u.id),
            ...(allMembersRole === "editor" || allMembersRole === "manager"
              ? (
                  await stmt(
                    env.DB,
                    `select u.id from users u
                      where u.status = 'active' and u.id <> ?1
                        and u.role in ('owner', 'admin', 'member')
                        and u.restricted_manual = 0 and u.restricted_sync = 0
                      order by u.name, u.id limit ?2`,
                  )
                    .bind(me, SCAN)
                    .all<{ id: string }>()
                ).results.map((u) => u.id)
              : []),
          ]
        : [
            artifact.ownerId,
            ...(
              await stmt(
                env.DB,
                `select u.id from (${pageGranteesRaw("?1")}) g
                   join users u on lower(u.email) = g.email
                  where u.status = 'active' and u.id <> ?2`,
              )
                .bind(artifactId, me)
                .all<{ id: string }>()
            ).results.map((u) => u.id),
          ];
  const ids = new Set([...possibleEditors, ...named.keys()]);
  ids.delete(me);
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
  // Include the current decider when resolving names, even though they
  // cannot pass to themselves. Only eligible rows leave this function.
  const idsForLabels = new Set([
    ...group.members,
    ...visible.map((u) => u.id).sort(),
  ]);
  return { idsForLabels, visible, guests, named };
}

const nameKey = (name: string) => name.normalize("NFKC").toLowerCase();

function countNames(names: Map<string, string>) {
  const counts = new Map<string, number>();
  for (const name of names.values()) {
    const key = nameKey(name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** One public label per person. Never use an invite address, even for
 * insiders. A saved preference resolves against today's public identity,
 * so a released handle cannot be attributed to its former owner. */
export function passNames(
  ids: Iterable<string>,
  users: Map<string, { name: string | null; handle?: string }>,
  previous: Map<string, PassLabel>,
) {
  const names = new Map<string, string>();
  const labels = new Map<string, PassLabel>();
  for (const id of ids) {
    const user = users.get(id);
    const name = user && publicName(user);
    names.set(id, name ?? "Member");
    if (user?.handle && (!name || previous.get(id) === "handle"))
      labels.set(id, "handle");
  }
  const counts = countNames(names);
  for (const [id, name] of names) {
    const handle = users.get(id)?.handle;
    if (handle && (labels.has(id) || counts.get(nameKey(name)) !== 1)) {
      names.set(id, `@${handle}`);
      labels.set(id, "handle");
    }
  }

  // Reserve existing numbers first. The selected "Member 2" can be the
  // only one who joined. Never shadow a real public name like "Member 1".
  const remaining = countNames(names);
  const taken = new Set(remaining.keys());
  for (const [id, label] of previous) {
    if (
      typeof label !== "number" ||
      !names.has(id) ||
      labels.has(id) ||
      taken.has(`member ${label}`)
    )
      continue;
    names.set(id, `Member ${label}`);
    labels.set(id, label);
    taken.add(`member ${label}`);
  }
  let number = 0;
  for (const [id, name] of names) {
    if (labels.has(id) || remaining.get(nameKey(name)) === 1) continue;
    do {
      number++;
    } while (taken.has(`member ${number}`));
    names.set(id, `Member ${number}`);
    labels.set(id, number);
  }
  return { names, labels };
}
