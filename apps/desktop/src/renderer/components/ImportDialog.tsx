import type { WorkspaceAction } from "@oa/desktop-core";
import { useCallback, useRef, useState } from "react";
import type { ImportState } from "../../main/workspace-files.ts";
import { useDialogFocusTrap } from "../hooks/useDialogFocusTrap.ts";
import "./import.css";

export function ImportDialog({
  state,
  run,
  migration,
}: {
  state: ImportState;
  run: (request: WorkspaceAction) => Promise<unknown>;
  migration: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [folder, setFolder] = useState("");
  const [sync, setSync] = useState(false);
  const [error, setError] = useState(false);
  const { stage, rows, destination, outside } = state;
  const act = (req: WorkspaceAction) => {
    setError(false);
    void run(req).catch(() => setError(true));
  };
  const cancel = useCallback(() => {
    void run({ action: "cancel" }).catch(() => setError(true));
  }, [run]);
  const progress = stage === "progress";
  useDialogFocusTrap(ref, true, progress ? undefined : cancel);
  const n = rows.filter((row) => row.status === "Uploaded").length;
  const count = rows.filter((row) => row.status !== "Queued").length;
  const percent = rows.length ? Math.round((count * 100) / rows.length) : 0;
  const name = outside?.path.split(/[\\/]/).at(-1);
  const prompt = stage === "openwith" && outside;
  return (
    <div className="oa-glass-scrim oa-import">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="import-title"
        ref={ref}
        className="dialog-card"
        data-stage={stage}
      >
        <header className="dlg-head">
          <h2 id="import-title">
            {prompt
              ? `Open "${name}" in Open Artifacts?`
              : "Import files from this computer"}
          </h2>
          {prompt ? (
            <p>
              <code>{outside.path}</code> is outside your synced folders. Choose
              how you want to bring it into <strong>{outside.host}</strong>.
            </p>
          ) : (
            <p>
              Upload local files or a folder into your Open Artifacts Library.
            </p>
          )}
        </header>
        <div className="dlg-body">
          {prompt ? (
            <>
              <button
                type="button"
                className="choice-box"
                aria-pressed={!sync}
                onClick={() => setSync(false)}
              >
                <span className="split">
                  <strong>Upload a copy to Library</strong>
                  <span className="oa-pill acc">Recommended</span>
                </span>
                <span>
                  Creates a private artifact and opens it in a new tab. Your
                  original file on disk stays untouched.
                </span>
              </button>
              <button
                type="button"
                className="choice-box"
                disabled={!outside.allowed}
                aria-pressed={sync}
                onClick={() => setSync(true)}
              >
                <span className="split">
                  <strong>Sync parent folder ({outside.parent})</strong>
                  {!outside.allowed && (
                    <span className="oa-pill warn">Not allowed</span>
                  )}
                </span>
                <span>
                  {!outside.syncAvailable
                    ? "Folder sync is unavailable for this workspace. Upload a copy instead."
                    : outside.allowed
                      ? "Syncs this folder with a matching workspace folder so edits stay up to date."
                      : "Home and system root folders cannot be synced for safety. Upload a copy instead."}
                </span>
              </button>
            </>
          ) : stage === "picker" ? (
            <>
              <div className="drop-area">
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path
                    d="M8 10.5V2.8M5 5.6L8 2.6l3 3M2.8 10.8v2a1 1 0 0 0 1 1h8.4a1 1 0 0 0 1-1v-2"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.35"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <strong>Drop files or a folder here</strong>
                <span>
                  Supports Markdown (up to 2 MB), PDF, HTML, CSV, and images (up
                  to 25 MB each).
                </span>
                <div className="split">
                  <button
                    type="button"
                    className="oa-btn accent sm"
                    onClick={() => act({ action: "pick-files", folder })}
                  >
                    Choose files...
                  </button>
                  <button
                    type="button"
                    className="oa-btn sm"
                    onClick={() => act({ action: "pick-folder", folder })}
                  >
                    Choose folder...
                  </button>
                </div>
              </div>
              <label className="split destination">
                Destination folder
                <select
                  value={folder}
                  onChange={(event) => {
                    setFolder(event.target.value);
                    act({ action: "choose", folder: event.target.value });
                  }}
                >
                  <option value="">Library</option>
                  {state.folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="migration">
                Moving projects from Claude?{" "}
                <button type="button" onClick={migration}>
                  Import from Claude Migration →
                </button>
              </div>
            </>
          ) : stage === "done" ? (
            <div className="banner ok" role="status">
              <strong>
                Imported {n} {n === 1 ? "file" : "files"} into {destination}
              </strong>
              <span>All imported files are now live in your Library.</span>
            </div>
          ) : (
            <>
              {progress ? (
                <>
                  <div className="split" role="status">
                    <strong>
                      {rows.length
                        ? "Uploading " +
                          count +
                          " of " +
                          rows.length +
                          " files to " +
                          destination +
                          "..."
                        : "Checking files..."}
                    </strong>
                    <span>{percent}%</span>
                  </div>
                  <div className="prog-track">
                    <div
                      className="prog-fill"
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                </>
              ) : (
                <div className="banner warn" role="status">
                  <strong>
                    {n} imported · {rows.length - n} could not be imported
                  </strong>
                  <span>Review skipped or failed files below.</span>
                </div>
              )}
              <div className="set-card">
                {rows.map((row, index) =>
                  !progress && row.status === "Uploaded" ? null : (
                    <div className="split set-row" key={row.slot}>
                      <div>
                        <code>{row.name}</code>
                        {row.error && <span>{row.error}</span>}
                      </div>
                      {!progress && row.status === "Failed" ? (
                        <button
                          type="button"
                          className="oa-btn accent sm"
                          onClick={() => act({ action: "retry", index })}
                        >
                          Retry
                        </button>
                      ) : (
                        <span
                          className={
                            "oa-pill " +
                            (row.error
                              ? "warn"
                              : row.status === "Uploaded"
                                ? "ok"
                                : row.status === "Queued"
                                  ? ""
                                  : "acc")
                          }
                        >
                          {row.status}
                        </span>
                      )}
                    </div>
                  ),
                )}
              </div>
            </>
          )}
          {error && (
            <span role="alert">
              Couldn’t complete that action. Check the file and try again.
            </span>
          )}
        </div>
        <footer className="dlg-foot">
          {prompt ? (
            <>
              <button type="button" className="oa-btn sm" onClick={cancel}>
                Cancel
              </button>
              <button
                type="button"
                className="oa-btn accent sm"
                onClick={() => act({ action: sync ? "sync" : "copy" })}
              >
                {sync ? "Sync parent folder" : "Upload copy & open"}
              </button>
            </>
          ) : stage === "picker" ? (
            <>
              <span>Copies files into your Library</span>
              <button type="button" className="oa-btn sm" onClick={cancel}>
                Cancel
              </button>
            </>
          ) : progress ? (
            <>
              <button
                type="button"
                className="oa-btn ghost sm"
                onClick={() => act({ action: "hide" })}
              >
                Keep working in other tabs
              </button>
              <button
                type="button"
                className="oa-btn sm"
                onClick={() => act({ action: "stop" })}
              >
                Cancel remaining
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="oa-btn sm"
                onClick={() => {
                  setFolder("");
                  act({ action: "import" });
                }}
              >
                {stage === "done" ? "Import more files" : "Import more"}
              </button>
              <button
                type="button"
                className="oa-btn accent sm"
                onClick={() => act({ action: "destination" })}
              >
                Open {destination}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
