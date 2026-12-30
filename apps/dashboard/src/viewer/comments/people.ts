// Client helpers for person @mentions; the server shapes are in @oa/shared.
import {
  type ArtifactAgent,
  type CommentAuthor,
  type CommentMention,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  MENTION_CANDIDATES_Q_MAX,
  type MentionCandidate,
  MentionCandidatesSchema,
  PassCandidatesSchema,
  PersonHandleSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { api } from "../../api/client";

/** Keep the public token separate from the identity shown to the sender.
 * #3565 supplies an unnamed invitee's address to authorized members only.
 * It must never become part of the draft or the posted body (#3718). */
function mentionIdentity(p: CommentAuthor) {
  const raw = p.name.trim();
  const handle =
    p.handle && p.handle !== p.id
      ? PersonHandleSchema.safeParse(p.handle).data
      : undefined;
  const address = raw.normalize("NFKC").includes("@");
  const name = raw && raw !== p.id && !address ? raw : "Member";
  const inviteAddress =
    !handle && p.invited && address && raw !== p.id ? raw : undefined;
  return { name, handle, token: handle ?? name, inviteAddress };
}

export const escapeMention = (t: string) =>
  t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A period can end a sentence or continue a handle, as in @leo.dev.
export const MENTION_END =
  "(?=$|[\\s,;:!?)\\]]|\\.(?!\\.*[\\w-])|-(?=$|\\s)|['\u2019]s(?!\\w))";

type MentionRoster = {
  mentions?: readonly CommentMention[];
  people?: readonly CommentAuthor[];
};

/** An agent, or a person's matching alias with a separate public token. */
export type PostedMention = CommentMention & {
  person?: CommentAuthor;
  token?: string;
  /** Additional case-insensitive token aliases (e.g. fallback `@Assistant` when renamed). */
  aliases?: readonly string[];
};

/** Match what was written, including old names and handles. The chip always
 * uses the person's current public token. Never turn an alias into a second
 * recipient just because its case differs. */
export const mentionsWithPeople = (c: MentionRoster): PostedMention[] => [
  ...(c.mentions ?? []).map((m) =>
    (m.hosted === true || m.key === HOSTED_AI_AGENT_KEY) &&
    m.name.toLowerCase() !== HOSTED_AI_AGENT_NAME.toLowerCase()
      ? { ...m, aliases: [HOSTED_AI_AGENT_NAME] }
      : m,
  ),
  ...(c.people ?? []).flatMap((p) => {
    const { name, handle, token, inviteAddress } = mentionIdentity(p);
    const person = { ...p, name: inviteAddress ?? name, handle };
    const labels = new Set(
      [p.mentionedAs, p.name, p.handle, token]
        .filter((s): s is string => !!s)
        .map((s) => s.toLowerCase()),
    );
    return [...labels].map((label) => ({
      key: personKey(p),
      name: label,
      person,
      token,
    }));
  }),
];

export type MentionPart = {
  at: number;
  end: number;
  face?: PostedMention;
  text: string;
};

/** Resolve all plain text in a comment together. Separate paragraphs and
 * emphasis can split identical invite labels across several Markdown runs. */
export function mentionParts(
  runs: readonly string[],
  mentions: readonly PostedMention[],
): MentionPart[][] {
  if (!mentions.length) return [];
  const names = [
    ...new Set(mentions.flatMap((m) => [m.name, ...(m.aliases ?? [])])),
  ]
    .sort((x, y) => y.length - x.length)
    .map(escapeMention);
  const re = new RegExp(`(^|\\s)@(${names.join("|")})${MENTION_END}`, "gi");
  const matches = runs.map((body) => [...body.matchAll(re)]);
  // The server preserves the order of the selected people. Only use that
  // order for anonymous invite labels with a one-to-one match. An opt-out
  // can leave more tokens than people, in which case no card is safe.
  const members = matches.flat().filter((m) => m[2] === "Member");
  return matches.map((row) =>
    row.map((m) => {
      const at = m.index + (m[1]?.length ?? 0);
      const end = at + 1 + (m[2]?.length ?? 0);
      // The chip is text, so it has only a name: two agents sharing it are
      // ambiguous and get no face rather than the wrong one.
      const label = (m[2] ?? "").toLowerCase();
      const same = mentions.filter(
        (x) =>
          x.name.toLowerCase() === label ||
          (x.aliases?.some((a) => a.toLowerCase() === label) ?? false),
      );
      // A person's display-name alias shouldn't shadow an actual agent or handle.
      const primary = same.filter(
        (x) =>
          !x.person ||
          x.token?.toLowerCase() === label ||
          x.person.mentionedAs?.toLowerCase() === label,
      );
      const choices = primary.length ? primary : same;
      const isMember =
        m[2] === "Member" &&
        choices.every(
          (x) =>
            x.person?.mentionedAs === "Member" ||
            (x.person?.invited && x.token === "Member"),
        );
      const face = isMember
        ? members.length === choices.length
          ? choices[members.indexOf(m)]
          : undefined
        : choices.length === 1
          ? choices[0]
          : undefined;
      const text = `@${face?.token ?? m[2]}`;
      return { at, end, face, text };
    }),
  );
}

/** The collapsed Ask and suggestion previews are plain text. */
export function plainMentionText(body: string, parts: readonly MentionPart[]) {
  let text = "";
  let last = 0;
  for (const part of parts) {
    text += body.slice(last, part.at) + part.text;
    last = part.end;
  }
  return text + body.slice(last);
}

export function plainCommentText(c: MentionRoster & { body: string }) {
  if (!c.people?.length) return c.body;
  const [parts] = mentionParts([c.body], mentionsWithPeople(c));
  return plainMentionText(c.body, parts ?? []);
}

/** A person in the composer's mention list: keyed apart from agents. */
export const PERSON_KEY = "person:";
export const isPersonKey = (k: string) => k.startsWith(PERSON_KEY);
export const personId = (k: string) => k.slice(PERSON_KEY.length);
export const personKey = (p: CommentAuthor) => `${PERSON_KEY}${p.id ?? ""}`;

/** A picked person or candidate as the entry the @-text matching and picker work on. */
export type MentionEntry = ArtifactAgent & {
  personName?: string;
  inviteAddress?: string;
  /** Position of a picked person in this draft, even if labels coincide. */
  pickedAt?: number;
  canRead?: boolean;
  invited?: boolean;
  me?: boolean;
};

/** A role entry in the mention list is keyed apart from sessions and people. */
export const ROLE_KEY = "role:";
export const isRoleKey = (k: string) => k.startsWith(ROLE_KEY);

/** The picker, mirror and notification menu share the same token. */
export function personAsAgent(p: MentionCandidate): MentionEntry {
  const { name, handle, token, inviteAddress } = mentionIdentity(p);
  return {
    key: personKey(p),
    name: token,
    personName: handle ? name : undefined,
    inviteAddress,
    canRead: p.canRead,
    invited: p.invited,
    me: p.me,
    online: false,
  };
}

/** The ids that go in `people` for the people named in the text. */
export const peopleIds = (keys: readonly string[]) =>
  keys.filter(isPersonKey).map(personId);

/** A value that settles `ms` after it stops changing. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * The people matching `q` (debounced). Each new query cancels the one before
 * (its signal), and only the answer for the query shown is ever used. A
 * failure, or a server without the route, just means no people.
 */
export function useMentionCandidates(
  id: string,
  q: string | null,
  enabled: boolean,
  threadId?: string,
  passCommentId?: string,
  decidersOnly = false,
): { items: MentionCandidate[]; settled: boolean } {
  const open = enabled && q !== null;
  const typed = q?.trim() ?? "";
  const debounced = useDebounced(typed, 150);
  // #3432: bare `@` (`typed === ""`) fetches immediately and is cached per page
  // (or per thread when replying to a thread with other people so the server
  // supplies authoritative `canRead` for every thread participant).
  const isBare = open && typed === "";
  const settled = isBare ? "" : debounced;
  const scope = isBare && threadId ? threadId : "";
  const ask =
    open &&
    (isBare || (settled !== "" && settled === typed)) &&
    settled.length <= MENTION_CANDIDATES_Q_MAX;
  const res = useQuery<z.infer<typeof MentionCandidatesSchema>>({
    enabled: ask,
    queryKey: [
      "mention-candidates",
      id,
      settled,
      scope,
      ...(decidersOnly ? ["deciders"] : []),
      ...(passCommentId ? [threadId, passCommentId] : []),
    ],
    retry: false,
    staleTime: isBare ? 5 * 60_000 : 30_000,
    queryFn: ({ signal }) =>
      api.send(
        "POST",
        R.artifactMentionCandidates(id),
        {
          q: settled,
          ...(decidersOnly ? { decidersOnly: true } : {}),
          ...(scope ? { threadId: scope } : {}),
          ...(passCommentId && threadId
            ? { passFor: { threadId, commentId: passCommentId } }
            : {}),
        },
        MentionCandidatesSchema,
        signal,
      ),
  });
  const tooLong = typed.length > MENTION_CANDIDATES_Q_MAX;
  return {
    items: ask && res.data ? res.data.items : [],
    settled:
      (open && tooLong) ||
      (ask && !res.isFetching && (res.isSuccess || res.isError)),
  };
}

export function usePassCandidates(
  id: string,
  threadId: string,
  commentId: string,
  moves: number,
) {
  return useQuery({
    queryKey: ["pass-candidates", id, threadId, commentId, moves],
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      api.send(
        "POST",
        R.artifactMentionCandidates(id),
        { q: "", passFor: { threadId, commentId, rows: true } },
        PassCandidatesSchema,
        signal,
      ),
  });
}
