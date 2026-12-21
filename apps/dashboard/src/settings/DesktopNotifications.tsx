import type { WorkspaceBridge } from "@oa/desktop-core";
import type { NotificationPrefs } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useEffect, useRef, useState } from "react";

const systems = {
  mac: {
    heading: "Notifications on this Mac",
    path: "System Settings → Notifications → Open Artifacts",
    hint: "Focus can silence alerts.",
    center: "Notification Center",
    system: "macOS",
  },
  win: {
    heading: "Notifications on this PC",
    path: "Settings → System → Notifications → Open Artifacts",
    hint: "Do not disturb can silence alerts.",
    center: "Notification Center",
    system: "Windows",
  },
  linux: {
    heading: "Desktop notifications",
    path: "your system’s notification settings for Open Artifacts",
    hint: "Do not disturb can silence alerts.",
    center: "your notification history",
    system: "",
  },
};

export function interruptionReason(prefs: NotificationPrefs, now: number) {
  if (prefs.interrupt === "none") return "Inbox only is selected.";
  const until = Date.parse(prefs.pausedUntil ?? "");
  const time = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  if (until > now)
    return `Notifications are paused until ${time.format(until)}.`;
  if (!prefs.quietHours) return "";
  const { start, end } = prefs.quietHours;
  try {
    const local = new Intl.DateTimeFormat("en-GB", {
      timeZone: prefs.timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(now);
    if (
      start < end
        ? local >= start && local < end
        : local >= start || local < end
    ) {
      const date = new Date(now);
      date.setHours(Number(end.slice(0, 2)), Number(end.slice(3)));
      return `Quiet hours are on until ${time.format(date)}.`;
    }
  } catch {
    return "";
  }
  return "";
}

export const desktopNote =
  "mt-0.5 text-[length:var(--oa-text-xs)] leading-[1.45] text-[var(--oa-text-muted)]";

export function DesktopNotifications({
  bridge,
  prefs,
  className,
}: {
  bridge: WorkspaceBridge;
  prefs: NotificationPrefs;
  className: string;
}) {
  const os = /Mac/.test(navigator.platform)
    ? systems.mac
    : /Win/.test(navigator.platform)
      ? systems.win
      : systems.linux;
  const [now, setNow] = useState(Date.now);
  const [status, setStatus] = useState<"unknown" | "blocked" | "unavailable">(
    "unknown",
  );
  const [state, setState] = useState<
    "idle" | "sending" | "requested" | "failed"
  >("idle");
  const generation = useRef(0);
  useEffect(() => {
    const refresh = () => {
      setNow(Date.now());
      const id = ++generation.current;
      void bridge
        .notificationStatus?.()
        .then((value) => {
          if (id === generation.current) setStatus(value);
        })
        .catch(() => {});
    };
    refresh();

    window.addEventListener("focus", refresh);
    return () => {
      ++generation.current;

      window.removeEventListener("focus", refresh);
    };
  }, [bridge]);
  useEffect(() => {
    const pause = Date.parse(prefs.pausedUntil ?? "") - now;
    if (!prefs.quietHours && !(pause > 0)) return;
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(60000 - (now % 60000), pause > 0 ? pause : Infinity),
    );
    return () => window.clearTimeout(timer);
  }, [now, prefs.pausedUntil, prefs.quietHours]);
  const reason = interruptionReason(prefs, now);
  const busy = state === "sending",
    failed = state === "failed";
  const unavailable = status === "unavailable",
    blocked = status === "blocked";
  const where = (
    <span className="font-medium text-[var(--oa-text-2)]">{os.path}</span>
  );
  const canTest =
    !!bridge.testNotification && !reason && !blocked && !unavailable;
  async function send() {
    if (
      !bridge.testNotification ||
      busy ||
      interruptionReason(prefs, Date.now())
    )
      return;
    setState("sending");
    let timeout: number | undefined;
    try {
      const result = await Promise.race([
        bridge.testNotification(),
        new Promise<"failed">((resolve) => {
          timeout = window.setTimeout(() => resolve("failed"), 5000);
        }),
      ]);
      if (result === "blocked" || result === "unavailable") {
        ++generation.current;
        setStatus(result);
        setState("idle");
      } else setState(result === "requested" ? "requested" : "failed");
    } catch {
      setState("failed");
    } finally {
      window.clearTimeout(timeout);
    }
  }
  return (
    <section
      aria-labelledby="oa-device-banner"
      data-banner="desktop"
      className={className}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_314px] max-md:basis-full">
          <b id="oa-device-banner" className="block font-semibold">
            {unavailable
              ? "Desktop notifications unavailable"
              : blocked
                ? "Open Artifacts notifications are off"
                : os.heading}
          </b>
          {reason && (
            <p className={desktopNote}>
              {reason} Your updates still appear in Inbox.
            </p>
          )}
          <p className={desktopNote}>
            {unavailable ? (
              "This system can’t show desktop alerts. You can still find updates in Inbox."
            ) : blocked ? (
              <>Allow alerts in {where}.</>
            ) : (
              <>
                {os.system && `${os.system} controls alerts. `}Check {where}.{" "}
                {os.hint}
              </>
            )}
          </p>
        </div>
        {canTest && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="oa-touch-hit flex-none cursor-pointer [--oa-touch-inset-y:-7px] aria-busy:min-w-[100px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)]"
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onClick={send}
          >
            {busy
              ? "Sending…"
              : failed
                ? "Try again"
                : state === "requested"
                  ? "Send again"
                  : "Send a test"}
          </Button>
        )}
      </div>
      <p
        role={failed ? "alert" : "status"}
        aria-live={failed ? "assertive" : "polite"}
        className="text-[length:var(--oa-text-sm)] leading-[1.45] text-[var(--oa-text-2)] empty:mt-0.5 not-empty:mt-2 aria-[live=assertive]:text-[var(--oa-danger)]"
      >
        {canTest &&
          (failed
            ? "Open Artifacts couldn’t request a test."
            : state === "requested"
              ? `Test requested. If no alert appeared, check ${os.center}.`
              : "")}
      </p>
    </section>
  );
}
