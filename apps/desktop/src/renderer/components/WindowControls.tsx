export interface WindowControlsProps {
  onWindowMinimize?: () => void;
  onWindowMaximize?: () => void;
  onWindowClose?: () => void;
}

export function WindowControls({
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
}: WindowControlsProps) {
  return (
    <div className="oa-win-ctl">
      <button
        type="button"
        aria-label="Minimize window"
        disabled={!onWindowMinimize}
        onClick={onWindowMinimize}
      >
        &#8722;
      </button>
      <button
        type="button"
        aria-label="Maximize window"
        disabled={!onWindowMaximize}
        onClick={onWindowMaximize}
      >
        &#9633;
      </button>
      <button
        type="button"
        aria-label="Close window"
        disabled={!onWindowClose}
        onClick={onWindowClose}
      >
        &#10005;
      </button>
    </div>
  );
}
