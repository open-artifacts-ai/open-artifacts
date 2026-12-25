import { ADMIN_SUPPORT_ACCESS_FLAG, type Me } from "@oa/shared";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@oa/ui/shadcn";
import { useEffect, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  formatCountdownMmSs,
  formatSupportAccessUtc,
  useAllowSupportAccess,
  useRevokeSupportAccess,
  useSupportAccessStatus,
} from "../api/supportAccess";
import { useFlag } from "../api/useFlag";
import { useSingleFlight } from "../api/useSingleFlight";
import { Notice } from "../layout/Notice";
import { CARD, GAP, INSET } from "./ui";

/**
 * Account > Profile: Support access card (hosted only, gated on `admin.support_access`).
 * Ported verbatim from Design of Record J9yzBFEWY1qt38YW v1 (`customer.html`).
 */
export function SupportAccessCard({ me }: { me: Me }) {
  const flagOn = useFlag(ADMIN_SUPPORT_ACCESS_FLAG);
  const hosted = me.instance.hosted === true;
  const isGuest = me.user.role === "guest";
  const isImpersonated = Boolean(me.auth?.impersonatedBy);

  const visible = hosted && flagOn && !isGuest;
  const query = useSupportAccessStatus(visible && !isImpersonated);
  const allow = useAllowSupportAccess();
  const revoke = useRevokeSupportAccess();
  const once = useSingleFlight();

  const [confirming, setConfirming] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const status = query.data;
  const liveExpiresAt =
    me.auth?.impersonatedBy?.expiresAt ??
    (status?.state === "live" ? status.impersonationExpiresAt : null);
  const isLive = Boolean(liveExpiresAt);

  useEffect(() => {
    if (!isLive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [isLive]);

  if (!visible) return null;

  const busy = allow.isPending || revoke.isPending;
  const serverState = status?.state ?? "off";
  const viewState = isImpersonated
    ? "live"
    : confirming && (serverState === "off" || serverState === "used")
      ? "confirm"
      : serverState;

  const roClass = isImpersonated ? "opacity-45 pointer-events-none" : "";

  const handleAllow = () => {
    if (busy || isImpersonated) return;
    setActionError(null);
    once((done) => {
      allow.mutate(undefined, {
        onSuccess: () => {
          setConfirming(false);
        },
        onError: (err) => {
          setConfirming(false);
          setActionError(
            err instanceof ApiClientError && err.message
              ? err.message
              : "Could not allow support access. Try again.",
          );
        },
        onSettled: done,
      });
    });
  };

  const handleRevoke = () => {
    if (busy || isImpersonated) return;
    setActionError(null);
    once((done) => {
      revoke.mutate(undefined, {
        onSuccess: () => {
          setConfirming(false);
        },
        onError: (err) => {
          setActionError(
            err instanceof ApiClientError && err.message
              ? err.message
              : "Could not update support access. Try again.",
          );
        },
        onSettled: done,
      });
    });
  };

  return (
    <section
      className="min-w-0"
      id="sa"
      aria-labelledby="oa-profile-support-access"
      data-testid="support-access-card"
    >
      <Card className={CARD}>
        <CardHeader
          className={`flex min-h-[30px] items-center justify-between ${GAP} ${INSET}`}
        >
          <CardTitle>
            <h2
              id="oa-profile-support-access"
              className="leading-none font-semibold"
            >
              Support access
            </h2>
          </CardTitle>
        </CardHeader>
        <CardContent className={`grid min-w-0 ${GAP} ${INSET}`}>
          {actionError && (
            <Notice
              tone="danger"
              title="Support access error"
              onDismiss={() => setActionError(null)}
            >
              {actionError}
            </Notice>
          )}

          {viewState === "off" && (
            <div data-sa="off" className="grid gap-3">
              <p className="m-0 text-[length:var(--oa-text-sm)]">
                Let Open Artifacts support view your account, read-only, to help
                with a problem.
              </p>
              <p className="m-0 text-[length:var(--oa-text-xs)] text-muted-foreground">
                Support cannot change, share, delete or download anything, or
                see your sign-in or billing settings.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  className={roClass}
                  onClick={() => {
                    setActionError(null);
                    setConfirming(true);
                  }}
                >
                  Allow support access
                </Button>
              </div>
            </div>
          )}

          {viewState === "confirm" && (
            <div data-sa="confirm" className="grid gap-3">
              <p className="m-0 text-[length:var(--oa-text-sm)]">
                Allow support to view your account once? They will see what you
                see, including page contents, for up to 30 minutes.
              </p>
              <p className="m-0 text-[length:var(--oa-text-xs)] text-muted-foreground">
                Unused access expires in 24 hours. You can revoke it at any
                time.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  className={roClass}
                  onClick={handleAllow}
                >
                  Allow once
                </Button>
                <button
                  type="button"
                  className={`settings-return ${roClass}`.trim()}
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  onClick={() => {
                    setActionError(null);
                    setConfirming(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {viewState === "granted" && status?.expiresAt && (
            <div data-sa="granted" className="grid gap-3">
              <p className="m-0 text-[length:var(--oa-text-sm)]">
                Support access is allowed until{" "}
                {formatSupportAccessUtc(status.expiresAt)}. Not used yet.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`settings-return ${roClass}`.trim()}
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  onClick={handleRevoke}
                >
                  Revoke
                </button>
              </div>
            </div>
          )}

          {viewState === "live" && liveExpiresAt && (
            <div data-sa="live" className="grid gap-3">
              <p className="m-0 text-[length:var(--oa-text-sm)]">
                Support is viewing your account now. Ends in{" "}
                {formatCountdownMmSs(liveExpiresAt, nowMs)}.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  className={roClass}
                  onClick={handleRevoke}
                >
                  End access
                </Button>
              </div>
            </div>
          )}

          {viewState === "used" && status?.lastViewedAt && (
            <div data-sa="used" className="grid gap-3">
              <p className="m-0 text-[length:var(--oa-text-sm)]">
                Support viewed your account on{" "}
                {formatSupportAccessUtc(status.lastViewedAt)} for{" "}
                {status.lastDurationMinutes ?? 1}{" "}
                {(status.lastDurationMinutes ?? 1) === 1 ? "minute" : "minutes"}
                . Access has ended.
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={`settings-return ${roClass}`.trim()}
                  disabled={busy || isImpersonated}
                  data-ro={isImpersonated ? "true" : undefined}
                  onClick={() => {
                    setActionError(null);
                    setConfirming(true);
                  }}
                >
                  Allow support access
                </button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
