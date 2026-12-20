/**
 * Settings › Notifications, rebuilt for #3024 step 3 from the approved mock
 * (https://artifacts.leourbina.com/a/xzjpm4gQSC4S8cgX). One page, no matrix:
 * what interrupts this account, this device's banner, every device, a pause and
 * quiet hours, the lock screen, and the muted list. Everything always lands in
 * the Inbox; these settings decide only what interrupts you.
 */
import {
  type InboxMutes,
  type NotificationPrefs,
  PushTestResultSchema,
  R,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { useFlag } from "../api/useFlag";
import {
  browserTimeZone,
  useMutes,
  usePrefs,
  useSavePrefs,
  useUnmute,
} from "../foryou/api";
import { muteErrorCopy } from "../foryou/prefsContract";
import {
  iosNeedsHomeScreen,
  PermissionRefused,
  PUSH_WORDS,
  permission,
  pushSubsKey,
  pushSupported,
  thisBrowser,
  thisSubscription,
  turnOn,
  useApnsDevices,
  useMeId,
  usePatchSubscription,
  usePushKey,
  usePushSubscriptions,
  useRemoveApnsDevice,
} from "../foryou/push";
import { useDesktopWorkspace } from "../layout/DesktopWorkspace";
import { toast } from "../layout/toast";
import { DesktopNotifications, desktopNote } from "./DesktopNotifications";
import { OptionSelect } from "./OptionSelect";
import { Switch } from "./spaces/Switch";

const MUTED_SM = "text-[length:var(--oa-text-xs)] text-[var(--oa-text-muted)]";
const BOX =
  "rounded-[var(--oa-radius-lg)] border border-[var(--oa-divider)] bg-[var(--oa-surface)] px-3.5 py-3 text-[length:var(--oa-text-sm)]";
const ROW =
  "flex flex-nowrap items-center justify-between gap-[var(--oa-space-3)] py-2.5";
/** The second line of a row at <=600 (the quiet-hours times). */
const SUBROW =
  "flex flex-wrap items-center justify-end gap-2 pb-2 text-[length:var(--oa-text-sm)]";

/** Quiet hours when turned on: 22:00 to 08:00. */
export const QUIET_DEFAULT = { start: "22:00", end: "08:00" };

/** Every half hour, "00:00" to "23:30". */
export const HALF_HOURS = Array.from({ length: 48 }, (_, i) => {
  const t = `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`;
  return { value: t, label: t };
});

/** How long a pause lasts, in the words of the button that sets it. */
export const PAUSE_CHOICES = [
  { key: "30m", label: "30 min", ms: 30 * 60_000 },
  { key: "1h", label: "1 h", ms: 60 * 60_000 },
  { key: "tomorrow", label: "Until tomorrow", ms: 0 },
] as const;

/** The time a pause ends: 30 minutes, an hour, or 08:00 tomorrow, in the browser's zone. */
export function pauseUntil(key: string, now = Date.now()): number {
  if (key !== "tomorrow") {
    const c = PAUSE_CHOICES.find((x) => x.key === key);
    return now + (c?.ms || 30 * 60_000);
  }
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(8, 0, 0, 0);
  return d.getTime();
}

/** "14:30" in the browser's zone. */
export const clock = (ms: number) =>
  new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));

/** The level in the words the rest of the page uses. */
export const levelWords = (interrupt: NotificationPrefs["interrupt"]) =>
  interrupt === "none"
    ? "nothing"
    : interrupt === "everything"
      ? "everything for you"
      : "asks and @-mentions";

/** Shown only when the server has For you (Me.inbox). */
export function ForYouPrefs() {
  const prefs = usePrefs(true);
  const mutes = useMutes(true);
  const { bridge } = useDesktopWorkspace();
  const key = usePushKey(!bridge);
  // Lifted here: the banner and the device list say the same thing about this browser.
  const [perm] = useState(() =>
    bridge ? ("unsupported" as const) : permission(),
  );
  if (!prefs.data || (!bridge && key.isPending)) return null;
  return (
    <>
      {bridge ? (
        <DesktopNotifications
          bridge={bridge}
          prefs={prefs.data}
          className={BOX}
        />
      ) : (
        <DeviceBanner
          prefs={prefs.data}
          pushKey={key.data ?? null}
          perm={perm}
        />
      )}
      <Level prefs={prefs.data} />
      <Devices desktop={!!bridge} pushKey={key.data ?? null} perm={perm} />
      <Schedule prefs={prefs.data} />
      <LockScreen prefs={prefs.data} />
      {mutes.data && <Muted items={mutes.data.items} />}
    </>
  );
}

