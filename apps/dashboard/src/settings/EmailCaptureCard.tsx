// #5725 Slice 2: Email-to-Artifact personal capture address settings card.
// Design of Record: https://hq.open-artifacts.app/a/W8eHSutmuhEdyLae (v6).
// Strictly gated behind Quonfig flag `capture.email` (default false): when off
// (or for guests / capped callers), renders nothing and issues zero API calls.

import { CAPTURE_EMAIL_FLAG, DEFAULT_CAPTURE_FOLDER_NAME } from "@oa/shared";
import { Check, Copy, Mail, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  useEmailCapture,
  useRotateEmailCapture,
  useUpdateEmailCapture,
} from "../api/emailCapture";
import { errorCopy } from "../api/errorCopy";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { WriteLock } from "./ui";
import "./emailCapture.css";

function CaptureSwitch({
  id,
  checked,
  disabled,
  labelledBy,
  describedBy,
  onChange,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  labelledBy: string;
  describedBy: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      className="oa-email-capture-switch"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span aria-hidden="true" />
    </button>
  );
}

type ConfirmPrompt = "rotate" | "any" | null;

const COPIED_RESET_MS = 2_000;

export function EmailCaptureCard() {
  const flagOn = useFlag(CAPTURE_EMAIL_FLAG);
  const state = useMe();
  const canUse =
    flagOn &&
    state.status === "authed" &&
    state.me.user.role !== "guest" &&
    state.me.auth?.cap == null &&
    state.me.auth?.method !== "pat";
  if (!canUse) return null;
  return <EmailCapturePanel />;
}

