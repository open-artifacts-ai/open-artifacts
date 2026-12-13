import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { FileText, Globe, Lock } from "lucide-react";
import { useState } from "react";
import { ApiClientError } from "../api/client";
import { relativeTime } from "../library/time";
import type { LibraryView } from "../library/viewPreference";
import {
  type Action,
  afterAction,
  host,
  type InboxPage,
  type Incoming,
  inbox,
  inboxKey,
  networkKey,
  sameSender,
  uniqueShares,
  update,
} from "./api";
import { Loading, Retry, Role } from "./Pieces";
import { RemoteViewer } from "./RemoteViewer";

export function useIncoming(uid: string | undefined) {
  const query = useInfiniteQuery({
    queryKey: inboxKey(uid ?? ""),
    enabled: !!uid,
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) => inbox(pageParam, signal),
    getNextPageParam: (last) => last.cursor,
    retry: false,
    gcTime: 0,
  });
  const disabled =
    query.error instanceof ApiClientError &&
    query.error.status === 404 &&
    !query.data;
  const rows = uid && !disabled ? uniqueShares(query.data?.pages ?? []) : [];
  return {
    query,
    rows,
    enabled: !!uid && !disabled,
    count: rows.filter((r) => r.state === "pending").length,
  };
}

export function PendingBadge({ count }: { count: number }) {
  return count > 0 ? (
    <span className="xshare">
      <span className="pill warn">{count} pending</span>
    </span>
  ) : null;
}

type RowProps = {
  row: Incoming;
  grid: boolean;
  open: () => void;
  apply: (row: Incoming, action: Action) => Promise<void>;
};
function ShareItem({ row, grid, open, apply }: RowProps) {
  const [confirm, setConfirm] = useState(false);
  const mutation = useMutation({
    mutationFn: (action: Action) => apply(row, action),
  });
  const pending = row.state === "pending";
  const revoked = row.state === "revoked";
  const source = host(row.issuer);
  const busy = mutation.isPending;
  const who = row.sender ?? "Sender unavailable";
  const removed = row.sender ? `${who} removed your access` : "Access removed";
  const Icon = pending ? Globe : revoked ? Lock : FileText;
  const icon = (
    <span
      className={`row-icon ${pending ? "pending" : revoked ? "revoked" : "remote"}`}
    >
      <Icon size={15} />
    </span>
  );
  const title = <bdi className="row-title">{row.title}</bdi>;
  const meta = (
    <div className="row-meta">
      <span className={revoked ? "x-lost" : !row.sender ? "x-flag" : undefined}>
        {revoked ? removed : who}
      </span>
      <span>·</span>
      <code>{source}</code>
      {!revoked && !grid && (
        <>
          <span>·</span>
          <span>{relativeTime(row.updatedAt)}</span>
        </>
      )}
    </div>
  );
  const act = (action: Action, label: string, style = "", wait = "Saving") => {
    const active = busy && mutation.variables === action;
    return (
      <button
        type="button"
        className={`btn sm ${style}`}
        disabled={busy}
        aria-busy={active}
        onClick={() => mutation.mutate(action)}
      >
        {active ? (
          <span className="x-wait" role="status">
            {wait}
          </span>
        ) : (
          label
        )}
      </button>
    );
  };
  const actions = confirm ? (
    <fieldset className="x-confirm" aria-label="Confirm block">
      <strong>Block all shares from {source}?</strong>
      <div>
        This hides existing shares from everyone on this instance and blocks
        future shares.
      </div>
      <div className="row-actions">
        <button
          type="button"
          disabled={busy}
          className="btn sm"
          onClick={() => {
            setConfirm(false);
            mutation.reset();
          }}
        >
          Cancel
        </button>
        {act("block", "Block instance", "danger", "Blocking")}
      </div>
    </fieldset>
  ) : (
    <div className="row-actions">
      {pending && act("accept", "Accept", "accent", "Accepting")}
      {(pending || revoked) && act("hide", "Hide", "", "Hiding")}
      {pending &&
        (row.sender ? (
          act("block", "Block", "danger", "Blocking")
        ) : (
          <button
            type="button"
            className="btn sm danger"
            disabled={busy}
            onClick={() => {
              mutation.reset();
              setConfirm(true);
            }}
          >
            Block instance
          </button>
        ))}
      {!pending && !revoked && (
        <button type="button" className="btn sm" onClick={open}>
          Open
        </button>
      )}
    </div>
  );
  const error = mutation.isError && (
    <Retry
      title={
        mutation.variables === "block"
          ? row.sender
            ? "Couldn’t block this sender."
            : "Couldn’t block this instance."
          : mutation.variables === "hide"
            ? "Couldn’t hide this share."
            : "Couldn’t accept this share."
      }
      detail={
        pending ? "The share is still pending." : "The share is still visible."
      }
      retry={() => mutation.mutate(mutation.variables)}
    />
  );
  if (grid)
    return (
      <div className={`art-card${revoked ? " revoked" : ""}`}>
        <div className="art-thumb">
          {revoked ? (
            <>
              {icon}
              <span className="x-lost">{removed}</span>
            </>
          ) : (
            <div className="art-thumb-h">{row.title}</div>
          )}
        </div>
        <div className="art-body">
          {title}
          {!revoked && (
            <>
              {meta}
              <div className="row-title-line">
                <Role row={row} />
              </div>
            </>
          )}
          {actions}
          {error}
        </div>
      </div>
    );
  return (
    <div className={`list-row${revoked ? " revoked" : ""}`}>
      <div className="row-left">
        {icon}
        <div className="row-info">
          <div className="row-title-line">
            {title}
            {!revoked && <Role row={row} />}
          </div>
          {meta}
        </div>
      </div>
      {actions}
      {error}
    </div>
  );
}

