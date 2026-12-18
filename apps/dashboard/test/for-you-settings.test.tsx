// #3024 step 3: Settings › Notifications, rebuilt from the approved mock
// (https://artifacts.leourbina.com/a/xzjpm4gQSC4S8cgX). One page: this
// device's banner, what interrupts this account, every device, a pause and
// quiet hours, the lock screen, the muted list.
import { NotificationPrefsSchema, R } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { muteErrorCopy } from "../src/foryou/prefsContract";
import {
  dismissNudge,
  nudgeDismissed,
  pushSubsKey,
  SW_SCOPE,
} from "../src/foryou/push";
import { pushSwitchHandlers } from "../src/mockPushSwitches";
import {
  clock,
  pauseUntil,
  prefsToSave,
  thisBrowser,
} from "../src/settings/ForYouPrefs";
import { installClock, settle } from "./clock";
import {
  calls,
  events,
  findVisibleToast,
  installHarness,
  lastClient,
  mount,
  server,
} from "./harness";
import { FIRST_LOAD_MS } from "./timeouts";

installHarness();
installClock();

const ME_ID = fixtures.me.user.id;

/** A browser that can do web push, with our worker and its subscription faked. */
const MOCK_KEY = Uint8Array.from(
  atob(
    "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U"
      .replace(/-/g, "+")
      .replace(/_/g, "/") + "=",
  ),
  (c) => c.charCodeAt(0),
).buffer;

function fakePush(start: NotificationPermission, answer = start) {
  let sub: object | null = null;
  const subscription = {
    endpoint: "https://push.example.com/abc",
    options: { applicationServerKey: MOCK_KEY },
    toJSON: () => ({
      endpoint: "https://push.example.com/abc",
      keys: { p256dh: "BNcRdreALRFX", auth: "tBHItJI5svbpez" },
    }),
    unsubscribe: async () => {
      sub = null;
      return true;
    },
  };
  if (localStorage.getItem("oa.push.subscription.v2")) sub = subscription;
  const pushManager = {
    getSubscription: async () => sub,
    subscribe: vi.fn(async () => {
      sub = subscription;
      return subscription;
    }),
  };
  const reg = {
    scope: `${location.origin}${SW_SCOPE}`,
    active: {},
    installing: null,
    waiting: null,
    pushManager,
  };
  const register = vi.fn(async () => reg);
  const n = {
    permission: start,
    requestPermission: vi.fn(async () => {
      n.permission = answer;
      return answer;
    }),
  };
  vi.stubGlobal("Notification", n);
  vi.stubGlobal("PushManager", function PushManager() {});
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register,
      getRegistration: async (scope: string) =>
        scope === SW_SCOPE && sub ? reg : undefined,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  return { register, pushManager, n };
}
afterEach(() => {
  vi.unstubAllGlobals();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  localStorage.clear();
});

const err = (code: string, status: number) =>
  HttpResponse.json({ error: { code, message: code } }, { status });

/** The page, read by the banner (the first section it renders). */
const page = async (perm: NotificationPermission = "default") => {
  fakePush(perm);
  mount("/settings/notifications");
  return screen.findByRole(
    "region",
    { name: "Schedule" },
    { timeout: FIRST_LOAD_MS },
  );
};

const banner = async (name: RegExp | string) =>
  screen.findByRole("region", { name }, { timeout: FIRST_LOAD_MS });

const level = (name: RegExp) =>
  screen.findByRole("radio", { name }, { timeout: FIRST_LOAD_MS });

