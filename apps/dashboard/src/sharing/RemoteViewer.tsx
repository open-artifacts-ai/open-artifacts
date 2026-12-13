import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronLeft, FileText, Globe, Lock, ShieldOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { ApiClientError } from "../api/client";
import { consent, host, type Incoming, openPage } from "./api";
import { Bars, Retry, Role } from "./Pieces";

type Props = {
  row: Incoming;
  back: () => void;
  hide: () => Promise<void>;
  saved: (allow: boolean) => Promise<void>;
};
export function RemoteViewer({ row, back, hide, saved }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);
  // A frame ticket is single-view state. Never reuse one across opens or
  // consent changes, and never attach the local artifact bridge.
  const open = useQuery({
    queryKey: ["xshare-frame", row.id, row.network],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => openPage(row.id, signal),
    enabled: row.state === "accepted",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const change = useMutation({
    mutationFn: async (allow: boolean) => {
      await consent(row.id, allow);
      await saved(allow);
    },
  });
  const remove = useMutation({ mutationFn: hide, onSuccess: back });
  const revoked =
    row.state === "revoked" ||
    (open.error instanceof ApiClientError && open.error.status === 404);
  const source = host(row.issuer);
  const who = row.sender;
  const allowed = row.network;
  const toggle = () => change.mutate(!allowed);
  const ticket = revoked ? undefined : open.data;
  const fullscreen = () => {
    const el = dialog.current?.querySelector("iframe");
    if (el?.requestFullscreen) void el.requestFullscreen().catch(() => {});
  };
  return (
    <dialog
      ref={dialog}
      onCancel={back}
      aria-label={row.title}
      className="x-dialog"
    >
      <div className="viewer-shell">
        <div className="viewer-crumbs">
          <button
            type="button"
            className="x-back inline-flex items-center"
            onClick={back}
          >
            <ChevronLeft size={13} />
            Shared with me
          </button>
          <span>/</span>
          <span>{row.title}</span>
        </div>
        <header className="viewer-bar">
          <div className="vb-left">
            <FileText size={16} />
            <h1 className="vb-title">{row.title}</h1>
            <span className="pill acc mono">
              <Globe size={11} />
              From {source}
            </span>
            <Role row={row} />
            <span className="x-dim">
              {who ? `Shared by ${who}` : "Sender unavailable"}
            </span>
          </div>
          {revoked ? (
            <button type="button" className="btn sm" onClick={back}>
              Back to Shared with me
            </button>
          ) : (
            ticket && (
              <div className="vb-right">
                {who && (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={change.isPending || change.isError}
                    onClick={toggle}
                  >
                    {allowed ? "Consent saved" : "Outbound network off"}
                  </button>
                )}
                <span className="btn sm">
                  {ticket.version ? `v${ticket.version} · Current` : "Current"}
                </span>
                {document.fullscreenEnabled && (
                  <button type="button" className="btn sm" onClick={fullscreen}>
                    Full screen
                  </button>
                )}
              </div>
            )
          )}
        </header>
        {ticket && (
          <section
            aria-label="Network preference"
            className={`net-banner${allowed ? " allowed" : ""}`}
          >
            <div className="net-left">
              <ShieldOff size={15} />
              <span>
                <strong>
                  {!who
                    ? "Sender unavailable"
                    : allowed
                      ? "Network preference saved"
                      : "Outbound network off"}
                  .
                </strong>{" "}
                {!who
                  ? "Network consent needs a verified sender. External media stays blocked."
                  : allowed
                    ? `Your preference is saved for pages from ${who} on ${source}. External media stays blocked in this viewer.`
                    : `External media is blocked. Saving a preference for ${who} on ${source} will not load it in this viewer.`}
              </span>
            </div>
            {who &&
              (change.isError ? (
                <Retry
                  title={
                    allowed
                      ? "Couldn’t turn off consent."
                      : "Couldn’t save consent."
                  }
                  detail={
                    allowed
                      ? "Consent is still saved."
                      : "Outbound network is still off."
                  }
                  retry={toggle}
                />
              ) : (
                <div className="row-actions">
                  <button
                    type="button"
                    className={`btn sm${allowed ? "" : " accent"}`}
                    disabled={change.isPending}
                    onClick={toggle}
                  >
                    {change.isPending ? (
                      <span className="x-wait">Saving</span>
                    ) : allowed ? (
                      "Turn off consent"
                    ) : (
                      "Save consent"
                    )}
                  </button>
                </div>
              ))}
          </section>
        )}
        <div className="viewer-stage">
          {revoked ? (
            <div className="revoked-stage" role="alert">
              <span className="revoked-ic">
                <Lock size={22} />
              </span>
              <h2>{who ? `${who} removed your access` : "Access removed"}</h2>
              <p>
                You no longer have permission to open{" "}
                <strong>{row.title}</strong> on <code>{source}</code>. Access is
                checked live on every open.
              </p>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn dark"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  Hide from Shared with me
                </button>
                <button type="button" className="btn" onClick={back}>
                  Back to Library
                </button>
              </div>
              {remove.isError && (
                <Retry
                  title="Couldn’t hide this share."
                  detail="The share is still visible."
                  retry={() => remove.mutate()}
                />
              )}
            </div>
          ) : open.isError ? (
            <section className="x-failpage" role="alert">
              <h2>Couldn’t open this page</h2>
              <p>
                We couldn’t reach <code>{source}</code>. Try again or return to
                your shared pages.
              </p>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn sm accent"
                  onClick={() => void open.refetch()}
                >
                  Retry
                </button>
                <button type="button" className="btn sm" onClick={back}>
                  Back to Shared with me
                </button>
              </div>
            </section>
          ) : ticket ? (
            <iframe
              className="remote-doc"
              title={row.title}
              sandbox=""
              referrerPolicy="no-referrer"
              src={ticket.url}
            />
          ) : (
            <div className="remote-doc" aria-busy="true">
              <div className="x-dim">
                <span className="x-wait">Opening shared page</span>
              </div>
              <Bars width="46%" />
              <Bars width="96%" />
              <Bars width="90%" />
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