export function Shared({
  incoming,
  uid,
  view,
  localEmpty,
}: {
  incoming: ReturnType<typeof useIncoming>;
  uid: string;
  view: LibraryView;
  localEmpty: boolean;
}) {
  const { query: q, rows, count } = incoming;
  const [id, setId] = useState<string | null>(null);
  const client = useQueryClient();
  const key = inboxKey(uid);
  async function change(transform: (items: Incoming[]) => Incoming[]) {
    await client.cancelQueries({ queryKey: key });
    client.setQueryData<InfiniteData<InboxPage>>(
      key,
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((p) => ({ ...p, items: transform(p.items) })),
        },
    );
  }
  async function apply(row: Incoming, action: Action) {
    await update(row.id, action);
    await change((items) => afterAction(items, row, action));
  }
  const active = rows.find((item) => item.id === id);
  const section = (pending: boolean) =>
    rows
      .filter((r) => (r.state === "pending") === pending)
      .map((row) => (
        <ShareItem
          key={row.id}
          row={row}
          open={() => setId(row.id)}
          apply={apply}
          grid={!pending && view === "grid"}
        />
      ));
  const next = () => void q.fetchNextPage();
  const accepted = rows.length - count;
  return (
    <div className="xshare">
      <div className="x-stack">
        {!q.data ? (
          q.isError ? (
            <Retry
              title="Couldn’t load shared pages."
              detail="Check your connection and try again."
              retry={() => void q.refetch()}
            />
          ) : (
            <Loading />
          )
        ) : (
          <>
            {count > 0 && (
              <>
                <div className="section-bar">
                  <span className="section-label">
                    Pending <span className="pill warn">{count} new</span>
                  </span>
                  <span className="x-dim">Plain text only until accepted</span>
                </div>
                <div className="list-card pending-card">
                  <div className="pending-head">
                    <span>Shares from people you have not worked with yet</span>
                    <span className="sub">
                      Their instance only learns yours if you accept.
                    </span>
                  </div>
                  {section(true)}
                </div>
              </>
            )}
            {accepted > 0 && (
              <>
                <div className="section-bar">
                  <span className="section-label">
                    {view === "grid" ? "Accepted" : "Shared artifacts"} (
                    {accepted})
                  </span>
                </div>
                <div className={view === "grid" ? "art-grid" : "list-card"}>
                  {section(false)}
                </div>
              </>
            )}
            {q.isFetchNextPageError ? (
              <Retry
                title="Couldn’t load more shares."
                detail="Your current list is still available."
                retry={next}
              />
            ) : q.hasNextPage ||
              (q.data.pages.length > 1 && rows.length > 0) ? (
              <div className="x-more">
                <span role="status">
                  {rows.length
                    ? (q.hasNextPage ? "" : "All ") +
                      rows.length +
                      " shares shown"
                    : "No visible shares in this batch."}
                </span>
                {q.hasNextPage && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={q.isFetchingNextPage}
                    aria-busy={q.isFetchingNextPage}
                    onClick={next}
                  >
                    {q.isFetchingNextPage ? (
                      <span className="x-wait">Loading more</span>
                    ) : (
                      "Load more"
                    )}
                  </button>
                )}
              </div>
            ) : null}
            {rows.length === 0 && !q.hasNextPage && localEmpty && (
              <div className="s-card x-empty">
                <strong>Nothing shared with you yet</strong>
                <span>
                  Artifacts others share with you, from this workspace or
                  another Open Artifacts instance, appear here.
                </span>
              </div>
            )}
          </>
        )}
        {active && (
          <RemoteViewer
            key={active.id}
            row={active}
            back={() => setId(null)}
            hide={() => apply(active, "hide")}
            saved={async (allow) => {
              await change((items) =>
                items.map((item) =>
                  sameSender(item, active) ? { ...item, network: allow } : item,
                ),
              );
              void client.invalidateQueries({ queryKey: networkKey(uid) });
            }}
          />
        )}
      </div>
    </div>
  );
}