describe("Settings › Notifications (step 3)", () => {
  it("is one page: the banner, what interrupts you, devices, schedule, lock screen, muted, email", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    await page();
    await banner("Off on this computer");
    expect(await level(/^Asks and @-mentions/)).toBeChecked();
    expect(await level(/Everything for me/)).not.toBeChecked();
    expect(await level(/^Nothing/)).not.toBeChecked();
    expect(
      screen.getByRole("region", { name: "Your devices" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Schedule" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "On lock screens" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Muted" })).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Email me about comments" }),
    ).toBeInTheDocument();
    // The matrix is gone: no "In Open Artifacts" or "This browser" columns.
    expect(screen.queryByText("In Open Artifacts")).toBeNull();
    expect(screen.queryByText("This browser")).toBeNull();
    const levels = screen.getByRole("region", { name: "Notify me about" });
    expect(levels).toHaveTextContent(
      "Controls what sends push notifications. Asks show in Inbox > Needs you; @-mentions, replies, and shares show in Updates.",
    );
    for (const detail of [
      "Asks, @-mentions, replies in threads I'm part of, and shares.",
      "Asks, and when a person or agent @-mentions you. Other replies and shares stay silent in Updates.",
      "No push notifications. Asks still show in Inbox > Needs you; @-mentions, replies, and shares stay in Updates.",
    ]) {
      expect(within(levels).getByText(detail)).toBeInTheDocument();
    }
    expect(
      screen.queryByText("Everything always lands in your Inbox."),
    ).toBeNull();
  });

  it("choosing a level saves the whole prefs with the browser's zone", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    await page();
    const puts = calls("PUT");
    fireEvent.click(await level(/Everything for me/));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.path).toBe(R.meNotificationPrefs);
    expect(puts[0]?.body).toMatchObject({
      interrupt: "everything",
      needsYou: { inApp: true, browser: true },
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  it("Nothing turns the account's interruptions off, not just one device", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    await page();
    const puts = calls("PUT");
    fireEvent.click(await level(/^Nothing/));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.body).toMatchObject({
      interrupt: "none",
      needsYou: { inApp: true, browser: false },
    });
  });

  it("a failed save puts the choice back and says so", async () => {
    server.use(
      http.put(`*${R.meNotificationPrefs}`, () => err("boom", 500)),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    await page();
    fireEvent.click(await level(/Everything for me/));
    await findVisibleToast("Couldn't save. Try again.");
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: /^Asks and @-mentions/ }),
      ).toBeChecked(),
    );
  });

  it("Pause sets a time, says when it ends, and Resume clears it", async () => {
    // Pin to a fixed time so the formatted "Paused until HH:MM" is deterministic
    // and never flakes across a minute boundary (#4476).
    vi.setSystemTime(new Date(2026, 5, 15, 14, 0, 0, 0));
    server.use(...createHandlers({ events, forYou: "mixed" }));
    await page();
    const puts = calls("PUT");
    const schedule = screen.getByRole("region", { name: "Schedule" });
    fireEvent.click(within(schedule).getByRole("button", { name: "30 min" }));
    await waitFor(() => expect(puts).toHaveLength(1));
    const until = pauseUntil("30m");
    const sent = puts[0]?.body as { pausedUntil?: string };
    expect(Date.parse(sent.pausedUntil ?? "")).toBeGreaterThanOrEqual(
      until - 1000,
    );
    expect(
      await within(schedule).findByText(
        new RegExp(`Paused until ${clock(until)}`),
      ),
    ).toBeInTheDocument();
    fireEvent.click(within(schedule).getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(puts).toHaveLength(2));
    const resumed = puts[1]?.body as { pausedUntil?: string } | undefined;
    expect(resumed?.pausedUntil ?? null).toBeNull();
  });

  it("quiet hours and the lock screen switch save, with the zone", async () => {
    server.use(...createHandlers({ events, forYou: "mixed" }));
    await page();
    const puts = calls("PUT");
    const schedule = screen.getByRole("region", { name: "Schedule" });
    // The mock starts with quiet hours on (22:00 to 07:30): the switch ends them.
    fireEvent.click(
      within(schedule).getByRole("switch", { name: "Quiet hours" }),
    );
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.body).toMatchObject({
      quietHours: null,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    fireEvent.click(
      within(schedule).getByRole("switch", { name: "Quiet hours" }),
    );
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]?.body).toMatchObject({
      quietHours: { start: "22:00", end: "08:00" },
    });
    const lock = screen.getByRole("region", { name: "On lock screens" });
    fireEvent.click(
      within(lock).getByRole("switch", {
        name: "Show the text of the ask or comment",
      }),
    );
    await waitFor(() => expect(puts).toHaveLength(2));
    // The mock starts with lock screen details on: the switch turns them off.
    expect(puts[1]?.body).toMatchObject({ lockScreenDetail: false });
    expect(
      within(screen.getByRole("region", { name: "On lock screens" })).getByRole(
        "switch",
        { name: "Show the text of the ask or comment" },
      ),
    ).toHaveAttribute("aria-checked", "false");
  });

  it("unmutes, and an unmute of something already gone says so", async () => {
    server.use(
      http.delete("*/api/v1/me/inbox/mutes/:kind/:id", () =>
        err("not_found", 404),
      ),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    await page();
    const muted = screen.getByRole("region", { name: "Muted" });
    fireEvent.click(
      within(muted).getByRole("button", { name: "Unmute OA Polish" }),
    );
    await findVisibleToast("That's already unmuted.");
    await waitFor(() =>
      expect(within(muted).getAllByRole("listitem")).toHaveLength(2),
    );
  });

  it("an end time that isn't HH:MM (an ISO string) never parses", () => {
    expect(
      NotificationPrefsSchema.shape.quietHours.safeParse({
        start: "22:00",
        end: "2026-11-17T07:30:00.000Z",
      }).success,
    ).toBe(false);
  });
});

