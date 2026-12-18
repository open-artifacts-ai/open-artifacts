import {
  AGENT_RUN_LIMIT,
  AGENT_UNAVAILABLE,
  type AgentActionRequest,
  AgentActionsSchema,
  type AgentReceipt,
  type AgentRun,
  type AgentStatus,
  type ArtifactSummary,
  agentRunDone,
  R,
  type VersionInfo,
} from "@oa/shared";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiClientError, api } from "../../api/client";
import { BUS_POLL_MS } from "../../api/queries";
import type { BridgeOptions, createBridge } from "../bridge";
import { AgentActionSheet } from "./AgentActionSheet";
import { AgentRunPill, type CancelReview, unavailable } from "./AgentRunPill";

type Feed = { status: AgentStatus; runs: AgentReceipt[] };
type Review = {
  proposal: AgentActionRequest;
  signal: AbortSignal;
  finish: (run?: AgentRun) => void;
};
type AgentCallbacks = Required<
  Pick<
    BridgeOptions,
    "onAgentStatus" | "onAgentRequest" | "onAgentCancel" | "onAgentRecent"
  >
>;
export type AgentController = AgentCallbacks & {
  version: number;
  receive: (run: AgentReceipt) => void;
  sync: () => void;
};
type ControllerRef = RefObject<AgentController | null>;

/** Each version owns its own sandbox. Only the shown layer registers a host. */
export function agentBridge(ref: ControllerRef, version: number) {
  const host = () => (ref.current?.version === version ? ref.current : null);
  return {
    agentActionsEnabled: () => !!host(),
    onAgentStatus: () =>
      host()?.onAgentStatus() ?? Promise.resolve(AGENT_UNAVAILABLE),
    onAgentRecent: () => host()?.onAgentRecent() ?? Promise.resolve([]),
    onAgentRequest: (proposal, signal) =>
      host()?.onAgentRequest(proposal, signal) ?? Promise.reject(unavailable()),
    onAgentCancel: (id) =>
      host()?.onAgentCancel(id) ?? Promise.reject(unavailable()),
  } satisfies AgentCallbacks & Pick<BridgeOptions, "agentActionsEnabled">;
}

function frameRun({ threadId: _, ...run }: AgentReceipt): AgentRun {
  return run;
}

/** A publish or cancel can beat Send's response or an older list read.
 * Preserve terminal receipts and never roll Working back to Delivered. */
export function mergeAgentRuns(
  previous: AgentReceipt[],
  incoming: AgentReceipt[],
) {
  const runs = new Map(previous.map((run) => [run.runId, run]));
  for (const run of incoming) {
    const old = runs.get(run.runId);
    if (
      old &&
      (old.updatedAt > run.updatedAt ||
        (agentRunDone(old) && (old.state !== run.state || !run.threadId)) ||
        (run.state === "queued" && old.state !== "queued") ||
        (old.state === "working" && run.state === "delivered"))
    )
      continue;
    runs.set(run.runId, run);
  }
  return [...runs.values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, AGENT_RUN_LIMIT);
}

