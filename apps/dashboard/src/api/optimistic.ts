import {
  hashKey,
  type Query,
  type QueryKey,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";

// TanStack serializes requests in a scope, but runs every onMutate immediately.
// Keep one snapshot per cached query. Each response advances that snapshot,
// then we replay the still-pending edits, including edits from other components.
type Layer = (data: unknown) => unknown;
const snapshots = new WeakMap<Query, { base: unknown; pending: Set<Layer> }>();

/** Permission consumers must see the confirmed value even when an optimistic
 * edit and the final response are structurally identical. */
export function useConfirmedData<T>(key: QueryKey) {
  const cache = useQueryClient().getQueryCache();
  const hash = hashKey(key);
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      cache.subscribe((event) => {
        if (event.query.queryHash === hash) onStoreChange();
      }),
    [cache, hash],
  );
  return useSyncExternalStore(subscribe, () => {
    const query = cache.get(hash);
    if (!query) return undefined;
    return (snapshots.get(query)?.base ?? query.state.data) as T | undefined;
  });
}

type Edit<R> = <T>(
  key: QueryKey,
  update: (data: T, result?: R) => T,
  prefix?: boolean,
) => void;

export function useOptimisticMutation<V, R>(options: {
  scope: string;
  mutationFn: (variables: V) => Promise<R>;
  edit: (edit: Edit<R>, variables: V) => void;
  onError?: (error: Error, variables: V) => void;
  onSuccess?: (result: R, variables: V) => void;
}) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: [options.scope],
    scope: { id: options.scope },
    mutationFn: options.mutationFn,
    onMutate: (variables) => {
      const changes: ((success: boolean, result?: R) => void)[] = [];
      const edit: Edit<R> = <T>(
        key: QueryKey,
        update: (data: T, result?: R) => T,
        prefix = false,
      ) => {
        for (const query of client
          .getQueryCache()
          .findAll({ queryKey: key, exact: !prefix })) {
          const { queryKey } = query;
          const current = query.state.data;
          if (current === undefined) continue;
          const apply = (data: unknown) => update(data as T);
          const optimistic = apply(current);
          if (prefix && optimistic === current) continue;
          // Cancellation reverts an in-flight read synchronously.
          void client.cancelQueries({ queryKey, exact: true });
          const state = snapshots.get(query) ?? {
            base: query.state.data,
            pending: new Set<Layer>(),
          };
          snapshots.set(query, state);
          state.pending.add(apply);
          // A failed /me can still have data. Writing it as a success would
          // hide the session error or the server's break-glass challenge.
          const write = (data: unknown) => {
            if (query.state.status === "error") query.setState({ data });
            else client.setQueryData(queryKey, data);
          };
          write(
            query.state.data === current ? optimistic : apply(query.state.data),
          );
          changes.push((success, result) => {
            state.pending.delete(apply);
            if (!state.pending.size) snapshots.delete(query);
            // A sign-out or a cache clear must never resurrect a removed query.
            if (client.getQueryCache().get(query.queryHash) !== query) return;
            if (success) state.base = update(state.base as T, result);
            let next = state.base;
            for (const pending of state.pending) next = pending(next);
            write(next);
          });
        }
      };
      options.edit(edit, variables);
      return changes;
    },
    onSuccess: (result, variables, changes) => {
      for (const finish of changes) finish(true, result);
      options.onSuccess?.(result, variables);
    },
    onError: (error, variables, changes) => {
      for (const finish of changes ?? []) finish(false);
      options.onError?.(error, variables);
    },
  });
}

/** Both ordinary library pages and infinite, filtered lists use the same rows. */
export function mapPages<P extends object>(
  data: P | { pages: P[] },
  update: (page: P) => P,
) {
  if ("pages" in data) {
    const pages = data.pages.map(update);
    return pages.some((page, i) => page !== data.pages[i])
      ? { ...data, pages }
      : data;
  }
  return update(data);
}

export function mapMatching<T>(
  rows: T[],
  matches: (row: T) => boolean,
  update: (row: T) => T,
) {
  return rows.some(matches)
    ? rows.map((row) => (matches(row) ? update(row) : row))
    : rows;
}
