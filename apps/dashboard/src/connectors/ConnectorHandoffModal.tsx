import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  type ConnectorHandoffView,
  cancelConnectorHandoffApi,
  completeConnectorHandoffApi,
  connectorsKey,
  fetchConnectorHandoff,
} from "../api/connectors";
import { useMePassiveQuery } from "../api/useFlag";
import { publicHttps } from "./AddConnector";
import "../inbox/instanceConfig.css";

type HandoffState =
  | "check"
  | "entry"
  | "invalid"
  | "confirm"
  | "working"
  | "done"
  | "deny"
  | "expired"
  | "used"
  | "wrong"
  | "unsafe"
  | "fail"
  | "unknown";

const WRITE_POLICY_LABEL: Record<ConnectorHandoffView["writePolicy"], string> =
  {
    read_only: "Read only",
    ask_to_write: "Ask to write",
    allow_writes: "Allow writes",
  };

function expiresLabel(expiresAt: string): string {
  const ms = Date.parse(expiresAt) - Date.now();
  if (Number.isNaN(ms) || ms <= 0) return "One-time link · Expired";
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  return `One-time link · Expires in ${mins} ${mins === 1 ? "minute" : "minutes"}`;
}

function PlugIcon() {
  return (
    <span className="oa-ic-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M8 3v5m8-5v5M5 8h14v4a7 7 0 0 1-14 0zM12 19v3" />
      </svg>
    </span>
  );
}

/**
 * One-time browser credential handoff modal/sheet for staged Custom MCP servers
 * (#5431). Ported directly from DoR QXmPVnXY4FMwhQ4K.
 *
 * Security invariants:
 * - Credential lives strictly in local component state for this tab only.
 * - Cleared immediately on dismissal, Escape, validation error, expiry, submit, or unmount.
 * - Never logged, never stored in URL/localStorage/sessionStorage, never echoed to agents.
 */