/** This browser's subscription on the server, with its switches. */
function subscribed(over: Record<string, unknown> = {}, patchStatus = 200) {
  localStorage.setItem(
    "oa.push.subscription.v2",
    JSON.stringify({ userId: ME_ID, id: "sub_9" }),
  );
  let item = {
    id: "sub_9",
    label: "Chrome on this Mac",
    createdAt: "2026-11-17T10:00:00.000Z",
    lastSentAt: null,
    lastProviderStatus: null,
    lastProviderReason: null,
    needsYou: true,
    updates: false,
    ...over,
  };
  const patches: unknown[] = [];
  const handlers = [
    http.get(`*${R.mePushSubscriptions}`, () =>
      HttpResponse.json({ items: [item] }),
    ),
    http.patch("*/api/v1/me/push/subscriptions/:id", async ({ request }) => {
      const body = await request.json();
      patches.push(body);
      if (patchStatus !== 200) return err("internal", patchStatus);
      item = { ...item, ...(body as object) };
      return HttpResponse.json({
        needsYou: item.needsYou,
        updates: item.updates,
      });
    }),
  ];
  return { patches, handlers, item: () => item };
}

describe("this browser (step 3)", () => {
  it("with a listed subscription: the banner is On for this computer", async () => {
    const sub = subscribed();
    server.use(...sub.handlers, ...createHandlers({ events, forYou: "mixed" }));
    await page("granted");
    await banner("On for this computer");
    const devices = screen.getByRole("region", { name: "Your devices" });
    expect(within(devices).getByText("Chrome on this Mac")).toBeInTheDocument();
    expect(within(devices).getByText("this computer")).toBeInTheDocument();
  });

  it("Remove deletes the device (needsYou false) and the row goes", async () => {
    const sub = subscribed();
    server.use(...sub.handlers, ...createHandlers({ events, forYou: "mixed" }));
    await page("granted");
    const devices = screen.getByRole("region", { name: "Your devices" });
    await within(devices).findByText("Chrome on this Mac");
    fireEvent.click(
      within(devices).getByRole("button", {
        name: "Remove Chrome on this Mac",
      }),
    );
    await waitFor(() => expect(sub.patches).toEqual([{ needsYou: false }]));
    await waitFor(() =>
      expect(within(devices).queryByText("Chrome on this Mac")).toBeNull(),
    );
  });

  it("a failed removal says so", async () => {
    const sub = subscribed({}, 500);
    server.use(...sub.handlers, ...createHandlers({ events, forYou: "mixed" }));
    await page("granted");
    const devices = screen.getByRole("region", { name: "Your devices" });
    await within(devices).findByText("Chrome on this Mac");
    fireEvent.click(
      within(devices).getByRole("button", {
        name: "Remove Chrome on this Mac",
      }),
    );
    await findVisibleToast("Couldn't remove that device.");
  });

  it("off: Turn on subscribes on the click only", async () => {
    const f = fakePush("default", "granted");
    server.use(
      http.get(`*${R.mePushSubscriptions}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      http.post(`*${R.mePushSubscriptions}`, () =>
        HttpResponse.json({ id: "sub_new" }, { status: 201 }),
      ),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    mount("/settings/notifications");
    const b = await banner("Off on this computer");
    expect(f.n.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(within(b).getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(f.n.requestPermission).toHaveBeenCalled());
  });

  it("a refused browser: the banner says how to unblock, and how to check again", async () => {
    fakePush("denied");
    server.use(...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    const b = await banner("Your browser blocks notifications");
    expect(
      within(b).getByText("Click the lock icon in the address bar."),
    ).toBeInTheDocument();
    expect(
      within(b).getByRole("button", { name: "Check again" }),
    ).toBeInTheDocument();
  });

  it("the server has no push key: the page still works, in plain words", async () => {
    server.use(
      http.get(`*${R.mePushKey}`, () => err("push_unavailable", 404)),
      http.get(`*${R.mePushSubscriptions}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    fakePush("default");
    mount("/settings/notifications");
    const devices = await screen.findByRole(
      "region",
      { name: "Your devices" },
      { timeout: FIRST_LOAD_MS },
    );
    expect(
      within(devices).getByText(/can't send notifications yet/),
    ).toBeInTheDocument();
    fireEvent.click(await level(/^Nothing/));
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /^Nothing/ })).toBeChecked(),
    );
  });

  it("a browser that can't: the banner says so, the account controls stay on", async () => {
    vi.stubGlobal("Notification", undefined);
    server.use(...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    await banner("This browser can't show notifications");
    fireEvent.click(await level(/Everything for me/));
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: /Everything for me/ }),
      ).toBeChecked(),
    );
  });
});

