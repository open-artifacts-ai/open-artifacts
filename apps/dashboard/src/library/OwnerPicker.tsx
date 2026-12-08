import { MAX_FILTER_OWNERS, OwnerCandidatesSchema, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { useMe } from "../auth/useMe";
import { initials } from "../viewer/comments/AuthorFace";
import { useDebounced } from "../viewer/comments/people";
import { FilterIcon } from "./icons";
import type { SearchAddress } from "./useSearchQuery";

export function useOwnerCandidates(q: string, owners?: string, enabled = true) {
  const me = useMe();
  return useQuery({
    enabled: enabled && me.status === "authed",
    queryKey: [
      "search-owners",
      me.status === "authed" ? me.me.user.id : null,
      q,
      owners,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (owners) params.set("owners", owners);
      return api.get(
        `${R.searchOwners}?${params}`,
        OwnerCandidatesSchema,
        signal,
      );
    },
  });
}

export function OwnerFace({ name, me }: { name: string; me: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="sf-face"
      data-me={me}
      data-tone={["warm", "green", "plum"][name.length % 3]}
    >
      {initials(name)}
    </span>
  );
}

export function OwnerPicker({
  value,
  change,
}: {
  value: SearchAddress;
  change: (patch: SearchAddress) => void;
}) {
  const me = useMe();
  const meId = me.status === "authed" ? me.me.user.id : undefined;
  const [query, setQuery] = useState("");
  const settled = useDebounced(query.trim(), 150);
  const candidates = useOwnerCandidates(
    settled,
    undefined,
    settled === query.trim(),
  );
  const selected =
    value.owners?.split(",") ?? (value.owner === "me" && meId ? [meId] : []);
  return (
    <>
      <input
        className="sf-inp"
        aria-label="Find owners"
        placeholder="Type a name"
        maxLength={40}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {settled === query.trim() &&
        candidates.data?.items.map((person) => {
          const active = selected.includes(person.id);
          return (
            <button
              type="button"
              className="sf-opt"
              key={person.id}
              aria-pressed={active}
              disabled={!active && selected.length >= MAX_FILTER_OWNERS}
              onClick={() =>
                change(
                  ownerSelection(
                    active
                      ? selected.filter((id) => id !== person.id)
                      : [...selected, person.id],
                    meId,
                  ),
                )
              }
            >
              {active ? (
                <FilterIcon name="check" />
              ) : (
                <span className="sf-cb" />
              )}
              <OwnerFace name={person.name} me={person.id === meId} />
              {person.id === meId ? "Me" : person.name}
            </button>
          );
        })}
      {candidates.isError && <p role="alert">Couldn’t load owners.</p>}
      <p className="sf-footnote">People on this team, like @-mentions.</p>
    </>
  );
}

export function ownerSelection(ids: string[], meId?: string): SearchAddress {
  const onlyMe = ids.length === 1 && ids[0] === meId;
  return {
    owners: onlyMe ? undefined : ids.join(",") || undefined,
    owner: onlyMe ? "me" : undefined,
  };
}
