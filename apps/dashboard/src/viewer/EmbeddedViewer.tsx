import { File } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { useFlag } from "../api/useFlag";

// Version and timestamp picks belong to the same history entry as their row.
type TraySelection =
  | { v: number | undefined }
  | { thread: string; comment: string };
export const NavigateInTray = createContext<
  ((target: TraySelection) => void) | null
>(null);

/** The host supplies navigation around the Viewer's own title and actions. */
export type EmbeddedViewer = {
  controls: ReactNode;
  openFull: ReactNode;
  title?: string;
};

export function TrayCanvas({
  title,
  retry,
}: {
  title?: string;
  retry?: () => void;
}) {
  return (
    <div className="oa-tray-canvas">
      {retry ? (
        <div className="oa-tray-failed" role="alert">
          <strong>Couldn’t open {title || "this artifact"}</strong>
          <p>Check your connection or move to the next item.</p>
          <button type="button" className="vbtn" onClick={retry}>
            Retry
          </button>
        </div>
      ) : (
        <div
          className="oa-tray-paper"
          role="status"
          aria-label="Loading artifact"
        >
          <div className="oa-tray-loading">
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
            <i />
          </div>
        </div>
      )}
    </div>
  );
}

// Before metadata arrives we have a row title, but no permissions or counts.
// Keep navigation live and leave the actual Viewer actions to TopNavV2.
export function TrayPlaceholder({
  embedded,
  retry,
}: {
  embedded: EmbeddedViewer;
  retry?: () => void;
}) {
  const files = useFlag("artifacts.attachments");
  return (
    <div className="oa-viewer">
      <div data-topnav-bar2="">
        {embedded.controls}
        <div className="flex min-w-0 flex-1 items-center">
          <File size={15} className="shrink-0 text-[var(--oa-accent)]" />
          <h1 className="truncate">{embedded.title ?? "Artifact"}</h1>
        </div>
        {embedded.openFull}
      </div>
      <div className="oa-vbody">
        <div className="oa-vmain">
          <TrayCanvas title={embedded.title} retry={retry} />
        </div>
        <div data-flat-shelf="" className="oa-tray-shelf" aria-hidden="true">
          <div className="shelf-tabs-row">
            <div className="shelf-tabs">
              <span className="stab">Comments</span>
              {files && <span className="stab">Files</span>}
              <span className="stab">Info</span>
            </div>
          </div>
          {retry ? (
            <p>Comments will load with the artifact.</p>
          ) : (
            <div className="oa-tray-cards">
              {[1, 2, 3].map((n) => (
                <div key={n}>
                  <i />
                  <i />
                  <i />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
