// Client helpers for person @mentions; the server shapes are in @oa/shared.
import {
  type ArtifactAgent,
  type CommentAuthor,
  type CommentMention,
  MENTION_CANDIDATES_Q_MAX,
  type MentionCandidate,
  MentionCandidatesSchema,
  PassCandidatesSchema,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { z } from "zod";
import { api } from "../../api/client";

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
  me?: boolean;
};

/** A role entry in the mention list is keyed apart from sessions and people. */
export const ROLE_KEY = "role:";
export const isRoleKey = (k: string) => k.startsWith(ROLE_KEY);

/** A picked person as the entry the @-text matching works on (by name). */
export const personAsAgent = (p: MentionCandidate): MentionEntry => ({
  key: `${PERSON_KEY}${p.id ?? p.name}`,
  name: p.handle ?? p.name,
  ...(p.handle ? { personName: p.name } : {}),
  ...(p.canRead === false ? { canRead: false } : {}),
  ...(p.invited ? { invited: true } : {}),
  ...(p.me ? { me: true } : {}),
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