export function AgentActionHost({
  controller,
  bridge,
  artifact,
  version,
  viewerId,
  author,
  onView,
  onReview,
}: {
  controller: ControllerRef;
  bridge: RefObject<ReturnType<typeof createBridge> | null>;
  artifact: ArtifactSummary;
  version: number;
  viewerId: string;
  author?: VersionInfo["createdBy"];
  onView: (version: number) => void;
  onReview: () => void;
}) {
  const { id } = artifact;
  const client = useQueryClient();
  const cancel = useRef<CancelReview | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const pending = useRef<Review | null>(null);
  const [sent, setSent] = useState<{ id: string; name: string }>();
  const [dismissed, setDismissed] = useState<string>();
  const forwarded = useRef<AgentReceipt | null>(null);
  const key = ["agent-actions", id, viewerId] as const;
  const read = queryOptions({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const before = client.getQueryData<Feed>(key);
      const feed = await api.get(
        R.agentActions(id),
        AgentActionsSchema,
        signal,
      );
      // Respect expiry and eviction on the server. Keep only the receipts
      // changed locally while this read was in flight, plus matching ids.
      const local = client
        .getQueryData<Feed>(key)
        ?.runs.filter(
          (run) =>
            !before?.runs.includes(run) ||
            feed.runs.some((r) => r.runId === run.runId),
        );
      return { ...feed, runs: mergeAgentRuns(local ?? [], feed.runs) };
    },
    gcTime: 0,
    staleTime: BUS_POLL_MS,
    retry: false,
  });
  const feed = useQuery({
    ...read,
    refetchInterval: (q) =>
      review || q.state.data?.runs.some((run) => !agentRunDone(run))
        ? BUS_POLL_MS
        : false,
  });
  const status = feed.isError
    ? AGENT_UNAVAILABLE
    : (feed.data?.status ?? AGENT_UNAVAILABLE);
  const revoked =
    feed.error instanceof ApiClientError &&
    [401, 403, 404, 410].includes(feed.error.status);
  const recent = feed.data?.runs[0];
  const visible =
    recent && recent.runId !== dismissed && recent.version === version;
  const current = artifact.currentVersion === version;
  const forward = useCallback(
    (run?: AgentReceipt) => {
      if (run?.version !== version || forwarded.current === run) return;
      forwarded.current = run;
      bridge.current?.setAgentRun(frameRun(run));
    },
    [bridge, version],
  );
  function receive(run: AgentReceipt) {
    const updated = client.setQueryData<Feed>(key, (prev) => ({
      status: prev?.status ?? AGENT_UNAVAILABLE,
      runs: mergeAgentRuns(prev?.runs ?? [], [run]),
    }));
    // The following version event can revoke the old frame. Forward its
    // terminal update synchronously while that version is still current.
    forward(updated?.runs[0]);
  }

  useEffect(() => {
    bridge.current?.setAgentStatus(status);
  }, [bridge, status]);
  useEffect(() => forward(recent), [forward, recent]);

  useLayoutEffect(() => () => pending.current?.finish(), []);
  useLayoutEffect(() => {
    // A transient read failure disables Send without discarding the edits.
    // A revoked grant or a version change ends the review immediately.
    if (
      !current ||
      revoked ||
      (!feed.isError && status.state === "unavailable")
    )
      pending.current?.finish();
  }, [current, revoked, feed.isError, status.state]);

  // The runtime's read methods are privacy-safe even when the flag or
  // permission has been withdrawn since the last confirmed page read.
  const readFeed = (fresh = false) =>
    client
      .fetchQuery(fresh || feed.isError ? { ...read, staleTime: 0 } : read)
      .catch(() => ({ status: AGENT_UNAVAILABLE, runs: [] }));

  useImperativeHandle(controller, () => ({
    version,
    receive,
    sync: () => {
      void feed.refetch({ cancelRefetch: false });
    },
    onAgentStatus: async () => (await readFeed()).status,
    onAgentRecent: async () => (await readFeed()).runs.map(frameRun),
    onAgentCancel: async (id) => {
      if (!current || !cancel.current || pending.current) throw unavailable();
      return frameRun(await cancel.current(id));
    },
    onAgentRequest: async (proposal, signal) => {
      const latest = await readFeed(true);
      if (
        signal.aborted ||
        document.hidden ||
        !current ||
        controller.current?.version !== version ||
        latest.status.state === "unavailable" ||
        latest.runs.some((run) => !agentRunDone(run)) ||
        pending.current ||
        // Share stays mounted while it animates out after opting in.
        document.querySelector(
          'dialog[open],[role="dialog"]:not([data-slot="popover-content"][data-state="closed"]),[role="alertdialog"],[role="menu"]',
        )
      )
        throw unavailable();
      onReview();
      return new Promise<AgentRun>((resolve, reject) => {
        const abort = () => finish();
        const finish = (run?: AgentRun) => {
          if (pending.current?.finish !== finish) return;
          signal.removeEventListener("abort", abort);
          pending.current = null;
          setReview(null);
          if (run) resolve(run);
          else reject(unavailable());
        };
        signal.addEventListener("abort", abort, { once: true });
        pending.current = { proposal, signal, finish };
        setReview(pending.current);
      });
    },
  }));

  if (review && current)
    return (
      <AgentActionSheet
        artifact={artifact}
        version={version}
        viewerId={viewerId}
        author={author}
        proposal={review.proposal}
        status={status}
        signal={review.signal}
        onClose={() => review.finish()}
        onSent={(run, name) => {
          setSent({ id: run.runId, name });
          receive(run);
          review.finish(frameRun(run));
        }}
      />
    );
  if (!visible || revoked) return null;
  return (
    <AgentRunPill
      key={recent.runId}
      artifactId={id}
      run={recent}
      name={sent?.id === recent.runId ? sent.name : undefined}
      onUpdate={receive}
      onDismiss={() => setDismissed(recent.runId)}
      onView={onView}
      cancelRef={cancel}
    />
  );
}