/** What a save sends: the whole prefs, in the browser's zone (quiet hours are in it). */
export const prefsToSave = (next: NotificationPrefs): NotificationPrefs => ({
  ...next,
  timeZone: browserTimeZone(),
});

function useSave() {
  const save = useSavePrefs();
  return (next: NotificationPrefs) =>
    save.mutate(prefsToSave(next), {
      onError: () =>
        toast({ title: "Couldn't save. Try again.", tone: "danger" }),
    });
}

/**
 * #3024 step 3: "Send a test". One notification through the whole path to every
 * enrolled device. The page then says what happened, and offers the checklist
 * when nothing shows.
 */
function useSendTest() {
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "sending" }
    | { kind: "sent"; sent: number; devices: number }
    | { kind: "failed" }
  >({ kind: "idle" });
  const send = async () => {
    setState({ kind: "sending" });
    try {
      const r = await api.send(
        "POST",
        R.mePushTest,
        undefined,
        PushTestResultSchema,
      );
      setState({ kind: "sent", ...r });
    } catch {
      setState({ kind: "failed" });
      toast({ title: "Couldn't send a test. Try again.", tone: "danger" });
    }
  };
  return { state, send };
}

const CHECKLIST = [
  "Is Focus or Do Not Disturb on? Turn it off and send again.",
  "Is your browser allowed on this computer? Open System Settings, then Notifications.",
  "Is this site allowed in your browser? Click the lock icon in the address bar.",
  "Is Pause on? The banner would say Paused.",
];

