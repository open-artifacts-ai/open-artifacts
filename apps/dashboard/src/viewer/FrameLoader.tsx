import { Button } from "@oa/ui/shadcn";
import { ArtifactLoader } from "./Loaders";
import { RetryIcon } from "./SlowNotice";

/** Avoid flashing the ring for fast full-page frames. */
export const LOADER_DELAY_MS = 300;
/** Not loaded after this long: the loader becomes the timeout message. */
export const LOAD_TIMEOUT_MS = 10_000;

export function FrameLoader({
  show,
  timedOut,
  embed,
  onRetry,
}: {
  show: boolean;
  timedOut: boolean;
  /** Embedded in another page: smaller type. */
  embed: boolean;
  onRetry: () => void;
}) {
  if (timedOut)
    return (
      <div
        className="oa-vtimeout"
        data-embed={embed ? "" : undefined}
        role="alert"
      >
        <div className="oa-vtimeout-box">
          <h2 className="oa-vtimeout-h">Taking longer than usual</h2>
          <p className="oa-vtimeout-p">
            This artifact hasn't finished loading.
          </p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {RetryIcon}
            Retry
          </Button>
        </div>
      </div>
    );
  return show ? <ArtifactLoader /> : null;
}
