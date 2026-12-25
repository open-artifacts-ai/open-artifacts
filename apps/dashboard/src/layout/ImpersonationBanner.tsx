import { ADMIN_SUPPORT_ACCESS_FLAG, type Me } from "@oa/shared";
import { useEffect, useRef, useState } from "react";
import {
  formatCountdownMmSs,
  useExitImpersonation,
} from "../api/supportAccess";
import { useFlag } from "../api/useFlag";
import { useRedirect } from "../auth/redirect";
import { toast } from "./toast";
import "./impersonationBanner.css";

/**
 * Persistent top warning banner shown on every surface during a hosted
 * read-only support impersonation session (open-artifacts-cloud#1132).
 * Ported verbatim from Design of Record J9yzBFEWY1qt38YW v1 (`customer.html`).
 */
export function ImpersonationBanner({ me }: { me: Me | null }) {
  const flagOn = useFlag(ADMIN_SUPPORT_ACCESS_FLAG);
  const exit = useExitImpersonation();
  const redirect = useRedirect();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const barRef = useRef<HTMLDivElement>(null);

  const imp =
    me && me.instance.hosted === true && flagOn
      ? (me.auth?.impersonatedBy ?? null)
      : null;

  useEffect(() => {
    if (!imp) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [imp]);

  useEffect(() => {
    if (!imp) return;
    const root = document.documentElement;
    const syncHeight = () => {
      const h = barRef.current?.getBoundingClientRect().height;
      root.dataset.oaImpersonating = "true";
      root.style.setProperty(
        "--oa-imp-banner-h",
        `${Math.max(36, Math.round(h || 37))}px`,
      );
    };
    syncHeight();
    const ro =
      typeof ResizeObserver !== "undefined" && barRef.current
        ? new ResizeObserver(syncHeight)
        : null;
    if (ro && barRef.current) ro.observe(barRef.current);
    return () => {
      ro?.disconnect();
      delete root.dataset.oaImpersonating;
      root.style.removeProperty("--oa-imp-banner-h");
    };
  }, [imp]);

  if (!imp || !me) return null;

  const countdown = formatCountdownMmSs(imp.expiresAt, nowMs);

  const handleExit = () => {
    if (exit.isPending) return;
    exit.mutate(undefined, {
      onSuccess: () => {
        redirect("/");
      },
      onError: () => {
        toast({
          title: "Could not end support session",
          description: "Try again or close this tab.",
          tone: "danger",
        });
      },
    });
  };

  return (
    <div
      ref={barRef}
      className="oa-imp-banner"
      role="status"
      data-testid="impersonation-banner"
    >
      <span>Viewing as {me.user.email} (read-only)</span>
      <span>· Ends in {countdown} ·</span>
      <button
        type="button"
        className="oa-imp-banner-exit"
        data-exit=""
        disabled={exit.isPending}
        onClick={handleExit}
      >
        Exit
      </button>
    </div>
  );
}