/** After a test: what happened, and what to check when nothing shows. */
function TestResult({
  state,
}: {
  state: ReturnType<typeof useSendTest>["state"];
}) {
  const [open, setOpen] = useState(false);
  if (state.kind === "idle" || state.kind === "sending") return null;
  if (state.kind === "failed") return null;
  if (state.devices === 0)
    return (
      <p data-test-result="no-device" className={`m-0 pt-1 ${MUTED_SM}`}>
        Nothing was sent: no device is on for this account yet.
      </p>
    );
  if (state.sent === 0)
    return (
      <p data-test-result="refused" className={`m-0 pt-1 ${MUTED_SM}`}>
        Sent, but no device took it. Check the list below.
      </p>
    );
  return (
    <div data-test-result="sent" className="pt-1">
      <p className={`m-0 ${MUTED_SM}`}>
        Sent. It should show in a few seconds.{" "}
        <button
          type="button"
          className="underline"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? "Hide what to check" : "Didn't see it? Here's what to check."}
        </button>
      </p>
      {open && (
        <ol className={`m-0 mt-1 grid list-none gap-1 p-0 ${MUTED_SM}`}>
          {CHECKLIST.map((line, i) => (
            <li key={line} className="flex gap-2">
              <span aria-hidden="true">{i + 1}</span>
              <span>{line}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

type BannerState = "on" | "off" | "blocked" | "unsupported";

/** The four states this device can be in, from the browser's own answer. */
function bannerState({
  on,
  perm,
  supported,
  ios,
}: {
  on: boolean | undefined;
  perm: NotificationPermission | "unsupported";
  supported: boolean;
  ios: boolean;
}): BannerState {
  if (perm === "denied") return "blocked";
  if (ios || !supported) return "unsupported";
  return on ? "on" : "off";
}

/**
 * This device's banner: the only place "this computer" gets its own words. Its
 * switch and this browser's device row are the same setting.
 */
function DeviceBanner({
  prefs,
  pushKey,
  perm,
}: {
  prefs: NotificationPrefs;
  pushKey: string | null;
  perm: NotificationPermission | "unsupported";
}) {
  const supported = pushSupported();
  const ios = iosNeedsHomeScreen();
  const subs = usePushSubscriptions(pushKey !== null && supported);
  const meId = useMeId();
  const qc = useQueryClient();
  const patch = usePatchSubscription();
  const mine = thisSubscription(subs.data, meId);
  const on = !!mine;
  const [busy, setBusy] = useState(false);
  const { state, send } = useSendTest();
  const level = levelWords(prefs.interrupt);
  const state_ = bannerState({ on, perm, supported, ios });

  const turnItOn = async () => {
    if (!pushKey) return;
    setBusy(true);
    try {
      await turnOn(pushKey, thisBrowser(), meId);
      await qc.invalidateQueries({ queryKey: pushSubsKey });
    } catch (e) {
      if (e instanceof PermissionRefused) {
        toast({
          title: "Your browser is blocking notifications.",
          tone: "danger",
        });
      } else {
        toast({
          title: "Couldn't turn on notifications. Try again.",
          tone: "danger",
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const turnItOff = () => {
    if (!mine) return;
    patch.mutate(
      { id: mine.id, body: { needsYou: false } },
      {
        onError: (e) => {
          if ((e as { status?: number } | null)?.status === 404)
            void qc.invalidateQueries({ queryKey: pushSubsKey });
          toast({ title: "Couldn't turn off notifications.", tone: "danger" });
        },
        onSuccess: () => {
          void navigator.serviceWorker
            ?.getRegistration()
            .then((r) => r?.pushManager.getSubscription())
            .then((s) => s?.unsubscribe())
            .catch(() => false);
          toast({ title: "Notifications turned off for this computer." });
        },
      },
    );
  };

  const title = {
    on: "On for this computer",
    off: "Off on this computer",
    blocked: "Your browser blocks notifications",
    unsupported: "This browser can't show notifications",
  }[state_];
  const line = {
    on: `${thisBrowser()}. ${
      prefs.interrupt === "everything"
        ? "Everything for you pops up here."
        : prefs.interrupt === "none"
          ? "Nothing interrupts you while Nothing is chosen."
          : "Asks and @-mentions pop up here."
    }`,
    off: `${thisBrowser()}. Turn it on to hear about ${level} as ${
      prefs.interrupt === "everything" ? "it happens" : "they happen"
    }.`,
    blocked:
      "You said no once. Your browser remembers. Change it here, then come back.",
    unsupported: pushKey
      ? "On iPhone and iPad, notifications work only from a Home Screen app."
      : PUSH_WORDS.cant,
  }[state_];
  return (
    <section
      aria-labelledby="oa-device-banner"
      data-banner={state_}
      className={BOX}
    >
      <div className="flex flex-wrap items-start justify-between gap-[var(--oa-space-3)]">
        <div className="min-w-0">
          <b id="oa-device-banner" className="block font-semibold">
            {title}
          </b>
          <p className={`m-0 ${MUTED_SM}`}>{line}</p>
          {state_ === "blocked" && (
            <ol className={`m-0 mt-1 grid list-none gap-0.5 p-0 ${MUTED_SM}`}>
              <li>Click the lock icon in the address bar.</li>
              <li>Find Notifications and choose Allow.</li>
              <li>Reload this page.</li>
            </ol>
          )}
          {state_ === "unsupported" && ios && (
            <ol className={`m-0 mt-1 grid list-none gap-0.5 p-0 ${MUTED_SM}`}>
              <li>Open this site in Safari.</li>
              <li>Tap the Share button.</li>
              <li>Tap Add to Home Screen, then Add.</li>
              <li>
                Open it from your Home Screen, then turn notifications on.
              </li>
            </ol>
          )}
          <TestResult state={state} />
        </div>
        <div className="flex flex-none items-center gap-2">
          {state_ === "on" && (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={state.kind === "sending"}
                onClick={() => void send()}
              >
                Send a test
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-[var(--oa-text-muted)] hover:text-[var(--oa-text)]"
                disabled={patch.isPending}
                onClick={turnItOff}
              >
                Turn off
              </Button>
            </>
          )}
          {state_ === "off" && pushKey !== null && (
            <Button size="sm" disabled={busy} onClick={() => void turnItOn()}>
              Turn on
            </Button>
          )}
          {state_ === "blocked" && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                window.location.reload();
              }}
            >
              Check again
            </Button>
          )}
        </div>
      </div>
    </section>
  );
}

/** What interrupts this account: three choices, one default. */
function Level({ prefs }: { prefs: NotificationPrefs }) {
  const save = useSave();
  const picked = prefs.interrupt ?? "mentions";
  const options = [
    {
      value: "everything",
      title: "Everything for me",
      line: "Asks, @-mentions, replies in threads I'm part of, and shares.",
    },
    {
      value: "mentions",
      title: "Asks and @-mentions",
      line: "Asks, and when a person or agent @-mentions you. Other replies and shares stay silent in Updates.",
    },
    {
      value: "none",
      title: "Nothing (Inbox only)",
      line: "No push notifications. Asks still show in Inbox > Needs you; @-mentions, replies, and shares stay in Updates.",
    },
  ] as const;
  return (
    <section aria-labelledby="oa-interrupt" className={BOX}>
      <b id="oa-interrupt" className="block font-semibold">
        Notify me about
      </b>
      <p className={`m-0 mt-0.5 mb-2 ${MUTED_SM}`}>
        Controls what sends push notifications. Asks show in{" "}
        <b className="whitespace-nowrap font-medium text-[var(--oa-text)]">
          Inbox &gt; Needs you
        </b>
        ; @-mentions, replies, and shares show in{" "}
        <b className="font-medium text-[var(--oa-text)]">Updates</b>.
      </p>
      <div className="grid gap-1">
        {options.map((o) => (
          <label
            key={o.value}
            className="flex cursor-pointer items-start gap-2 rounded-lg px-1 py-1.5 hover:bg-[var(--oa-surface-2,transparent)]"
          >
            <input
              type="radio"
              name="oa-interrupt-level"
              className="mt-1 accent-[var(--oa-text)]"
              value={o.value}
              checked={picked === o.value}
              onChange={() =>
                save({
                  ...prefs,
                  interrupt: o.value,
                  needsYou: { inApp: true, browser: o.value !== "none" },
                })
              }
            />
            <span className="min-w-0">
              <b className="font-medium">{o.title}</b>
              {o.value === "mentions" && (
                <span className={`ml-1 ${MUTED_SM}`}>Default</span>
              )}
              <span className={`block ${MUTED_SM}`}>{o.line}</span>
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

/** Every device this account is on, with its state and a Remove (off deletes it). */
function Devices({
  desktop,
  pushKey,
  perm,
}: {
  desktop: boolean;
  pushKey: string | null;
  perm: NotificationPermission | "unsupported";
}) {
  const supported = !desktop && pushSupported();
  const subs = usePushSubscriptions(desktop || (pushKey !== null && supported));
  const meId = useMeId();
  const qc = useQueryClient();
  const patch = usePatchSubscription();
  const mine = desktop ? undefined : thisSubscription(subs.data, meId);
  const items = subs.data?.items ?? [];
  // #4453: the member's iPhones, listed only while mobile.apns_push is on.
  const apnsOn = useFlag("mobile.apns_push");
  const phones = useApnsDevices(apnsOn).data?.items ?? [];
  const removePhone = useRemoveApnsDevice();

  const remove = (id: string, name: string) =>
    patch.mutate(
      { id, body: { needsYou: false } },
      {
        onError: (e) => {
          if ((e as { status?: number } | null)?.status === 404)
            void qc.invalidateQueries({ queryKey: pushSubsKey });
          toast({ title: "Couldn't remove that device.", tone: "danger" });
        },
        onSuccess: () => {
          // This browser's row removed: its own push subscription goes too.
          if (id === mine?.id)
            void navigator.serviceWorker
              ?.getRegistration()
              .then((r) => r?.pushManager.getSubscription())
              .then((s) => s?.unsubscribe())
              .catch(() => false);
          toast({ title: `${name} won't get notifications.` });
        },
      },
    );

  return (
    <section aria-labelledby="oa-devices" className={BOX}>
      <b id="oa-devices" className="block font-semibold">
        Your devices
      </b>
      {desktop &&
        items.length === 0 &&
        phones.length === 0 &&
        subs.isSuccess && (
          <p className={desktopNote}>
            No browsers or phones connected. Desktop alerts are managed
            separately.
          </p>
        )}
      {!desktop &&
        items.length === 0 &&
        phones.length === 0 &&
        pushKey === null && (
          <p className={`m-0 mt-1 ${MUTED_SM}`}>
            This site can't send notifications yet. An owner can turn that on by
            upgrading the instance.
          </p>
        )}
      <ul
        className="m-0 mt-1 list-none p-0"
        hidden={desktop && !items.length && !phones.length}
      >
        {items.map((d) => {
          const here = d.id === mine?.id;
          const name = d.label ?? thisBrowser();
          const refused =
            d.lastProviderStatus !== null &&
            d.lastProviderStatus !== undefined &&
            d.lastProviderStatus >= 400;
          return (
            <li key={d.id} className={ROW}>
              <span className="min-w-0 break-words">
                <b className="block font-medium">
                  {name}
                  {here && (
                    <span className={`ml-1 ${MUTED_SM}`}>this computer</span>
                  )}
                </b>
                {refused && d.lastProviderReason && (
                  <span className={`block ${MUTED_SM}`}>
                    The push service refused it: {d.lastProviderReason}
                  </span>
                )}
                {!refused && d.lastSentAt && (
                  <span className={`block ${MUTED_SM}`}>
                    Last sent {new Date(d.lastSentAt).toLocaleString()}
                  </span>
                )}
              </span>
              <div className="flex flex-none items-center gap-2">
                <span
                  data-device="on"
                  className="rounded-full border border-[var(--oa-divider)] px-2 py-0.5 text-[length:var(--oa-text-xs)]"
                >
                  On
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Remove ${name}`}
                  onClick={() => remove(d.id, name)}
                >
                  Remove
                </Button>
              </div>
            </li>
          );
        })}
        {apnsOn &&
          phones.map((d) => {
            const name = d.label ?? "iPhone";
            const refused =
              d.lastProviderStatus !== null &&
              d.lastProviderStatus !== undefined &&
              d.lastProviderStatus >= 400;
            return (
              <li key={d.id} data-device="iphone" className={ROW}>
                <span className="min-w-0 break-words">
                  <b className="block font-medium">
                    {name}
                    {d.environment === "sandbox" && (
                      <span className={`ml-1 ${MUTED_SM}`}>Sandbox</span>
                    )}
                  </b>
                  <span className={`block ${MUTED_SM}`}>
                    Added {new Date(d.createdAt).toLocaleDateString()}
                  </span>
                  {refused && d.lastProviderReason && (
                    <span className={`block ${MUTED_SM}`}>
                      Apple refused it: {d.lastProviderReason}
                    </span>
                  )}
                  {!refused && d.lastSentAt && (
                    <span className={`block ${MUTED_SM}`}>
                      Last sent {new Date(d.lastSentAt).toLocaleString()}
                    </span>
                  )}
                </span>
                <div className="flex flex-none items-center gap-2">
                  <span
                    data-device="on"
                    className="rounded-full border border-[var(--oa-divider)] px-2 py-0.5 text-[12px]"
                  >
                    On
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    aria-label={`Remove ${name}`}
                    onClick={() =>
                      removePhone.mutate(d.id, {
                        onError: () =>
                          toast({
                            title: "Couldn't remove that device.",
                            tone: "danger",
                          }),
                        onSuccess: () =>
                          toast({
                            title: `${name} won't get notifications.`,
                          }),
                      })
                    }
                  >
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        {items.length === 0 &&
          phones.length === 0 &&
          pushKey !== null &&
          supported && (
            <li className={ROW}>
              <span className="min-w-0">
                <span className={`block ${MUTED_SM}`}>No devices yet</span>
              </span>
            </li>
          )}
      </ul>
      {perm === "denied" && pushKey !== null && supported && (
        <p className={`m-0 mt-1 ${MUTED_SM}`}>
          Your browser is blocking notifications.
        </p>
      )}
      {(!desktop || items.length > 0 || phones.length > 0) && (
        <p className={`m-0 mt-1 ${MUTED_SM}`}>
          {!desktop && iosNeedsHomeScreen()
            ? "Add your iPhone: open this site in Safari, tap Share, tap Add to Home Screen, then turn it on there."
            : "Turning a device off removes it, and its notifications stop."}
        </p>
      )}
    </section>
  );
}

/** A pause (a quick snooze) and quiet hours (every day). Both hold interruptions only. */
function Schedule({ prefs }: { prefs: NotificationPrefs }) {
  const save = useSave();
  const quiet = prefs.quietHours;
  const pausedUntil = prefs.pausedUntil ? Date.parse(prefs.pausedUntil) : null;
  const paused = pausedUntil !== null && pausedUntil > Date.now();
  return (
    <section aria-labelledby="oa-schedule" className={BOX}>
      <b id="oa-schedule" className="block font-semibold">
        Schedule
      </b>
      <div
        className={`${ROW} max-[600px]:flex-col max-[600px]:items-stretch max-[600px]:gap-2`}
      >
        <div className="min-w-0">
          <b className="font-medium">Pause notifications</b>
          <p className={`m-0 ${MUTED_SM}`}>
            {paused
              ? `Paused until ${clock(pausedUntil)}.`
              : "Stop notifications for a while."}
          </p>
        </div>
        {paused ? (
          <Button
            size="sm"
            onClick={() => save({ ...prefs, pausedUntil: null })}
          >
            Resume
          </Button>
        ) : (
          <div className="flex flex-none flex-wrap gap-1.5 max-[600px]:justify-start">
            {PAUSE_CHOICES.map((c) => (
              <Button
                key={c.key}
                variant="outline"
                size="sm"
                onClick={() =>
                  save({
                    ...prefs,
                    pausedUntil: new Date(pauseUntil(c.key)).toISOString(),
                  })
                }
              >
                {c.label}
              </Button>
            ))}
          </div>
        )}
      </div>
      <div className={ROW}>
        <div className="min-w-0">
          <b className="font-medium">Quiet hours</b>
          <p className={`m-0 ${MUTED_SM}`}>
            Nothing interrupts in this window, every day.
          </p>
        </div>
        <div className="flex flex-none items-center">
          <Switch
            label="Quiet hours"
            checked={quiet !== null}
            onChange={(next) =>
              save({ ...prefs, quietHours: next ? QUIET_DEFAULT : null })
            }
          />
        </div>
      </div>
      {quiet !== null && (
        <div className={SUBROW}>
          <span className="w-[88px]">
            <OptionSelect
              label="Quiet hours start"
              value={quiet.start}
              options={HALF_HOURS}
              onChange={(start) =>
                save({ ...prefs, quietHours: { ...quiet, start } })
              }
            />
          </span>
          <span className={MUTED_SM}>to</span>
          <span className="w-[88px]">
            <OptionSelect
              label="Quiet hours end"
              value={quiet.end}
              options={HALF_HOURS}
              onChange={(end) =>
                save({ ...prefs, quietHours: { ...quiet, end } })
              }
            />
          </span>
        </div>
      )}
    </section>
  );
}

/** What a lock screen shows: the words, or just that someone asked. */
function LockScreen({ prefs }: { prefs: NotificationPrefs }) {
  const save = useSave();
  return (
    <section aria-labelledby="oa-lock" className={BOX}>
      <b id="oa-lock" className="block font-semibold">
        On lock screens
      </b>
      <div className={ROW}>
        <div className="min-w-0">
          <b className="font-medium">Show the text of the ask or comment</b>
          <p className={`m-0 ${MUTED_SM}`}>
            When off, a lock screen says “Someone asked you something”.
          </p>
        </div>
        <Switch
          label="Show the text of the ask or comment"
          checked={prefs.lockScreenDetail}
          onChange={(on) => save({ ...prefs, lockScreenDetail: on })}
        />
      </div>
    </section>
  );
}

/** What is muted now; muting itself lives on an agent's face menu and a page's menu. */
function Muted({ items }: { items: InboxMutes["items"] }) {
  const unmute = useUnmute();
  return (
    <section aria-labelledby="oa-muted" className={BOX}>
      <b id="oa-muted" className="block font-semibold">
        Muted
      </b>
      {items.length === 0 ? (
        <p className={`m-0 mt-1 ${MUTED_SM}`}>
          Nothing muted. Mute an agent or a page from its menu.
        </p>
      ) : (
        <ul className="m-0 mt-1 list-none p-0">
          {items.map((m) => (
            <li key={`${m.kind}:${m.id}`} className={ROW}>
              <span className="min-w-0 break-words">
                {m.kind === "page" ? `"${m.name}"` : m.name}{" "}
                <span className={MUTED_SM}>
                  {m.kind === "page" ? "Page" : "Agent"}
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                aria-label={`Unmute ${m.name}`}
                onClick={() =>
                  unmute.mutate(
                    { kind: m.kind, id: m.id },
                    {
                      onError: (e) =>
                        toast({
                          title: muteErrorCopy(e, "unmute"),
                          tone: "danger",
                        }),
                    },
                  )
                }
              >
                Unmute
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Exported for tests: the level a save would send for a browser switch. */
export const interruptFor = (browserOn: boolean, current: NotificationPrefs) =>
  browserOn
    ? current.interrupt === "none"
      ? "mentions"
      : (current.interrupt ?? "mentions")
    : "none";

/** Kept for the other callers of this module (the For you nudge reads it). */
export { thisBrowser } from "../foryou/push";
