import { MAX_FILTER_OWNERS, OwnerCandidatesSchema, R } from "@oa/shared";
import { Input } from "@oa/ui/shadcn";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { useMe } from "../auth/useMe";
import { AuthorFace } from "../viewer/comments/AuthorFace";
import { useDebounced } from "../viewer/comments/people";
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
  const toggle = (id: string) => {
    const next = selected.includes(id)
      ? selected.filter((v) => v !== id)
      : [...selected, id];
    const onlyMe = next.length === 1 && next[0] === meId;
    change({
      owners: onlyMe ? undefined : next.join(",") || undefined,
      owner: onlyMe ? "me" : undefined,
    });
  };
  return (
    <div className="grid gap-1">
      <Input
        aria-label="Find owners"
        placeholder="Name or @handle"
        maxLength={40}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {settled === query.trim() &&
        candidates.data?.items.map((person) => (
          <button
            type="button"
            className="flex items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted aria-pressed:bg-accent"
            key={person.id}
            aria-pressed={selected.includes(person.id)}
            disabled={
              selected.length >= MAX_FILTER_OWNERS &&
              !selected.includes(person.id)
            }
            onClick={() => toggle(person.id)}
          >
            <AuthorFace
              a={{
                kind: "user",
                me: person.id === meId,
                id: person.id,
                name: person.name,
                handle: person.handle ?? undefined,
              }}
              small
            />
            <span>
              {person.id === meId ? "Me" : person.name}
              {person.handle && (
                <span className="ml-1 text-muted-foreground">
                  @{person.handle}
                </span>
              )}
            </span>
            {selected.includes(person.id) && (
              <span aria-hidden="true" className="ml-auto">
                ✓
              </span>
            )}
          </button>
        ))}
      {candidates.isSuccess && !candidates.data.items.length && (
        <span className="text-sm text-muted-foreground">
          No matching owners
        </span>
      )}
      {candidates.isError && <span role="alert">Couldn’t load owners.</span>}
    </div>
  );
}
