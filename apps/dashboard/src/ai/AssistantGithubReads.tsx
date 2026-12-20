import { IdSchema, R } from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";
import { Switch } from "../settings/spaces/Switch";
import "./assistantGithubReads.css";

const setting = z.object({
  revision: IdSchema.nullable(),
  enabled: z.boolean(),
  available: z.boolean(),
});
type Setting = z.infer<typeof setting>;

const copy = {
  off: "Off",
  on: "On for your Assistant",
  revoking: "Turning off…",
  revoked: "Off · Access revoked",
  loading: "Checking access…",
  saving: "Turning on…",
  error: "Couldn’t load your setting.",
  failed: "Couldn’t turn on access. It’s still off.",
  kept: "Couldn’t revoke access. It’s still on.",
  unknown: "We couldn’t confirm the change. Check your setting.",
  empty: "No connected repositories are available to you.",
  unavailable: "On · No repositories are currently available to you.",
};

export function AssistantGithubReads({ owner }: { owner: string }) {
  const id = useId();
  const client = useQueryClient();
  const queryKey = ["ai", "github-reads", owner] as const;
  const [notice, setNotice] = useState<
    "revoked" | "unknown" | "kept" | "failed" | null
  >(null);
  const locked = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const read = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.get(R.aiGithubReads, setting, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const write = useMutation({
    mutationFn: async (current: Setting) => {
      await client.cancelQueries({ queryKey, exact: true });
      const result = await api.send(
        "PATCH",
        R.aiGithubReads,
        { enabled: !current.enabled, revision: current.revision },
        setting,
      );
      if (
        result.enabled === current.enabled ||
        result.revision === current.revision
      )
        throw Error("Status unknown");
      return result;
    },
    retry: false,
    onSuccess: (result) => {
      client.setQueryData(queryKey, result);
      setNotice(result.enabled ? null : "revoked");
    },
    onError: (err, previous) => {
      // Only a definitive refusal preserves the previous state. A conflict,
      // lost response or malformed receipt needs a new read before retrying.
      setNotice(
        err instanceof ApiClientError && [400, 403, 429].includes(err.status)
          ? previous.enabled
            ? "kept"
            : "failed"
          : "unknown",
      );
    },
    onSettled: () => {
      locked.current = false;
    },
  });
  const change = () => {
    if (
      !read.data ||
      (!read.data.enabled && !read.data.available) ||
      locked.current ||
      read.isFetching ||
      notice === "unknown"
    )
      return;
    restoreFocus.current = !!root.current?.contains(document.activeElement);
    locked.current = true;
    setNotice(null);
    write.mutate(read.data);
  };
  const enabled = read.data?.enabled ?? false;
  const state =
    read.isFetching || read.isPending
      ? "loading"
      : read.isError
        ? "error"
        : write.isPending
          ? enabled
            ? "revoking"
            : "saving"
          : (notice ??
            (read.data.available
              ? enabled
                ? "on"
                : "off"
              : enabled
                ? "unavailable"
                : "empty"));
  const placeholder =
    state === "loading" || state === "error" || state === "unknown";
  const issue =
    state === "error" ||
    state === "unknown" ||
    state === "failed" ||
    state === "kept";
  const retry = () => {
    if (!placeholder) return change();
    restoreFocus.current = !!root.current?.contains(document.activeElement);
    setNotice(null);
    void read.refetch();
  };
  // A disabled or replaced button may lose focus while a change is pending.
  // Leave the user alone if they moved to a different control.
  useLayoutEffect(() => {
    if (!restoreFocus.current || read.isFetching || write.isPending) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body)
      root.current
        ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
        ?.focus({ preventScroll: true });
  }, [read.isFetching, write.isPending]);
  return (
    <div ref={root} className="oa-github-grant">
      <div className="grant-row">
        {placeholder ? (
          <>
            <i aria-hidden="true" />
            <b>GitHub repo reads</b>
          </>
        ) : (
          <>
            <Switch
              id={id}
              label="GitHub repo reads for Assistant"
              describedBy={`${id}-help ${id}-status`}
              checked={enabled}
              disabled={write.isPending || (!enabled && !read.data?.available)}
              onChange={change}
            />
            <label htmlFor={id}>GitHub repo reads</label>
          </>
        )}
      </div>
      <p id={`${id}-help`}>
        Let @Assistant read pull requests, checks, releases, files and diffs in
        connected GitHub repositories you can read.
      </p>
      <div className="grant-row">
        <span
          role="status"
          id={`${id}-status`}
          className={issue ? "grant-error" : undefined}
        >
          {copy[state]}
        </span>
        {issue && (
          <button type="button" className="grant-retry" onClick={retry}>
            {state === "unknown" ? "Check status" : "Retry"}
          </button>
        )}
      </div>
    </div>
  );
}
