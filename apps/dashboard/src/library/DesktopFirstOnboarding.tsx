import { DesktopHandoffResponseSchema, R } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { api } from "../api/client";
import { useOnboardingEvents } from "../api/onboardingEvents";
import { qk, useOnboarding, useSetOnboarding } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import {
  type DesktopDownloadTarget,
  detectDesktopDownloadTarget,
  isEmbeddedDesktopApp,
  resolveDesktopDownloadTarget,
} from "./desktopPlatform";

const NUDGE_DISMISSED_KEY = (userId: string) =>
  `oa.onboarding.desktop-nudge-dismissed.${userId}`;

function readLocalNudgeDismissed(userId: string | undefined): boolean {
  if (!userId) return false;
  try {
    return localStorage.getItem(NUDGE_DISMISSED_KEY(userId)) === "1";
  } catch {
    return false;
  }
}

function writeLocalNudgeDismissed(userId: string | undefined): void {
  if (!userId) return;
  try {
    localStorage.setItem(NUDGE_DISMISSED_KEY(userId), "1");
  } catch {
    // Storage unavailable; server persistence still applies.
  }
}

function removeLocalNudgeDismissed(userId: string | undefined): void {
  if (!userId) return;
  try {
    localStorage.removeItem(NUDGE_DISMISSED_KEY(userId));
  } catch {
    // Storage unavailable.
  }
}

function openProtocolUrl(href: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.click();
}

export function useDesktopDownloadTarget(
  enabled = true,
): DesktopDownloadTarget | null {
  const [target, setTarget] = useState<DesktopDownloadTarget | null>(() =>
    enabled ? detectDesktopDownloadTarget() : null,
  );

  useEffect(() => {
    if (!enabled) {
      setTarget(null);
      return;
    }
    setTarget(detectDesktopDownloadTarget());
    let active = true;
    void resolveDesktopDownloadTarget().then((resolved) => {
      if (active) setTarget(resolved);
    });
    return () => {
      active = false;
    };
  }, [enabled]);

  return enabled ? target : null;
}

function DownloadArrowIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d="M12 15V3M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5" />
    </svg>
  );
}

/**
 * Post-signup Desktop hero card (DoR ZH37HuGwvm3RiH9o, #5851).
 * Shown above the collapsible browser checklist on macOS and Windows only,
 * behind `onboarding.desktop_first`.
 */