describe("Send a test (step 3)", () => {
  const testHandler = (body: { sent: number; devices: number }) =>
    http.post(`*${R.mePushTest}`, () => HttpResponse.json(body));

  it("says Sent, and offers the checklist", async () => {
    const sub = subscribed();
    server.use(
      ...sub.handlers,
      testHandler({ sent: 1, devices: 1 }),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    await page("granted");
    await banner("On for this computer");
    fireEvent.click(screen.getByRole("button", { name: "Send a test" }));
    expect(
      await screen.findByText(/Sent\. It should show in a few seconds\./),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Didn't see it\?/ }));
    expect(
      screen.getByText(
        "Is Focus or Do Not Disturb on? Turn it off and send again.",
      ),
    ).toBeInTheDocument();
  });

  it("no device: says nothing was sent", async () => {
    const sub = subscribed();
    server.use(
      ...sub.handlers,
      testHandler({ sent: 0, devices: 0 }),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    await page("granted");
    await banner("On for this computer");
    fireEvent.click(screen.getByRole("button", { name: "Send a test" }));
    expect(
      await screen.findByText(/Nothing was sent: no device is on/),
    ).toBeInTheDocument();
  });
});

describe("iPhone and iPad (#2943)", () => {
  const ios = () => {
    vi.stubGlobal("PushManager", undefined);
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari",
    });
  };
  afterEach(() => {
    Reflect.deleteProperty(navigator, "userAgent");
  });

  it("in a Safari tab: says to add it to the Home Screen", async () => {
    ios();
    server.use(...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    const b = await banner("This browser can't show notifications");
    expect(
      within(b).getByText("Tap Add to Home Screen, then Add."),
    ).toBeInTheDocument();
  });

  it("For you says it instead of hiding the ask silently", async () => {
    ios();
    server.use(...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    expect(
      await screen.findByText(/Add your iPhone: open this site in Safari/),
    ).toBeInTheDocument();
  });
});

describe("the nudge's Not now (Design)", () => {
  it("keeps it away on this browser for at least 30 days", () => {
    expect(nudgeDismissed()).toBe(false);
    dismissNudge();
    expect(nudgeDismissed()).toBe(true);
    expect(nudgeDismissed(Date.now() + 31 * 86_400_000)).toBe(false);
  });
});

describe("mute errors in plain words (#2769)", () => {
  it("mutes_full, not found, and the rest", () => {
    expect(muteErrorCopy({ code: "mutes_full" }, "mute")).toMatch(
      /as many as we allow/,
    );
    expect(muteErrorCopy({ status: 404 }, "mute")).toMatch(/gone/);
    expect(muteErrorCopy({ status: 404 }, "unmute")).toBe(
      "That's already unmuted.",
    );
    expect(muteErrorCopy({}, "mute")).toBe("Couldn't mute that.");
    expect(muteErrorCopy({}, "unmute")).toBe("Couldn't unmute that.");
  });
});

describe("prefsToSave", () => {
  it("sends quiet hours as set, with the browser's zone", () => {
    expect(
      prefsToSave({
        interrupt: "everything",
        pausedUntil: null,
        needsYou: { inApp: true, browser: true },
        updates: { inApp: true, browser: false },
        browserAllAsks: true,
        quietHours: { start: "22:00", end: "07:30" },
        timeZone: "UTC",
        lockScreenDetail: true,
      }),
    ).toEqual({
      interrupt: "everything",
      pausedUntil: null,
      needsYou: { inApp: true, browser: true },
      updates: { inApp: true, browser: false },
      browserAllAsks: true,
      quietHours: { start: "22:00", end: "07:30" },
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      lockScreenDetail: true,
    });
  });
});

describe("pauseUntil", () => {
  it("30 minutes, an hour, and 08:00 tomorrow", () => {
    const now = new Date(2026, 10, 26, 20, 0).getTime();
    expect(pauseUntil("30m", now)).toBe(now + 30 * 60_000);
    expect(pauseUntil("1h", now)).toBe(now + 60 * 60_000);
    const tomorrow = new Date(pauseUntil("tomorrow", now));
    expect(tomorrow.getHours()).toBe(8);
    expect(tomorrow.getDate()).toBe(27);
  });
});

describe("thisBrowser", () => {
  it("names the browser and the device", () => {
    expect(
      thisBrowser(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0 Safari/537.36",
      ),
    ).toBe("Chrome on this Mac");
    expect(
      thisBrowser(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Version/17.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on this iPhone");
  });
});

describe("the mock's per-browser switches", () => {
  it("lists them, PATCH changes them, an unknown id is 404", async () => {
    const base = createHandlers({ events, forYou: "mixed" });
    server.use(...pushSwitchHandlers(() => base), ...base);
    const origin = location.origin;
    const json = { "Content-Type": "application/json", "X-OA-Request": "1" };
    await fetch(`${origin}${R.mePushSubscriptions}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        endpoint: "https://push.example.com/x",
        keys: { p256dh: "BNcRdreALRFX", auth: "tBHItJI5svbpez" },
      }),
    });
    const get = async () =>
      (
        (await (await fetch(`${origin}${R.mePushSubscriptions}`)).json()) as {
          items: { id: string; needsYou: boolean; updates: boolean }[];
        }
      ).items;
    expect((await get())[0]).toMatchObject({ needsYou: true, updates: false });
    const id = (await get())[0]?.id ?? "";
    const ok = await fetch(`${origin}${R.mePushSubscription(id)}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ updates: true }),
    });
    expect(await ok.json()).toEqual({ needsYou: true, updates: true });
    expect((await get())[0]).toMatchObject({ updates: true });
    const gone = await fetch(`${origin}${R.mePushSubscription("nope")}`, {
      method: "PATCH",
      headers: json,
      body: JSON.stringify({ updates: true }),
    });
    expect(gone.status).toBe(404);
  });
});

describe("a subscription left by someone else (Axe)", () => {
  const KEY = "oa.push.subscription.v2";
  const keep = (userId: string) =>
    localStorage.setItem(KEY, JSON.stringify({ userId, id: "sub_9" }));
  const live = async () => {
    const f = fakePush("granted");
    await f.pushManager.subscribe();
    return f;
  };

  it("another member signs in: the browser's subscription goes, and the banner shows off", async () => {
    keep("someone-else");
    const f = await live();
    server.use(
      http.get(`*${R.mePushSubscriptions}`, () =>
        HttpResponse.json({ items: [] }),
      ),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    mount("/settings/notifications");
    await banner(/on this computer/);
    await waitFor(async () =>
      expect(await f.pushManager.getSubscription()).toBeNull(),
    );
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(await banner("Off on this computer")).toBeInTheDocument();
    expect(localStorage.getItem("oa.push.subscription")).toBeNull();
  });

  it("the same member reloading keeps it", async () => {
    keep(ME_ID);
    const f = await live();
    const sub = subscribed();
    keep(ME_ID);
    server.use(...sub.handlers, ...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    await banner("On for this computer");
    expect(await f.pushManager.getSubscription()).not.toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it("#4378: DeviceBanner shows Turn off button when on and reflects interrupt subtitle", async () => {
    keep(ME_ID);
    const f = await live();
    const sub = subscribed();
    keep(ME_ID);
    server.use(...sub.handlers, ...createHandlers({ events, forYou: "mixed" }));
    mount("/settings/notifications");
    const b = await banner("On for this computer");
    expect(
      within(b).getByText(/Asks and @-mentions pop up here\./),
    ).toBeInTheDocument();
    expect(
      within(b).getByRole("button", { name: "Send a test" }),
    ).toBeInTheDocument();
    const turnOffBtn = within(b).getByRole("button", { name: "Turn off" });
    expect(turnOffBtn).toBeInTheDocument();
    fireEvent.click(turnOffBtn);
    await findVisibleToast("Notifications turned off for this computer.");
    await waitFor(async () =>
      expect(await f.pushManager.getSubscription()).toBeNull(),
    );
  });

  it("a list that fails to load removes nothing", async () => {
    keep("someone-else");
    const f = await live();
    server.use(
      http.get(`*${R.mePushSubscriptions}`, () => err("internal", 500)),
      ...createHandlers({ events, forYou: "mixed" }),
    );
    await page();
    await waitFor(() =>
      expect(lastClient.getQueryState(pushSubsKey)?.status).toBe("error"),
    );
    await settle(300);
    expect(await f.pushManager.getSubscription()).not.toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });
});
