import type { FolderProjectLink, FolderProjectLinks } from "@oa/shared";
import { ArrowRight } from "lucide-react";
import { ApiClientError } from "../api/client";
import type { LinkQuery, useProjectFiling } from "../api/projectLinks";

type Filing = ReturnType<typeof useProjectFiling>;
const pages = (n: number) => (n === 1 ? "page" : "pages");

function Signal({
  title,
  detail,
  retry,
}: {
  title: string;
  detail: string;
  retry?: () => void;
}) {
  return (
    <div className={`signal${retry ? "" : " warn"}`} role="alert">
      <span>
        <strong>{title}</strong>
        {detail}
      </span>
      {retry && (
        <button type="button" className="btn sm" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function Trashed({ link }: { link?: FolderProjectLink }) {
  return link?.folderTrashed ? (
    <Signal
      title={`${link.folderName} is in Trash.`}
      detail="New pages go to Unfiled. Restore the folder to resume auto-filing, choose another folder or unlink."
    />
  ) : null;
}

export function Progress({ text }: { text: string }) {
  return (
    <span className="pending-text">
      <i className="wheel" aria-hidden />
      {text}
    </span>
  );
}

export function Loading({
  target,
  retry,
}: {
  target: string;
  retry?: () => void;
}) {
  if (retry)
    return (
      <div className="project-links">
        <Signal
          title={`Couldn’t load ${target}.`}
          detail="Check your connection and try again."
          retry={retry}
        />
      </div>
    );
  const strip = target === "folder links";
  return (
    <div
      className={`project-links ${strip ? "link-strip" : ""}`}
      role="status"
      aria-busy="true"
      aria-label={`Loading ${target}`}
    >
      {strip ? (
        <>
          <i className="skeleton" style={{ width: 96, height: 22 }} />
          <i className="skeleton" style={{ width: 126, height: 22 }} />
        </>
      ) : (
        <div className="proj-list">
          {[128, 103, 158, 92].map((width) => (
            <div key={width} className="loading-row">
              <i className="skeleton" style={{ width: 15 }} />
              <i className="skeleton" style={{ width }} />
              <i className="skeleton" style={{ width: 24 }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
export function LinkLoadError({ query }: { query: LinkQuery | null }) {
  return query?.isError && !query.data ? (
    <Loading target="folder links" retry={() => void query.refetch()} />
  ) : null;
}

export function ChangeError({
  filing,
  data,
}: {
  filing: Filing;
  data: FolderProjectLinks;
}) {
  const { failed, error } = filing;
  if (!failed || failed.kind === "move") return null;
  const current = data.items.find((l) => l.namespace === failed.namespace);
  const retry = () => filing.change(failed);
  if (failed.kind === "unlink")
    return current ? (
      <Signal
        title={`Couldn’t unlink ${failed.label}.`}
        detail={`New pages still go to ${current.folderName}.`}
        retry={retry}
      />
    ) : null;
  if (error instanceof ApiClientError && error.status === 404)
    return (
      <Signal
        title={`${failed.folderName} is unavailable.`}
        detail={`Choose another folder.${current ? ` ${current.folderName} is still linked.` : ""}`}
      />
    );
  return (
    <Signal
      title="Couldn’t save the link."
      detail={
        current
          ? `${current.folderName} is still linked. Retry to switch to ${failed.folderName}.`
          : `${failed.label} is still unlinked.`
      }
      retry={retry}
    />
  );
}

export function Backfill({
  filing,
  data,
  picker = false,
}: {
  filing: Filing;
  data: FolderProjectLinks;
  picker?: boolean;
}) {
  const { preview, skip, busy, pending, failed, error } = filing;
  if (!preview) return null;
  const {
    link: { namespace, folderId, folderName, unfiledCount: n },
    label,
    moved,
  } = preview;
  const current = data.items.find((l) => l.namespace === namespace);
  if (!current || current.folderId !== folderId || current.folderTrashed)
    return null;
  const move = () =>
    filing.change({ kind: "move", namespace, label, folderId });
  if (failed?.kind === "move") {
    const left = current.unfiledCount;
    if (
      error instanceof ApiClientError &&
      (error.details as { reason?: string } | undefined)?.reason ===
        "folder_shared"
    )
      return (
        <Signal
          title="Link saved. This folder is shared."
          detail={`Move pages individually to confirm who can see them. The ${left} ${pages(left)} are still unfiled.`}
        />
      );
    return (
      <>
        <Signal
          title="Couldn’t move the pages."
          detail={`The link is saved. ${left} ${pages(left)} ${left === 1 ? "remains" : "remain"} unfiled.`}
          retry={left ? move : undefined}
        />
        <div>
          <button className="btn sm" type="button" onClick={skip}>
            Keep unfiled
          </button>
        </div>
      </>
    );
  }
  if (moved !== undefined && !n)
    return (
      <div className="callout ok" role="status">
        <span>
          <strong>
            Moved {moved} unfiled {pages(moved)}
          </strong>
          {!picker && (
            <>
              {" "}
              from <code>{label}</code>
            </>
          )}{" "}
          into <strong>{folderName}</strong>.
        </span>
      </div>
    );
  if (!n)
    return (
      <div className="callout ok" role="status">
        <span>
          <strong>
            Linked {label} to {folderName}.
          </strong>{" "}
          No existing unfiled pages were found, so new pages from{" "}
          <code>{label}</code> will auto-file here going forward.
        </span>
      </div>
    );
  const moving = pending?.kind === "move";
  return (
    <div className="callout accent" role="status">
      {moved !== undefined ? (
        <div>
          <strong>
            {moved} {pages(moved)} moved to {folderName}.
          </strong>
          <div>
            {n} {pages(n)} {n === 1 ? "is" : "are"} still unfiled.
          </div>
        </div>
      ) : (
        <div>
          <strong>
            Move {n} existing unfiled {pages(n)}{" "}
            {picker ? (
              `into ${folderName}`
            ) : (
              <>
                from <code>{label}</code>
              </>
            )}
            ?
          </strong>
          <div className="explanation">
            {picker ? (
              "Pages already filed in other folders stay where they are."
            ) : (
              <>
                Only unfiled top-level pages move into{" "}
                <strong>{folderName}</strong>. Pages already filed in other
                folders are never touched.
              </>
            )}
          </div>
        </div>
      )}
      <div className="callout-actions">
        <button
          type="button"
          className="btn primary sm"
          disabled={busy}
          aria-busy={moving}
          onClick={move}
        >
          {moving ? (
            <Progress text="Moving" />
          ) : (
            <>
              {!picker && <ArrowRight size={13} aria-hidden />}Move {n} unfiled{" "}
              {pages(n)}
            </>
          )}
        </button>
        <button type="button" className="btn sm" disabled={busy} onClick={skip}>
          {picker ? "Keep unfiled" : "Keep them unfiled"}
        </button>
      </div>
    </div>
  );
}