export function DesktopHeroCard({ target }: { target: DesktopDownloadTarget }) {
  const desktopAppEnabled = useFlag("desktop.app");
  const [opening, setOpening] = useState(false);
  useOnboardingEvents("desktop_download");

  const handleOpenInDesktop = async () => {
    if (opening || isEmbeddedDesktopApp()) return;
    setOpening(true);
    try {
      if (desktopAppEnabled) {
        const res = await api.send(
          "POST",
          R.desktopHandoff,
          undefined,
          DesktopHandoffResponseSchema,
        );
        openProtocolUrl(
          `open-artifacts://handoff?origin=${encodeURIComponent(res.origin)}&code=${encodeURIComponent(res.code)}`,
        );
        return;
      }
    } catch {
      // Fall back to direct workspace open if handoff minting fails.
    } finally {
      setOpening(false);
    }
    openProtocolUrl(
      `open-artifacts://open?url=${encodeURIComponent(`${location.origin}/`)}`,
    );
  };

  return (
    <section
      aria-labelledby="oa-desktop-hero-h"
      data-desktop-onboarding-hero=""
      className="rounded-lg border border-border bg-card p-[var(--oa-space-4)]"
    >
      <h2
        id="oa-desktop-hero-h"
        className="m-0 mb-[4px] text-[length:var(--oa-text-md)] font-semibold"
      >
        Get Open Artifacts Desktop
      </h2>
      <ul className="m-0 mb-[12px] list-none pl-[18px] text-[13px] leading-[1.7]">
        <li>Connect your AI apps in one click</li>
        <li>Get notified when an agent needs you</li>
        <li>Bring in folders and memories from this computer</li>
      </ul>
      <div className="mb-[8px] flex flex-wrap gap-[8px]">
        <a
          href={target.downloadUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-[30px] items-center gap-[6px] rounded-[6px] border border-[var(--oa-accent)] bg-[var(--oa-accent)] px-[12px] text-[13px] font-medium text-[var(--oa-accent-text)] no-underline hover:bg-[var(--oa-accent-fg)]"
        >
          <DownloadArrowIcon />
          {target.downloadLabel}
        </a>
        <button
          type="button"
          disabled={opening}
          onClick={() => void handleOpenInDesktop()}
          className="inline-flex h-[30px] cursor-pointer items-center gap-[6px] rounded-[6px] border border-[var(--oa-border)] bg-transparent px-[12px] text-[13px] font-medium text-[var(--oa-text)] hover:bg-[var(--oa-surface-2)] disabled:opacity-60"
        >
          Open in Desktop
        </button>
      </div>
      <p className="m-0 text-[12px] text-[var(--oa-text-2)]">
        {target.previewNote}
      </p>
    </section>
  );
}

/**
 * Collapsible browser fallback underneath `DesktopHeroCard` (DoR ZH37HuGwvm3RiH9o).
 * Retains the existing checklist (`VisualOnboarding` and all steps) unchanged.
 */
export function DesktopBrowserFallback({ children }: { children: ReactNode }) {
  return (
    <details data-desktop-browser-fallback="">
      <summary className="cursor-pointer px-[2px] py-[10px] text-[13px] font-medium">
        Staying in the browser?
      </summary>
      {children}
    </details>
  );
}

/**
 * Quiet dismissible returning-user Desktop line above the Library (DoR ZH37HuGwvm3RiH9o).
 * Shown on macOS/Windows only when:
 * - `onboarding.desktop_first` is enabled
 * - the user is a returning non-guest member (post-signup checklist is hidden/completed)
 * - not running inside embedded Desktop
 * - Desktop has never connected (`desktopConnected !== true`)
 * - user has not clicked "Not now" (`desktopNudgeDismissed !== true`)
 */
export function DesktopReturnNudge() {
  const desktopFirst = useFlag("onboarding.desktop_first");
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const userId = me?.user.id;
  const nonGuest = me !== null && me.user.role !== "guest";
  const target = useDesktopDownloadTarget(desktopFirst && nonGuest);
  const eligible = desktopFirst && nonGuest && target !== null;
  const onboarding = useOnboarding(eligible);
  const setOnboarding = useSetOnboarding(
    me && me.user.role !== "owner" && userId ? { userId } : undefined,
  );
  const qc = useQueryClient();
  const [optimisticDismissed, setOptimisticDismissed] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  const localDismissed = readLocalNudgeDismissed(userId);
  const data = onboarding.data;
  // Returning user = their post-signup checklist is already finished or hidden.
  const isReturning = data?.dismissed === true || data?.completed === true;
  const show =
    eligible &&
    onboarding.isSuccess &&
    isReturning &&
    data.desktopConnected !== true &&
    data.desktopNudgeDismissed !== true &&
    !localDismissed &&
    !optimisticDismissed;

  useOnboardingEvents(show ? "desktop_download" : undefined);

  if (!show || !target) return null;

  const dismiss = () => {
    const previous = qc.getQueryData(qk.onboarding);
    setDismissError(null);
    setOptimisticDismissed(true);
    writeLocalNudgeDismissed(userId);
    qc.setQueryData(qk.onboarding, (prev: typeof data) =>
      prev ? { ...prev, desktopNudgeDismissed: true } : prev,
    );
    setOnboarding.mutate(
      { desktopNudgeDismissed: true },
      {
        onSuccess: (updated) => {
          setDismissError(null);
          if (updated) qc.setQueryData(qk.onboarding, updated);
        },
        onError: () => {
          setOptimisticDismissed(false);
          removeLocalNudgeDismissed(userId);
          qc.setQueryData(qk.onboarding, previous);
          setDismissError("Could not hide right now. Try again.");
        },
      },
    );
  };

  return (
    <div
      data-desktop-return-nudge=""
      className="flex flex-wrap items-center gap-[8px] rounded-lg border border-border bg-card px-[14px] py-[10px]"
    >
      <span className="min-w-[180px] flex-1 text-[13px]">
        <b>Get the Desktop app.</b> Notifications and one-click AI setup.
      </span>
      <div className="flex shrink-0 items-center gap-[8px]">
        <a
          href={target.downloadUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-[30px] items-center gap-[6px] rounded-[6px] border border-[var(--oa-accent)] bg-[var(--oa-accent)] px-[12px] text-[13px] font-medium text-[var(--oa-accent-text)] no-underline hover:bg-[var(--oa-accent-fg)]"
        >
          Get Desktop
        </a>
        <button
          type="button"
          onClick={dismiss}
          className="inline-flex h-[30px] cursor-pointer items-center gap-[6px] rounded-[6px] border border-[var(--oa-border)] bg-transparent px-[12px] text-[13px] font-medium text-[var(--oa-text)] hover:bg-[var(--oa-surface-2)]"
        >
          Not now
        </button>
      </div>
      {dismissError && (
        <p role="alert" className="m-0 w-full text-[12px] text-destructive">
          {dismissError}
        </p>
      )}
    </div>
  );
}
