import {
  desktopTagVersion,
  installers,
  isDesktopReleaseTag,
  type OnboardingEvent,
  OnboardingEventSchema,
  type OnboardingStep,
  R,
  REPO_URL,
  type SetupStep,
} from "@oa/shared";
import { type MouseEvent, useEffect, useRef } from "react";
import { useMePassiveQuery } from "./useFlag";

type WithoutSurface<T> = T extends { surface: string }
  ? Omit<T, "surface">
  : never;
type Interaction = WithoutSurface<OnboardingEvent>;

// The instance is the only destination. Keep this out of the application's
// error banners, mutation retries and request logs, even during navigation.
function report(interaction: Interaction) {
  try {
    const surface = window.oaDesktop?.isDesktop
      ? "desktop"
      : window.matchMedia?.("(max-width: 640px)").matches
        ? "mobile"
        : "web";
    const step = OnboardingEventSchema.safeParse({ ...interaction, surface });
    if (!step.success) return;
    void fetch(R.onboardingEvents, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      keepalive: true,
      headers: { "Content-Type": "application/json", "X-OA-Request": "1" },
      body: JSON.stringify(step.data),
    }).catch(() => {});
  } catch {
    // A disabled or missing fetch must never affect the action being measured.
  }
}

/** Only observe the cached /me. */
export function useOnboardingEvents(stage?: OnboardingStep) {
  const { data: me, isError } = useMePassiveQuery();
  const track =
    !isError &&
    me?.instance.hosted === true &&
    me.user.role !== "guest" &&
    !me.auth?.readOnly
      ? report
      : undefined;
  const last = useRef<OnboardingStep | undefined>(undefined);
  useEffect(() => {
    // One view per visible step, including under StrictMode and checklist polls.
    const visible = track ? stage : undefined;
    if (visible && last.current !== visible)
      track?.({ event: "onboarding_step_viewed", stage: visible });
    last.current = visible;
  }, [track, stage]);
  return track;
}

// Use the step the checklist actually highlights. In particular, a member
// still naming an agent hasn't reached the publish step yet.
const stages: Partial<Record<SetupStep, OnboardingStep>> = {
  agent: "connect_apps",
  artifact: "first_artifact",
  comment: "first_comment",
};

export function useChecklistEvents(current?: SetupStep) {
  return useOnboardingEvents(current && stages[current]);
}

const releasesDownload = `${REPO_URL}/releases/download/`;
const site = "https://open-artifacts.com/download";

/** Only signed-in dashboard CTAs. The public download page belongs to the site. */
export function useDesktopDownloadClick() {
  const track = useOnboardingEvents();
  if (!track) return;
  return ({ target }: MouseEvent) => {
    if (!(target instanceof Element) || window.oaDesktop?.isDesktop) return;
    const link = target.closest<HTMLAnchorElement>(
      `a[href="${site}"],a[href="${site}/"],a[href^="${site}/?"],a[href^="${site}?"],a[href^="${releasesDownload}"]`,
    );
    if (!link) return;
    if (
      link.href === site ||
      link.href === `${site}/` ||
      link.href.startsWith(`${site}/?`) ||
      link.href.startsWith(`${site}?`)
    ) {
      let os: "macos_arm64" | "macos_x64" | "windows" | "other" = "other";
      try {
        const installer = new URL(link.href).searchParams.get("installer");
        if (installer === "mac-arm64") os = "macos_arm64";
        else if (installer === "mac-x64") os = "macos_x64";
        else if (installer === "win-x64") os = "windows";
      } catch {
        // Ignore malformed URLs and report "other".
      }
      track({ event: "onboarding_step_viewed", stage: "desktop_download" });
      track({ event: "onboarding_desktop_download_clicked", os });
      return;
    }
    const rest = link.href.slice(releasesDownload.length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return;
    const tag = rest.slice(0, slash);
    const filename = rest.slice(slash + 1);
    const match =
      /^Open-Artifacts-((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-(.+)$/.exec(
        filename,
      );
    if (
      !match ||
      !isDesktopReleaseTag(tag) ||
      desktopTagVersion(tag) !== match[1]
    )
      return;
    const id = installers.find((item) => item.suffix === match[2])?.id;
    if (!id) return;
    track({
      event: "onboarding_desktop_download_clicked",
      os:
        id === "win-x64"
          ? "windows"
          : id === "mac-arm64"
            ? "macos_arm64"
            : "macos_x64",
    });
  };
}
