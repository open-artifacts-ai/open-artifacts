import type { SlidesEditError } from "./useSlidesEditor";

type Action = { label: string; onClick: () => void; disabled?: boolean };

/** #5257: the one line under the stage. Shows what needs attention now, or nothing. */
export function SlideNotice({
  error,
  saving,
  notice,
  thumbFailed,
  empty,
  onRetrySave,
  onDiscard,
  onReloadLatest,
  onUndo,
  onOpenSource,
  onRetryThumbs,
}: {
  error: SlidesEditError | null;
  saving: boolean;
  notice: "deleted" | "unmapped" | null;
  thumbFailed: boolean;
  empty: boolean;
  onRetrySave: () => void;
  onDiscard: () => void;
  onReloadLatest: () => void;
  onUndo: () => void;
  onOpenSource: () => void;
  onRetryThumbs: () => void;
}) {
  const show = ((): [string, string, ...Action[]] | null => {
    if (error?.kind === "conflict")
      return [
        "conflict",
        "A newer version is available. Your edit is unsaved.",
        { label: "Discard and reload", onClick: onReloadLatest },
      ];
    if (error?.kind === "error")
      return [
        "save-failed",
        "Couldn’t save. Your edit is still here.",
        { label: "Retry", onClick: onRetrySave, disabled: saving },
        { label: "Discard", onClick: onDiscard, disabled: saving },
      ];
    if (notice === "unmapped")
      return [
        "unmapped",
        "This object can’t be changed here. Edit it in Source.",
        { label: "Open Source", onClick: onOpenSource },
      ];
    if (notice === "deleted")
      return ["deleted", "Object deleted.", { label: "Undo", onClick: onUndo }];
    if (thumbFailed)
      return [
        "thumbnail",
        "Thumbnail unavailable. You can still edit.",
        { label: "Retry", onClick: onRetryThumbs },
      ];
    if (empty)
      return ["empty", "Empty slide. Insert text or a shape to begin."];
    return null;
  })();
  if (!show) return null;
  const [kind, text, ...actions] = show;
  return (
    <div
      className="oa-slide-notice"
      role={error ? "alert" : "status"}
      data-slide-notice={kind}
    >
      <span>{text}</span>
      {actions.map((a) => (
        <button
          key={a.label}
          type="button"
          disabled={a.disabled}
          onClick={a.onClick}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}
