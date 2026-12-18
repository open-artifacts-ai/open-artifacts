// Settings > Experimental (#4308): the workspace's beta catalog and the
// Owner/Admin change to it. GET/PATCH R.settingsEarlyAccess, 404 while
// labs.early_access is off, 403 admins_only for members and guests.

import {
  type EarlyAccessFeature,
  type EarlyAccessPatch,
  type EarlyAccessView,
  EarlyAccessViewSchema,
  R,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";
import { qk } from "./queries";

export type { EarlyAccessFeature, EarlyAccessPatch, EarlyAccessView };

export const useEarlyAccess = (enabled = true) =>
  useQuery({
    queryKey: qk.earlyAccess,
    queryFn: ({ signal }) =>
      api.get(R.settingsEarlyAccess, EarlyAccessViewSchema, signal),
    enabled,
    // A 404 (flag off) or 403 (not an admin) won't change on a retry.
    retry: false,
  });

/** `key` and every listed feature that requires it, transitively. */
export function dependentsOf(
  features: readonly EarlyAccessFeature[],
  key: string,
): string[] {
  const out = [key];
  for (let i = 0; i < out.length; i++)
    for (const f of features)
      if (!out.includes(f.key) && f.requires.includes(out[i])) out.push(f.key);
  return out.slice(1);
}

/** Every listed feature `key` requires, transitively, parents first. */
function parentsOf(
  features: readonly EarlyAccessFeature[],
  key: string,
): string[] {
  const out: string[] = [];
  const visit = (k: string) => {
    const f = features.find((x) => x.key === k);
    for (const p of f?.requires ?? []) if (!out.includes(p)) visit(p);
    if (k !== key && !out.includes(k)) out.push(k);
  };
  visit(key);
  return out;
}

/**
 * The view a patch should produce, as the server applies it: turning a
 * feature off turns off what requires it; turning one on turns on what it
 * requires; auto-enroll moves every feature with no stored choice. A row a
 * layer above the workspace decides (`lockedBy`) keeps its state.
 * `outside(key)` answers for a parent the list doesn't carry (GA or paused).
 * The server's answer replaces this as soon as it lands.
 */
export function applyEarlyAccessLocal(
  view: EarlyAccessView,
  patch: EarlyAccessPatch,
  outside: (key: string) => boolean = () => false,
): EarlyAccessView {
  const features = view.features.map((f) => ({ ...f }));
  const get = (k: string) => features.find((f) => f.key === k);
  const free = (f: EarlyAccessFeature) => f.lockedBy === null;
  for (const [key, on] of Object.entries(patch.flags ?? {})) {
    if (!on) {
      for (const k of [key, ...dependentsOf(features, key)]) {
        const f = get(k);
        if (!f) continue;
        f.choice = "off";
        if (free(f)) f.enabled = false;
      }
      continue;
    }
    for (const k of [...parentsOf(features, key), key]) {
      const f = get(k);
      if (!f || !free(f) || (k !== key && f.enabled)) continue;
      f.choice = "on";
      f.enabled = true;
    }
  }
  const autoEnroll = patch.autoEnroll ?? view.autoEnroll;
  // #4336: the Always-on limit moves at once; null (or the default) resets.
  let memoryAlwaysOn = view.memoryAlwaysOn;
  if (memoryAlwaysOn && patch.memoryAlwaysOnLimit !== undefined) {
    const next = patch.memoryAlwaysOnLimit;
    const reset = next === null || next === memoryAlwaysOn.defaultLimit;
    memoryAlwaysOn = {
      ...memoryAlwaysOn,
      limit: reset ? memoryAlwaysOn.defaultLimit : next,
      override: reset ? null : next,
    };
  }
  if (patch.autoEnroll !== undefined)
    // RUNTIME_FLAGS order puts a parent before what requires it.
    for (const f of features) {
      if (!free(f) || f.choice !== null) continue;
      const parentsOn = f.requires.every((p) => {
        const parent = get(p);
        return parent ? parent.enabled : outside(p);
      });
      f.enabled = autoEnroll && parentsOn;
    }
  return {
    autoEnroll,
    features,
    ...(memoryAlwaysOn ? { memoryAlwaysOn } : {}),
  };
}

/**
 * PATCH R.settingsEarlyAccess, optimistic: the page moves on click, takes the
 * server's view as soon as it answers, and rolls back (then resyncs) when the
 * server refuses. /me refetches after every save, so a toggled flag shows up
 * across the dashboard without a reload.
 */
export function useEarlyAccessPatch(outside?: (key: string) => boolean) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: EarlyAccessPatch) =>
      api.send("PATCH", R.settingsEarlyAccess, patch, EarlyAccessViewSchema),
    onMutate: async (patch: EarlyAccessPatch) => {
      await qc.cancelQueries({ queryKey: qk.earlyAccess });
      const before = qc.getQueryData<EarlyAccessView>(qk.earlyAccess);
      if (before)
        qc.setQueryData(
          qk.earlyAccess,
          applyEarlyAccessLocal(before, patch, outside),
        );
      return { before };
    },
    onSuccess: (view, patch) => {
      qc.setQueryData(qk.earlyAccess, view);
      // #4336: the Memory meter and open always-on proposal cards read the
      // limit from the Memory folder's detail; refetch it.
      if (patch.memoryAlwaysOnLimit !== undefined)
        void qc.invalidateQueries({ queryKey: ["folders", "detail"] });
    },
    onError: (_e, _patch, ctx) => {
      if (ctx?.before) qc.setQueryData(qk.earlyAccess, ctx.before);
      void qc.invalidateQueries({ queryKey: qk.earlyAccess });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: qk.me }),
  });
}
