// Client helpers for person @mentions; the server shapes are in @oa/shared.
import {
  type ArtifactAgent,
  type Comment,
  type CommentAuthor,
  type CommentMention,
  MENTION_CANDIDATES_Q_MAX,
  type MentionCandidate,
  MentionCandidatesSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { api } from "../../api/client";

/** Labels for the pass picker and its history, including people who have since left the ask. */
export function handoffLabels(
  ask: NonNullable<Comment["ask"]>,
  choices: CommentAuthor[] = [],
) {
  const people = [
    ...ask.to,
    ...choices,
    ...(ask.handoffs ?? []).flatMap((m) => [m.from, m.to]),
  ];
  return (person: CommentAuthor) => {
    if (person.handle) return `${person.name} @${person.handle}`;
    const ambiguous =
      person.name === "Member" ||
      people.some((p) => p.name === person.name && p.id !== person.id);
    return ambiguous && person.id
      ? `${person.name} · ${person.id}`
      : person.name;
  };
}

/** A comment's mentions as the text chips draw them: its agents, then its people (with their initials). */
export const mentionsWithPeople = (c: {
  mentions?: readonly CommentMention[];
  people?: readonly CommentAuthor[];
}): (CommentMention & { person?: CommentAuthor })[] => [
  ...(c.mentions ?? []),
  ...(c.people ?? []).flatMap((p) =>
    [...new Set([p.mentionedAs ?? p.name, p.name])].map((name) => ({
      key: personAsAgent(p).key,
      name,
      person: p,
    })),
  ),
];

/** A person in the composer's mention list: keyed apart from agents. */
export const PERSON_KEY = "person:";
export const isPersonKey = (k: string) => k.startsWith(PERSON_KEY);
export const personId = (k: string) => k.slice(PERSON_KEY.length);

/** A picked person or candidate as the entry the @-text matching and picker work on. */
export type MentionEntry = ArtifactAgent & {
  personName?: string;
  canRead?: boolean;
  invited?: boolean;
};

/** A picked person as the entry the @-text matching works on (by name). */
export const personAsAgent = (p: MentionCandidate): MentionEntry => ({
  key: `${PERSON_KEY}${p.id ?? p.name}`,
  name: p.handle ?? p.name,
  ...(p.handle ? { personName: p.name } : {}),
  ...(p.canRead === false ? { canRead: false } : {}),
  ...(p.invited ? { invited: true } : {}),
  online: false,
});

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
          ...(scope ? { threadId: scope } : {}),
          ...(passCommentId && threadId
            ? { passFor: { threadId, commentId: passCommentId } }
            : {}),
        },
        MentionCandidatesSchema,
        signal,
      ),
  });
  return {
    items: ask && res.data ? res.data.items : [],
    settled: ask && !res.isFetching && (res.isSuccess || res.isError),
  };
}
