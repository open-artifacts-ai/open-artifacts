import {
  type AgentReceipt,
  AgentReceiptSchema,
  type AgentRun,
  agentRunDone,
  commentHref,
  R,
  viewerPath,
} from "@oa/shared";
import { Bot, CircleCheck, Clock3, X } from "lucide-react";
import {
  type MouseEvent,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { ApiClientError, api } from "../../api/client";
import { AgentDialog } from "./AgentActionSheet";

const labels = {
  held: "Held",
  queued: "Queued",
  delivered: "Delivered",
  working: "Working",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  gone: "Unavailable",
} satisfies Record<AgentRun["state"], string>;

export const unavailable = () =>
  new ApiClientError("capability_denied", "Agent action unavailable", 403);

/** Only the trusted viewer can confirm cancellation, including when a page
 * calls handle.cancel(). A server receipt wins a race with a publish. */
export type CancelReview = (id: string) => Promise<AgentRun>;

export function AgentRunPill({
  artifactId,
  run,
  name,
  onUpdate,
  onDismiss,
  onView,
  cancelRef,
}: {
  artifactId: string;
  run: AgentReceipt;
  name?: string;
  onUpdate: (run: AgentReceipt) => void;
  onDismiss: () => void;
  onView: (version: number) => void;
  cancelRef: Ref<CancelReview>;
}) {
  const [dialog, setDialog] = useState<"held" | "cancel" | null>(null);
  const [error, setError] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const submitting = useRef(false);
  const request = useRef<{
    resolve: (run: AgentRun) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const done = agentRunDone(run);
  const delivered = run.state === "working" || run.state === "delivered";
  const held = run.state === "held";
  const recipient = name ?? "The agent";
  const published = run.state === "completed" ? run.newVersion : undefined;
  const Icon =
    run.state === "completed" || run.state === "cancelled"
      ? CircleCheck
      : held
        ? Clock3
        : Bot;

  useImperativeHandle(cancelRef, () => async (id) => {
    if (
      run.runId !== id ||
      request.current ||
      submitting.current ||
      dialog ||
      document.hidden
    )
      throw unavailable();
    if (done) return run;
    setDialog("cancel");
    return new Promise<AgentRun>((resolve, reject) => {
      request.current = { resolve, reject };
    });
  });

  useEffect(() => {
    if (done) {
      request.current?.resolve(run);
      request.current = null;
      setDialog(null);
    }
  }, [run, done]);

  useEffect(() => () => request.current?.reject(unavailable()), []);

  function close() {
    request.current?.reject(unavailable());
    request.current = null;
    setDialog(null);
  }

  async function cancel(event: MouseEvent<HTMLButtonElement>) {
    if (
      document.hidden ||
      !event.nativeEvent.isTrusted ||
      submitting.current ||
      done
    )
      return;
    if (delivered && dialog !== "cancel") {
      setDialog("cancel");
      return;
    }
    submitting.current = true;
    setCancelling(true);
    setError(false);
    setDialog(null);
    try {
      const result = await api.send(
        "POST",
        R.agentActionCancel(artifactId, run.runId),
        undefined,
        AgentReceiptSchema,
      );
      if (result.runId !== run.runId) throw unavailable();
      onUpdate(result);
      request.current?.resolve(result);
    } catch {
      request.current?.reject(unavailable());
      setError(true);
    } finally {
      request.current = null;
      submitting.current = false;
      setCancelling(false);
    }
  }
  return (
    <>
      <div role="status" className="oa-action-pill">
        <Icon aria-hidden />
        {name && (
          <span className="oa-action-name">
            <bdi>{name}</bdi> ·{" "}
          </span>
        )}
        <b>
          {published
            ? `Published v${published}`
            : run.threadId && run.state === "completed"
              ? "Replied"
              : cancelling && !done
                ? "Cancelling"
                : labels[run.state]}
        </b>
        {published && (
          <button
            type="button"
            className="link"
            onClick={() => onView(published)}
          >
            View v{published}
          </button>
        )}
        {run.threadId && (
          <a href={commentHref(viewerPath(artifactId), run.threadId)}>
            View reply
          </a>
        )}
        {held && !cancelling && (
          <button
            type="button"
            className="link"
            onClick={() => setDialog("held")}
          >
            Why?
          </button>
        )}
        {!done && error && <span className="error">Couldn’t cancel.</span>}
        {done ? (
          <button type="button" aria-label="Dismiss" onClick={onDismiss}>
            <X aria-hidden />
          </button>
        ) : (
          !cancelling && (
            <button type="button" onClick={cancel}>
              Cancel
            </button>
          )
        )}
      </div>
      {!done && dialog && (
        <AgentDialog
          title={dialog === "held" ? "Request held" : "Cancel request?"}
          onClose={close}
          footer={
            <>
              <button type="button" onClick={close}>
                {dialog === "held" ? "Back" : "Keep running"}
              </button>
              <button
                type="button"
                className={dialog === "cancel" ? "primary" : undefined}
                onClick={cancel}
              >
                {delivered ? "Request cancellation" : "Cancel request"}
              </button>
            </>
          }
        >
          {dialog === "held" ? (
            <p>
              This shared page requires approval before the request can reach{" "}
              {recipient}. You can cancel while it waits.
            </p>
          ) : delivered ? (
            <p>
              {recipient} already received the request. Cancelling won’t undo
              work already done.
            </p>
          ) : (
            <p>Cancel this request before it reaches {recipient}?</p>
          )}
        </AgentDialog>
      )}
    </>
  );
}