export function ConnectorHandoffModal({
  token,
  onClose,
}: {
  token: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const workspaceName = useMePassiveQuery().data?.instance?.name;
  const [state, setState] = useState<HandoffState>("check");
  const [handoff, setHandoff] = useState<ConnectorHandoffView | null>(null);
  const [secret, setSecret] = useState("");
  const [errorText, setErrorText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const clearSecret = useCallback(() => {
    setSecret("");
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    setState("check");
    setErrorText("");
    setSecret("");
    fetchConnectorHandoff(token, ac.signal)
      .then((view) => {
        if (ac.signal.aborted) return;
        if (!publicHttps(view.serverUrl)) {
          setHandoff(null);
          setState("unsafe");
          return;
        }
        if (Date.parse(view.expiresAt) <= Date.now()) {
          setHandoff(null);
          setState("expired");
          return;
        }
        setHandoff(view);
        setState("entry");
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setHandoff(null);
        if (err instanceof ApiClientError) {
          if (err.code === "preview_stale") {
            setState("expired");
            return;
          }
          if (err.code === "conflict") {
            setState("used");
            return;
          }
          if (
            err.code === "ssrf_blocked" ||
            err.code === "invalid_connector_url"
          ) {
            setState("unsafe");
            return;
          }
          if (err.code === "not_found" || err.code === "forbidden") {
            setState("wrong");
            return;
          }
        }
        setState("fail");
      });
    return () => {
      ac.abort();
      setSecret("");
    };
  }, [token]);

  useEffect(() => {
    if (state === "invalid") {
      inputRef.current?.focus();
    }
  }, [state]);

  const dismiss = useCallback(() => {
    clearSecret();
    onClose();
  }, [clearSecret, onClose]);

  const handleCancel = useCallback(async () => {
    clearSecret();
    try {
      await cancelConnectorHandoffApi(token);
    } catch {
      // Best-effort server cancellation when dismissing.
    }
    setState("deny");
    onClose();
  }, [clearSecret, onClose, token]);

  const handleDecline = useCallback(async () => {
    clearSecret();
    try {
      await cancelConnectorHandoffApi(token);
    } catch {
      // Treat already-expired/used links cleanly as cancelled.
    }
    setState("deny");
  }, [clearSecret, token]);

  const handleReview = () => {
    if (!handoff) return;
    if (Date.parse(handoff.expiresAt) <= Date.now()) {
      clearSecret();
      setState("expired");
      return;
    }
    if (handoff.authType === "bearer") {
      const trimmed = secret.trim();
      if (!trimmed || !/^[!-~]+$/.test(trimmed)) {
        clearSecret();
        setErrorText("Enter a valid credential to continue.");
        setState("invalid");
        return;
      }
    }
    setErrorText("");
    setState("confirm");
  };

  const handleConnect = async () => {
    if (!handoff) return;
    if (Date.parse(handoff.expiresAt) <= Date.now()) {
      clearSecret();
      setState("expired");
      return;
    }
    const tokenValue = secret.trim();
    clearSecret();
    setState("working");
    try {
      await completeConnectorHandoffApi(token, {
        ...(handoff.authType === "bearer" ? { bearerToken: tokenValue } : {}),
        writePolicy: handoff.writePolicy,
        attachToAssistants: handoff.attachToAssistants,
      });
      await qc.invalidateQueries({ queryKey: connectorsKey });
      setState("done");
    } catch (err) {
      if (err instanceof ApiClientError && err.status !== 0) {
        if (err.code === "preview_stale") {
          setState("expired");
        } else if (err.code === "conflict") {
          setState("used");
        } else if (
          err.code === "ssrf_blocked" ||
          err.code === "invalid_connector_url"
        ) {
          setState("unsafe");
        } else if (err.code === "not_found" || err.code === "forbidden") {
          setState("wrong");
        } else {
          setState("fail");
        }
      } else {
        setState("unknown");
      }
    }
  };

  const handleCheckStatus = async () => {
    await qc.invalidateQueries({ queryKey: connectorsKey });
    dismiss();
  };

  const isReview =
    state === "confirm" ||
    state === "working" ||
    state === "done" ||
    state === "deny" ||
    state === "unknown" ||
    (state === "fail" && handoff !== null);
  const isForm = state === "entry" || state === "invalid";
  const policyLabel = handoff
    ? WRITE_POLICY_LABEL[handoff.writePolicy]
    : "Read only";
  const canReview =
    handoff !== null &&
    (handoff.authType === "none" || secret.trim().length > 0);
  const titleText = handoff ? `Connect ${handoff.name}` : "Custom MCP";

  const statusBox = (() => {
    switch (state) {
      case "check":
        return { text: "Checking this link and server…", tone: "" };
      case "invalid":
        return {
          text: errorText || "Enter a valid credential to continue.",
          tone: " err",
        };
      case "expired":
        return {
          text: "This link expired. Ask for a new connection link.",
          tone: "",
        };
      case "used":
        return {
          text: "This one-time link was already used. Check Connectors for its status.",
          tone: "",
        };
      case "wrong":
        return {
          text: "This link belongs to another account. Open it with the account that requested it.",
          tone: "",
        };
      case "unsafe":
        return {
          text: "This server could not be verified. No credential was requested.",
          tone: "",
        };
      case "working":
        return { text: "Connecting to the server…", tone: "" };
      case "done":
        return {
          text: `${handoff?.name ?? "Connector"} connected. ${policyLabel}.`,
          tone: " ok",
        };
      case "deny":
        return { text: "Connection cancelled.", tone: "" };
      case "fail":
        return {
          text: "Connection failed. Request a new link to try again.",
          tone: " err",
        };
      case "unknown":
        return {
          text: "Status unknown. Check the result before trying again.",
          tone: "",
        };
      default:
        return null;
    }
  })();

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          if (state === "entry" || state === "invalid" || state === "confirm") {
            void handleCancel();
          } else {
            dismiss();
          }
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        data-connector-handoff=""
        data-state={state}
        className={`oa-ic-modal-shell${
          isReview
            ? " oa-ic-modal-ask max-[600px]:w-[calc(100vw-28px)] max-[600px]:max-w-[calc(100vw-28px)] max-[600px]:rounded-[8px]"
            : " max-[600px]:top-auto max-[600px]:right-0 max-[600px]:bottom-0 max-[600px]:left-0 max-[600px]:w-full max-[600px]:max-w-full max-[600px]:translate-x-0 max-[600px]:translate-y-0 max-[600px]:rounded-t-[15px] max-[600px]:rounded-b-none"
        }`}
        onOpenAutoFocus={() => {
          openerRef.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <DialogHeader className="sr-only">
          <DialogDescription>
            Browser credential handoff for a staged custom MCP server.
          </DialogDescription>
        </DialogHeader>
        <div className="oa-ic-sheet-handle" aria-hidden="true" />
        {!isReview ? (
          <>
            <header className="oa-ic-handoff-head">
              <PlugIcon />
              <div>
                <DialogTitle className="oa-ic-handoff-title">
                  {titleText}
                </DialogTitle>
                {isForm && (
                  <span className="oa-ic-meta">
                    {workspaceName
                      ? `Custom MCP · ${workspaceName}`
                      : "Custom MCP"}
                  </span>
                )}
              </div>
            </header>
            {isForm && handoff && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleReview();
                }}
              >
                <p className="oa-ic-sub" style={{ marginTop: 0 }}>
                  Assistant prepared this connection for you. Check the server
                  before entering a secret.
                </p>
                <div className="oa-ic-field-label">Server URL</div>
                <div className="oa-ic-url" data-handoff-url="">
                  {handoff.serverUrl}
                </div>
                {handoff.authType === "bearer" ? (
                  <>
                    <label
                      htmlFor="handoff-secret"
                      className="oa-ic-field-label"
                    >
                      Bearer token
                    </label>
                    <input
                      ref={inputRef}
                      id="handoff-secret"
                      type="password"
                      className="oa-ic-input"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={8192}
                      placeholder="Paste in this browser"
                      value={secret}
                      aria-invalid={state === "invalid"}
                      onChange={(e) => {
                        setSecret(e.target.value);
                        if (state === "invalid") {
                          setErrorText("");
                          setState("entry");
                        }
                      }}
                    />
                    <p className="oa-ic-sub">
                      Enter it here only. Assistant won't see it.
                    </p>
                  </>
                ) : (
                  <p className="oa-ic-context">
                    No credential required · Read only
                  </p>
                )}
                <div className="oa-ic-meta">
                  {expiresLabel(handoff.expiresAt)}
                </div>
                {statusBox && (
                  <div role="status" className={`oa-ic-box${statusBox.tone}`}>
                    {statusBox.text}
                  </div>
                )}
                <footer className="oa-ic-modal-footer">
                  <button
                    type="button"
                    className="oa-ic-btn"
                    onClick={() => void handleCancel()}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="oa-ic-btn primary"
                    disabled={!canReview}
                  >
                    Review connection
                  </button>
                </footer>
              </form>
            )}
            {!isForm && (
              <>
                {statusBox && (
                  <div
                    role="status"
                    className={`oa-ic-box${statusBox.tone}`}
                    style={{ marginTop: 0 }}
                  >
                    {statusBox.text}
                  </div>
                )}
                {state !== "check" && (
                  <footer className="oa-ic-modal-footer">
                    <button
                      type="button"
                      className="oa-ic-btn"
                      onClick={dismiss}
                    >
                      Close
                    </button>
                  </footer>
                )}
              </>
            )}
          </>
        ) : (
          <div>
            <div className="oa-ic-ask-row">
              <span className="oa-ic-pill">Ask</span>
              <span className="oa-ic-meta">Assistant · just now</span>
            </div>
            <DialogTitle className="oa-ic-ask-title">
              Connect {handoff?.name ?? "connector"}?
            </DialogTitle>
            <p className="oa-ic-sub">
              {workspaceName ? `${workspaceName} · Only you` : "Only you"}
            </p>
            {handoff && (
              <>
                <div className="oa-ic-field-label">Server URL</div>
                <div className="oa-ic-url" data-handoff-url="">
                  {handoff.serverUrl}
                </div>
                <div className="oa-ic-context">
                  {handoff.authType === "bearer"
                    ? "Bearer token"
                    : "No credential"}{" "}
                  · {policyLabel}
                </div>
                <p className="oa-ic-sub">
                  Connecting sends your credential to this server. Assistant can
                  use the tools after you enable them.
                </p>
              </>
            )}
            {statusBox && (
              <div role="status" className={`oa-ic-box${statusBox.tone}`}>
                {statusBox.text}
              </div>
            )}
            {state === "confirm" && (
              <footer className="oa-ic-modal-footer between">
                <button
                  type="button"
                  className="oa-ic-btn"
                  onClick={() => void handleDecline()}
                >
                  Decline
                </button>
                <button
                  type="button"
                  className="oa-ic-btn primary"
                  onClick={() => void handleConnect()}
                >
                  Connect
                </button>
              </footer>
            )}
            {state === "unknown" && (
              <footer className="oa-ic-modal-footer">
                <button
                  type="button"
                  className="oa-ic-btn"
                  onClick={() => void handleCheckStatus()}
                >
                  Check status
                </button>
              </footer>
            )}
            {(state === "done" || state === "deny" || state === "fail") && (
              <footer className="oa-ic-modal-footer">
                <button type="button" className="oa-ic-btn" onClick={dismiss}>
                  Close
                </button>
              </footer>
            )}
          </div>
        )}
        <DialogFooter />
      </DialogContent>
    </Dialog>
  );
}