function EmailCapturePanel() {
  const query = useEmailCapture(true);
  const update = useUpdateEmailCapture();
  const rotate = useRotateEmailCapture();
  const [prompt, setPrompt] = useState<ConfirmPrompt>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedAddress, setCopiedAddress] = useState<string | null>(null);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGenRef = useRef(0);
  const currentAddressRef = useRef<string | null>(null);

  const config = query.data;
  currentAddressRef.current = config?.address ?? null;

  useEffect(
    () => () => {
      copyGenRef.current += 1;
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
    },
    [],
  );

  const clearCopied = () => {
    copyGenRef.current += 1;
    if (copiedTimer.current !== null) {
      clearTimeout(copiedTimer.current);
      copiedTimer.current = null;
    }
    setCopiedAddress(null);
  };

  if (
    query.error instanceof ApiClientError &&
    (query.error.status === 404 || query.error.status === 403)
  ) {
    return null;
  }

  const anySender = config?.senderPolicy === "any_verified";
  const isCopied =
    copiedAddress !== null && copiedAddress === (config?.address ?? null);
  const canEditPolicy = Boolean(config?.address) && !rotate.isPending;

  const handleToggleEnabled = (next: boolean) => {
    setPrompt(null);
    setFeedback(null);
    setError(null);
    clearCopied();
    update.mutate(
      { enabled: next },
      {
        onError: (err) => {
          const message = errorCopy(
            err,
            "Couldn't update email capture. Try again.",
          );
          setError(message);
          toast({ title: message, tone: "danger" });
        },
      },
    );
  };

  const handleToggleAnySender = (next: boolean) => {
    if (!canEditPolicy) return;
    setFeedback(null);
    setError(null);
    if (next) {
      setPrompt("any");
      return;
    }
    setPrompt(null);
    update.mutate(
      { senderPolicy: "own_email_only" },
      {
        onError: (err) => {
          const message = errorCopy(
            err,
            "Couldn't update sender policy. Try again.",
          );
          setError(message);
          toast({ title: message, tone: "danger" });
        },
      },
    );
  };

  const handleConfirmAnySender = () => {
    if (!canEditPolicy) return;
    setPrompt(null);
    setFeedback(null);
    setError(null);
    update.mutate(
      { senderPolicy: "any_verified" },
      {
        onError: (err) => {
          const message = errorCopy(
            err,
            "Couldn't update sender policy. Try again.",
          );
          setError(message);
          toast({ title: message, tone: "danger" });
        },
      },
    );
  };

  const handleConfirmRotate = () => {
    if (rotate.isPending || update.isPending) return;
    setFeedback(null);
    setError(null);
    clearCopied();
    rotate.mutate(undefined, {
      onSuccess: () => {
        setPrompt(null);
        setFeedback("Address replaced.");
      },
      onError: (err) => {
        const message = errorCopy(
          err,
          "Couldn't replace your address. Try again.",
        );
        setError(message);
        toast({ title: message, tone: "danger" });
      },
    });
  };

  const handleCopy = async () => {
    if (!config?.address || rotate.isPending) return;
    const targetAddress = config.address;
    const gen = ++copyGenRef.current;
    setError(null);
    try {
      await navigator.clipboard.writeText(targetAddress);
      if (
        gen !== copyGenRef.current ||
        currentAddressRef.current !== targetAddress
      ) {
        return;
      }
      setCopiedAddress(targetAddress);
      setFeedback("Address copied.");
      if (copiedTimer.current !== null) clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => {
        if (gen === copyGenRef.current) setCopiedAddress(null);
        copiedTimer.current = null;
      }, COPIED_RESET_MS);
    } catch {
      if (
        gen !== copyGenRef.current ||
        currentAddressRef.current !== targetAddress
      ) {
        return;
      }
      setCopiedAddress(null);
      setFeedback("Select the address above to copy it.");
    }
  };

  return (
    <section className="oa-email-capture" aria-labelledby="oa-email-capture-h">
      <div className="oa-email-capture-card">
        <div className="oa-email-capture-head">
          <i className="oa-email-capture-seal" aria-hidden="true">
            <Mail size={17} strokeWidth={1.75} />
          </i>
          <h2 id="oa-email-capture-h">Email capture</h2>
        </div>

        {query.isPending && (
          <div className="oa-email-capture-rule">
            <p role="status" className="oa-email-capture-loading">
              Loading email capture settings...
            </p>
          </div>
        )}

        {query.isError && (
          <div className="oa-email-capture-rule">
            <div className="oa-email-capture-error" role="alert">
              Couldn't load email capture settings.
            </div>
            <div className="oa-email-capture-retry">
              <button
                type="button"
                className="oa-email-capture-btn"
                onClick={() => void query.refetch()}
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {config && (
          <>
            <div className="oa-email-capture-rule">
              <div className="oa-email-capture-line">
                <span
                  id="oa-email-capture-enable-label"
                  className="oa-email-capture-label"
                >
                  Receive email
                </span>
                <WriteLock>
                  <CaptureSwitch
                    id="oa-email-capture-enable"
                    labelledBy="oa-email-capture-enable-label"
                    describedBy="oa-email-capture-enable-help"
                    checked={config.enabled}
                    disabled={rotate.isPending}
                    onChange={handleToggleEnabled}
                  />
                </WriteLock>
              </div>
              <p
                id="oa-email-capture-enable-help"
                className="oa-email-capture-copy"
              >
                Messages and attachments save to {DEFAULT_CAPTURE_FOLDER_NAME}{" "}
                by default. Only you can read them. No AI credits used.
              </p>
            </div>

            {config.enabled && (
              <>
                <div className="oa-email-capture-box">
                  <span className="oa-email-capture-box-label">
                    Personal capture address
                  </span>
                  {config.address ? (
                    <>
                      <div
                        className="oa-email-capture-address"
                        data-testid="email-capture-address"
                      >
                        {config.address}
                      </div>
                      <div className="oa-email-capture-row oa-email-capture-box-actions">
                        <button
                          type="button"
                          className="oa-email-capture-btn"
                          disabled={rotate.isPending || !config.address}
                          onClick={() => void handleCopy()}
                        >
                          {isCopied ? (
                            <Check
                              size={15}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy
                              size={15}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                          )}
                          {isCopied ? "Copied" : "Copy address"}
                        </button>
                        <WriteLock>
                          <button
                            type="button"
                            className="oa-email-capture-btn oa-email-capture-btn--ghost"
                            disabled={rotate.isPending || update.isPending}
                            onClick={() => {
                              setFeedback(null);
                              setError(null);
                              setPrompt("rotate");
                            }}
                          >
                            <RefreshCw
                              size={15}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            Rotate address
                          </button>
                        </WriteLock>
                      </div>
                    </>
                  ) : (
                    <p role="status" className="oa-email-capture-copy">
                      Creating your capture address...
                    </p>
                  )}
                </div>

                {prompt === "rotate" && (
                  <fieldset
                    className="oa-email-capture-confirm"
                    aria-label="Confirm address rotation"
                  >
                    <b className="oa-email-capture-confirm-title">
                      Replace this address?
                    </b>
                    <p className="oa-email-capture-copy">
                      The old address stops working immediately. Saved messages
                      stay in your Library.
                    </p>
                    <div className="oa-email-capture-confirm-actions">
                      <WriteLock>
                        <button
                          type="button"
                          className="oa-email-capture-btn oa-email-capture-btn--primary"
                          disabled={rotate.isPending || update.isPending}
                          onClick={handleConfirmRotate}
                        >
                          {rotate.isPending ? "Replacing..." : "Rotate address"}
                        </button>
                      </WriteLock>
                      <button
                        type="button"
                        className="oa-email-capture-btn"
                        disabled={rotate.isPending}
                        onClick={() => setPrompt(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </fieldset>
                )}

                <div className="oa-email-capture-rule">
                  <div className="oa-email-capture-line">
                    <span
                      id="oa-email-capture-any-label"
                      className="oa-email-capture-label"
                    >
                      Allow any sender
                    </span>
                    <WriteLock>
                      <CaptureSwitch
                        id="oa-email-capture-any"
                        labelledBy="oa-email-capture-any-label"
                        describedBy="oa-email-capture-any-help"
                        checked={anySender}
                        disabled={!canEditPolicy}
                        onChange={handleToggleAnySender}
                      />
                    </WriteLock>
                  </div>
                  <p
                    id="oa-email-capture-any-help"
                    className="oa-email-capture-copy"
                  >
                    {anySender
                      ? "Anyone with this address can send you captures."
                      : "Only mail from your verified address is accepted."}
                  </p>
                </div>

                {prompt === "any" && (
                  <fieldset
                    className="oa-email-capture-confirm"
                    aria-label="Confirm sender policy change"
                  >
                    <b className="oa-email-capture-confirm-title">
                      Allow other senders?
                    </b>
                    <p className="oa-email-capture-copy">
                      Anyone who knows your address could add unwanted messages.
                    </p>
                    <div className="oa-email-capture-confirm-actions">
                      <WriteLock>
                        <button
                          type="button"
                          className="oa-email-capture-btn oa-email-capture-btn--primary"
                          disabled={!canEditPolicy}
                          onClick={handleConfirmAnySender}
                        >
                          Allow any sender
                        </button>
                      </WriteLock>
                      <button
                        type="button"
                        className="oa-email-capture-btn"
                        onClick={() => setPrompt(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </fieldset>
                )}
              </>
            )}

            {error && (
              <div className="oa-email-capture-error" role="alert">
                {error}
              </div>
            )}
            {!error && feedback && (
              <p className="oa-email-capture-status" role="status">
                {feedback}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
