// #2520: Settings > Login per state, the domain dialogs, the fresh login and
// apply_pending, the invite dialog's rows per reach, and the first-invite
// step, on the PROVISIONAL contract (OA Backend's draft:
// src/api/loginSettings.ts; mocks in src/mockLogin.ts).
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { LOGIN_SETTINGS, MEMBERS_REACH } from "../src/api/loginSettings";
import {
  type LoginScenario,
  loginHandlers,
  mockReach,
  scenarioMethods,
  scenarioSettings,
} from "../src/mockLogin";
import { DOMAIN_AFTER_REAUTH_KEY, joinBody } from "../src/settings/domainJoin";
import {
  ACCESS_LINE,
  CANT_LINE,
  DOMAIN_OFF,
  domainList,
  EMAIL_CODE_LINE,
  LOGIN,
  reachLine,
  SAVE,
  saveLine,
  seatPrice,
  WORKSPACE_ONLY_LINE,
} from "../src/settings/loginCopy";
import { calls, installHarness, lastRedirect, mountHosted } from "./harness";

installHarness();

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

beforeEach(() => sessionStorage.clear());

const mountLogin = (path: string, scenario: LoginScenario, reauthed = false) =>
  mountHosted(
    path,
    true,
    undefined,
    loginHandlers(scenario, createHandlers({ hosted: true }), () => reauthed),
  );

const SWITCH = { name: "Anyone at your domain" };

describe("Settings > Login, per state", () => {
  it("owner, join off: the methods, invites always on, the switch off, the boxes", async () => {
    mountLogin("/settings/login", "owner-off");
    expect(
      await screen.findByRole("heading", { name: "How people log in" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Everyone who can get in may use either. These were set when Acme Artifacts was created.",
      ),
    ).toBeVisible();
    expect(
      screen.getByText(
        '"Continue with Google", with a work or personal Google account.',
      ),
    ).toBeVisible();
    expect(screen.getByText("always on")).toBeVisible();
    expect(await screen.findByRole("switch", SWITCH)).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(
      screen.getByText("Off. Only people you invite can get in."),
    ).toBeVisible();
    expect(screen.getByText("acme.com")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Members and guests" }),
    ).toBeVisible();
  });

  it("owner, join on: switch on, the domain line", async () => {
    mountLogin("/settings/login", "owner-on");
    expect(await screen.findByRole("switch", SWITCH)).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.getByText(
        "Your own Google Workspace domain, taken from your login.",
      ),
    ).toBeVisible();
  });

  it("admin: read-only, no switch", async () => {
    mountLogin("/settings/login", "admin");
    await screen.findByRole("heading", { name: "Who can get in" });
    expect(screen.queryByRole("switch", SWITCH)).toBeNull();
    expect(screen.getByText("acme.com")).toBeVisible();
  });

  it("Gmail owner (provable null): not available, a locked switch", async () => {
    mountLogin("/settings/login", "gmail");
    expect(
      await screen.findByText(
        "Not available: you log in with a Gmail address, so there is no company domain. Invite people by address instead.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("switch", SWITCH)).toBeDisabled();
  });

  it("Solo (the plan's tier): only How people log in", async () => {
    mountLogin("/settings/login", "solo");
    await screen.findByRole("heading", { name: "How people log in" });
    expect(
      screen.queryByRole("heading", { name: "Who can get in" }),
    ).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Members and guests" }),
    ).toBeNull();
  });

  it("self-hosted (editable false): set at setup, every domain, the docs link", async () => {
    mountLogin("/settings/login", "selfhost");
    expect(
      await screen.findByText("Set by whoever runs this server."),
    ).toBeVisible();
    expect(screen.getByText("set at setup")).toBeVisible();
    expect(screen.getByText("acme.com")).toBeVisible();
    expect(screen.getByText("acme.org")).toBeVisible();
    expect(screen.getByText("--auth-domains")).toBeVisible();
    expect(screen.getByRole("link", { name: "How" })).toHaveAttribute(
      "href",
      "https://open-artifacts.com/docs/setup/#setup-flags",
    );
    expect(screen.queryByRole("switch", SWITCH)).toBeNull();
  });

  it("codes off: names only Google (email row off, the lines say Google)", async () => {
    mountLogin("/settings/login", "codes-off");
    expect(
      await screen.findByText(
        "Everyone who can get in uses Google. These were set when Acme Artifacts was created.",
      ),
    ).toBeVisible();
    const row = document.querySelector("[data-row=email]") as HTMLElement;
    expect(within(row).getByText("off")).toBeVisible();
    expect(
      screen.getByText(
        "Any address, at any company. Only that exact address gets in, with its own Google account. Remove them in Members and it stops working.",
      ),
    ).toBeVisible();
    expect(document.body).not.toHaveTextContent("may use either");
  });

  it("Google off: names only the email code", async () => {
    mountLogin("/settings/login", "no-google");
    expect(
      await screen.findByText(
        "Everyone who can get in uses an email code. These were set when Acme Artifacts was created.",
      ),
    ).toBeVisible();
    const row = document.querySelector("[data-row=google]") as HTMLElement;
    expect(within(row).getByText("off")).toBeVisible();
    expect(
      screen.getByText(
        "Any address, at any company. Only that exact address gets in, with an email code sent to it. Remove them in Members and it stops working.",
      ),
    ).toBeVisible();
  });

  it("Google and email both off: does not claim everyone uses an email code", () => {
    expect(
      LOGIN.methodsSub("Acme Artifacts", { google: false, email: false }),
    ).toBe(
      "Everyone who can get in uses the enabled sign-in methods for Acme Artifacts.",
    );
  });
});

describe("Settings tabs", () => {
  it("Login sits right after Members for an owner", async () => {
    mountLogin("/settings/profile", "owner-on");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    await within(nav).findByRole("link", { name: "Login" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((a) => a.textContent);
    expect(labels.indexOf("Login")).toBe(
      labels.findIndex((l) => l?.startsWith("Members")) + 1,
    );
  });

  it("a member sees no Login tab, even where the server has the route", async () => {
    mountHosted(
      "/settings/profile",
      true,
      (m) => ({ ...m, user: { ...m.user, role: "member" } }),
      loginHandlers("owner-on", createHandlers({ hosted: true }), () => false),
    );
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    await within(nav).findByRole("link", { name: "Profile" });
    expect(within(nav).queryByRole("link", { name: "Login" })).toBeNull();
  });

  it("a server without the route (404): no Login tab", async () => {
    mountHosted("/settings/profile");
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    await within(nav).findByRole("link", { name: /Members/ });
    expect(within(nav).queryByRole("link", { name: "Login" })).toBeNull();
  });
});

describe("the domain join", () => {
  it("turning on: the dialog, then a fresh login with the PUT kept", async () => {
    mountLogin("/settings/login", "owner-off");
    fireEvent.click(await screen.findByRole("switch", SWITCH));
    const d = await screen.findByRole("alertdialog", {
      name: "Let anyone at acme.com join?",
    });
    expect(d).toHaveTextContent(
      "Anyone with an acme.com Google account can log in and becomes a member, without an invite. You are told each time someone joins. You can turn this off at any time.",
    );
    expect(d).toHaveTextContent(
      "Anyone in this Google Workspace can join. At a university or a shared mail provider, that can be many people.",
    );
    expect(d).toHaveTextContent("You will log in again to confirm it is you.");
    // #2580: it asks for the seat limit, members (5) + 10 by default. The
    // mock instance is on Business: a member adds $25.
    const limit = within(d).getByLabelText(
      "Seat limit for people who join by themselves",
    );
    expect(limit).toHaveValue(15);
    expect(d).toHaveTextContent(
      "When this many members is reached, new people from your domains have to be invited. Each member adds $25 a month. 5 members now.",
    );
    fireEvent.change(limit, { target: { value: "0" } });
    expect(
      within(d).getByRole("button", { name: "Log in again and turn on" }),
    ).toBeDisabled();
    fireEvent.change(limit, { target: { value: "20" } });
    fireEvent.click(
      within(d).getByRole("button", { name: "Log in again and turn on" }),
    );
    await waitFor(() => expect(lastRedirect).toHaveBeenCalled());
    expect(lastRedirect.mock.calls[0]?.[0]).toMatch(/reauthed=1/);
    expect(
      JSON.parse(sessionStorage.getItem(DOMAIN_AFTER_REAUTH_KEY) ?? "{}").body,
    ).toEqual({ autoJoin: true, domains: ["acme.com"], seatLimit: 20 });
  });

  it("back from the login (L1): asks again, sends nothing until confirmed", async () => {
    sessionStorage.setItem(
      DOMAIN_AFTER_REAUTH_KEY,
      JSON.stringify({
        at: Date.now(),
        body: { autoJoin: true, domains: ["acme.com"] },
      }),
    );
    const puts = calls("PUT");
    mountLogin("/settings/login", "owner-off", true);
    const d = await screen.findByRole("alertdialog", {
      name: "Let anyone at acme.com join?",
    });
    expect(sessionStorage.getItem(DOMAIN_AFTER_REAUTH_KEY)).toBeNull();
    expect(puts.filter((c) => c.path === LOGIN_SETTINGS)).toHaveLength(0);
    fireEvent.click(
      within(d).getByRole("button", { name: "Log in again and turn on" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", SWITCH)).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
    expect(puts.filter((c) => c.path === LOGIN_SETTINGS)).toHaveLength(1);
  });

  it("back from the login, then Cancel: nothing is sent", async () => {
    sessionStorage.setItem(
      DOMAIN_AFTER_REAUTH_KEY,
      JSON.stringify({
        at: Date.now(),
        body: { autoJoin: true, domains: ["acme.com"] },
      }),
    );
    const puts = calls("PUT");
    mountLogin("/settings/login", "owner-off", true);
    const d = await screen.findByRole("alertdialog", {
      name: "Let anyone at acme.com join?",
    });
    fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(puts).toHaveLength(0);
    expect(screen.getByRole("switch", SWITCH)).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("a stale mark (over 10 minutes) asks nothing", async () => {
    sessionStorage.setItem(
      DOMAIN_AFTER_REAUTH_KEY,
      JSON.stringify({
        at: Date.now() - 11 * 60 * 1000,
        body: { autoJoin: true, domains: ["acme.com"] },
      }),
    );
    mountLogin("/settings/login", "owner-off", true);
    await screen.findByRole("switch", SWITCH);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(sessionStorage.getItem(DOMAIN_AFTER_REAUTH_KEY)).toBeNull();
  });

  it("accepted and applying: Saving, then Saved once it's done", async () => {
    const { http } = await import("msw");
    let putSeen = false;
    let releaseApply!: () => void;
    const applied = new Promise<void>((resolve) => {
      releaseApply = resolve;
    });
    mountHosted("/settings/login", true, undefined, [
      http.put(`*${LOGIN_SETTINGS}`, () => {
        putSeen = true;
        return undefined;
      }),
      http.get(`*${LOGIN_SETTINGS}`, async () => {
        if (putSeen) await applied;
        return undefined;
      }),
      ...loginHandlers("pending", createHandlers({ hosted: true }), () => true),
    ]);
    try {
      fireEvent.click(await screen.findByRole("switch", SWITCH));
      fireEvent.click(
        await screen.findByRole("button", { name: "Log in again and turn on" }),
      );
      expect(
        await screen.findByText("Saving. This takes about a minute."),
      ).toBeVisible();
    } finally {
      releaseApply();
    }
    expect(await screen.findByText("Saved.")).toBeVisible();
    expect(screen.getByRole("switch", SWITCH)).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("409 apply_pending is a refusal: the change isn't taken", async () => {
    mountLogin("/settings/login", "busy", true);
    fireEvent.click(await screen.findByRole("switch", SWITCH));
    fireEvent.click(
      await screen.findByRole("button", { name: "Log in again and turn on" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(SAVE.busy);
    expect(screen.getByRole("switch", SWITCH)).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(screen.queryByText("Saved.")).toBeNull();
  });

  it("turning off: the dialog, then off", async () => {
    mountLogin("/settings/login", "owner-on");
    fireEvent.click(await screen.findByRole("switch", SWITCH));
    const d = await screen.findByRole("alertdialog", {
      name: "Stop letting acme.com join by itself?",
    });
    expect(d).toHaveTextContent(
      "New people at acme.com will need an invite. The 14 people at acme.com keep their access. Remove anyone in Members.",
    );
    fireEvent.click(within(d).getByRole("button", { name: "Turn off" }));
    expect(
      await screen.findByText("Off. Only people you invite can get in."),
    ).toBeVisible();
  });

  it("domain_unproven (L2): Product's line, and nothing resends it", async () => {
    mountLogin("/settings/login", "unproven", true);
    const puts = calls("PUT");
    fireEvent.click(await screen.findByRole("switch", SWITCH));
    fireEvent.click(
      await screen.findByRole("button", { name: "Log in again and turn on" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We couldn't confirm that acme.com is your Google Workspace domain. Log in with your acme.com work account and try again.",
    );
    expect(screen.getByRole("switch", SWITCH)).toBeDisabled();
    expect(puts.map((c) => c.body)).toEqual([
      { autoJoin: true, domains: ["acme.com"], seatLimit: 15 },
    ]);
  });

  it("#2580: with the join on, the owner changes the seat limit", async () => {
    mountLogin("/settings/login", "owner-on");
    const puts = calls("PUT");
    const box = await screen.findByLabelText(
      "Seat limit for people who join by themselves",
    );
    expect(box).toHaveValue(25);
    expect(
      screen.getByText(/Each member adds \$25 a month\. 18 members now\./),
    ).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save limit" });
    expect(save).toBeDisabled();
    fireEvent.change(box, { target: { value: "40" } });
    fireEvent.click(save);
    expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
    expect(
      puts
        .filter((c) => c.path.endsWith("/settings/login/seat-limit"))
        .map((c) => c.body),
    ).toEqual([{ seatLimit: 40 }]);
  });

  it("#2580: an install that joined before the limit shows none set; the owner can save the suggested number", async () => {
    mountLogin("/settings/login", "legacy-on");
    const puts = calls("PUT");
    expect(
      await screen.findByText(
        "No seat limit is set, so anyone at these domains can join. Save a limit to cap it.",
      ),
    ).toBeInTheDocument();
    const box = screen.getByLabelText(
      "Seat limit for people who join by themselves",
    );
    // A suggestion (members 18 + 10), not a saved limit: saving it is allowed.
    expect(box).toHaveValue(28);
    const save = screen.getByRole("button", { name: "Save limit" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await screen.findByRole("status")).toHaveTextContent("Saved.");
    expect(
      puts
        .filter((c) => c.path.endsWith("/settings/login/seat-limit"))
        .map((c) => c.body),
    ).toEqual([{ seatLimit: 28 }]);
    // Saved now: the unset line goes and the same number can't be resent.
    await waitFor(() =>
      expect(
        screen.queryByText(
          "No seat limit is set, so anyone at these domains can join. Save a limit to cap it.",
        ),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Save limit" })).toBeDisabled();
  });

  it("#2580: an admin on an install with no saved limit is told none is set", async () => {
    mountLogin("/settings/login", "admin-legacy");
    expect(
      await screen.findByText(
        "No seat limit is set, so anyone at these domains can join. 18 members now. Only the owner can change it.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/: 28\./)).not.toBeInTheDocument();
  });

  it("#2580: a member adds $10 on Team, $25 on Business", () => {
    expect(seatPrice("team")).toBe("$10");
    expect(seatPrice("trial")).toBe("$10");
    expect(seatPrice("business")).toBe("$25");
  });

  it("#2580: an admin sees the seat limit and can't change it", async () => {
    mountLogin("/settings/login", "admin");
    expect(
      await screen.findByText(
        "Seat limit for people who join by themselves: 25. 18 members now. Only the owner can change it.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Save limit" }),
    ).not.toBeInTheDocument();
  });

  it("domain_unproven for a personal account (provable null)", () => {
    expect(saveLine("unproven", "acme.com", null)?.text).toBe(
      "This works with a Google Workspace account. You can still invite people one by one.",
    );
    expect(saveLine("unproven", null, "acme.com")?.text).toBe(
      SAVE.unproven("acme.com"),
    );
  });

  it("the turn-off count: 0 drops it, 1 is singular, N plural, at every domain", () => {
    expect(DOMAIN_OFF.body("acme.com", 0)).toBe(
      "New people at acme.com will need an invite. Remove anyone in Members.",
    );
    expect(DOMAIN_OFF.body("acme.com", 14)).toBe(
      "New people at acme.com will need an invite. The 14 people at acme.com keep their access. Remove anyone in Members.",
    );
    expect(DOMAIN_OFF.body("acme.com", 1)).toContain(
      "The 1 person at acme.com keeps their access.",
    );
    expect(
      DOMAIN_OFF.body("acme.com", 3, domainList(["acme.com", "acme.io"])),
    ).toContain("The 3 people at acme.com and acme.io keep their access.");
  });

  it("turning on (L2) sends only the provable domain, never the list", () => {
    const s = {
      ...scenarioSettings("owner-off"),
      domains: ["old.example", "acme.com"],
    };
    expect(joinBody(s, true)).toEqual({
      autoJoin: true,
      domains: ["acme.com"],
    });
    expect(joinBody(s, false)).toEqual({
      autoJoin: false,
      domains: ["old.example", "acme.com"],
    });
  });
});

describe("invite rows, per reach (OA Backend's mapping)", () => {
  const on = scenarioSettings("owner-on");
  const both = scenarioMethods("owner-on");
  const noCodes = scenarioMethods("codes-off");
  const noGoogle = scenarioMethods("no-google");
  it.each([
    [
      "pat@acme.com",
      both,
      "At your domain. Logs in with Google or an email code.",
    ],
    ["pat@acme.com", noCodes, "At your domain. Logs in with Google."],
    ["lee@gmail.com", both, "Logs in with Google."],
    [
      "sam@globex.io",
      both,
      "Outside your domain. Logs in with their own Google account or an email code.",
    ],
    ["sam@globex.io", noCodes, WORKSPACE_ONLY_LINE],
    ["sam@globex.io", noGoogle, CANT_LINE],
  ])("%s", (email, methods, line) => {
    expect(reachLine(email, mockReach(on, methods, email).ways)).toBe(line);
  });
  it("gmail with codes: Google or an email code", () => {
    expect(reachLine("lee@gmail.com", ["google", "email_code"])).toBe(
      "Logs in with Google or an email code.",
    );
  });
  // Every list OA Backend can return, for a domain address and an outside one.
  it.each([
    [[], "pat@acme.com", CANT_LINE],
    [["google"], "pat@acme.com", "At your domain. Logs in with Google."],
    [
      ["google", "email_code"],
      "pat@acme.com",
      "At your domain. Logs in with Google or an email code.",
    ],
    [["email_code"], "sam@globex.io", EMAIL_CODE_LINE],
    [["google_workspace"], "sam@globex.io", WORKSPACE_ONLY_LINE],
    [
      ["google_workspace", "google_after_code"],
      "sam@globex.io",
      "Outside your domain. Logs in with their own Google account or an email code.",
    ],
    [
      ["google_workspace", "google_after_code", "email_code"],
      "sam@globex.io",
      "Outside your domain. Logs in with their own Google account or an email code.",
    ],
    // #4256: an Access-only install admits them through Cloudflare Access.
    [["access"], "sam@globex.io", ACCESS_LINE],
    [["access"], "pat@acme.com", ACCESS_LINE],
    // Access next to Google or codes keeps the Google and code lines.
    [
      ["google", "access"],
      "pat@acme.com",
      "At your domain. Logs in with Google.",
    ],
    [["google_workspace", "access"], "sam@globex.io", WORKSPACE_ONLY_LINE],
    [["email_code", "access"], "sam@globex.io", EMAIL_CODE_LINE],
  ] as const)("ways %j", (ways, email, line) => {
    expect(reachLine(email, ways)).toBe(line);
  });
  it("an Access install says Cloudflare Access, never Google (#4256)", () => {
    expect(ACCESS_LINE).toBe("Logs in through Cloudflare Access.");
    expect(reachLine("sam@globex.io", ["access"])).not.toContain("Google");
  });
  it("a codes-only instance says how they log in (a period, like the others)", () => {
    expect(EMAIL_CODE_LINE).toBe("Logs in with an email code.");
    expect(reachLine("sam@globex.io", ["email_code"])).not.toBeNull();
  });
});

const openInvite = async (name = "Invite people") => {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog");
};
const list = (dialog: HTMLElement, value: string) =>
  fireEvent.change(within(dialog).getByRole("textbox", { name: "Email" }), {
    target: { value },
  });

describe("the invite dialog", () => {
  it("Invite people: each address with its line and pill; the header and Join as", async () => {
    mountLogin("/settings/members", "owner-on");
    const d = await openInvite();
    expect(
      within(d).getByRole("heading", { name: "Invite people" }),
    ).toBeVisible();
    expect(d).toHaveTextContent(
      "They get an email with a link. Only the addresses you list can use it. An invite lasts 30 days.",
    );
    list(d, "pat@acme.com, sam@globex.io ");
    expect(
      await within(d).findByText(
        "At your domain. Logs in with Google or an email code.",
      ),
    ).toBeVisible();
    expect(
      await within(d).findByText(
        "Outside your domain. Logs in with their own Google account or an email code.",
      ),
    ).toBeVisible();
    expect(within(d).getAllByText("member")).toHaveLength(2);
    expect(within(d).getByText("Join as")).toBeVisible();
    expect(
      within(d).getByText(
        "Members see team pages and can publish. Choose Guest to share single pages only.",
      ),
    ).toBeVisible();
    expect(
      within(d).getByText("You can make a member an admin after they join."),
    ).toBeVisible();
    expect(
      within(d).getByRole("button", { name: "Send 2 invites" }),
    ).toBeEnabled();
    expect(d).not.toHaveTextContent("may not be able to log in");
  });

  it("Join as offers Member and Guest only", async () => {
    mountLogin("/settings/members", "owner-on");
    const d = await openInvite();
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    const opts = (await screen.findAllByRole("option")).map(
      (o) => o.textContent,
    );
    expect(opts).toEqual(["Member", "Guest"]);
  });

  it("no Google route: that row can't log in and is held; the rest send", async () => {
    mountLogin("/settings/members", "no-google");
    const posts = calls("POST");
    const d = await openInvite();
    list(d, "sam@globex.io ");
    expect(await within(d).findByText(CANT_LINE)).toBeVisible();
    expect(within(d).getByText("can't log in")).toBeVisible();
    expect(
      within(d).getByRole("button", { name: "Send 0 invites" }),
    ).toBeDisabled();
    expect(posts.filter((c) => c.path === R.members)).toHaveLength(0);
  });

  // #4256: on an Access-only install the server answers ways ["access"]; each
  // address says Cloudflare Access, is counted, and sends.
  it("Access-only install: the Access line, no can't-log-in pill, every address sends", async () => {
    mountHosted("/settings/members", true, undefined, [
      http.get(`*${MEMBERS_REACH}`, () =>
        HttpResponse.json({ ways: ["access"] }),
      ),
      ...loginHandlers(
        "owner-on",
        createHandlers({ hosted: true }),
        () => false,
      ),
    ]);
    const posts = calls("POST");
    const d = await openInvite();
    list(d, "pat@acme.com, sam@globex.io ");
    expect(await within(d).findAllByText(ACCESS_LINE)).toHaveLength(2);
    expect(within(d).queryByText(CANT_LINE)).toBeNull();
    expect(within(d).queryByText("can't log in")).toBeNull();
    const send = within(d).getByRole("button", { name: "Send 2 invites" });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() =>
      expect(
        posts.filter((c) => c.path === R.members).map((c) => c.body),
      ).toEqual([
        { email: "pat@acme.com", role: "member" },
        { email: "sam@globex.io", role: "member" },
      ]),
    );
  });

  it("codes off, outside: Google only if Workspace, still sendable", async () => {
    mountLogin("/settings/members", "codes-off");
    const posts = calls("POST");
    const d = await openInvite();
    list(d, "sam@globex.io ");
    expect(await within(d).findByText(WORKSPACE_ONLY_LINE)).toBeVisible();
    fireEvent.change(
      within(d).getByRole("textbox", { name: "Name for sam@globex.io" }),
      { target: { value: "Sam Rivera" } },
    );
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    await waitFor(() =>
      expect(
        posts.filter((c) => c.path === R.members).map((c) => c.body),
      ).toEqual([
        { email: "sam@globex.io", role: "member", name: "Sam Rivera" },
      ]),
    );
  });

  it("removed (M1): the date, the pill and its own Restore; never sent", async () => {
    mountLogin("/settings/members", "owner-on");
    const posts = calls("POST");
    const d = await openInvite();
    list(d, "removed@acme.com sam@globex.io ");
    expect(
      await within(d).findByText(
        "Removed on Nov 12. Restore them to let them back in.",
      ),
    ).toBeVisible();
    expect(within(d).getByText("removed")).toBeVisible();
    // Join as Guest never reaches a restore.
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    fireEvent.click(await screen.findByRole("option", { name: "Guest" }));
    fireEvent.click(
      await within(d).findByRole("button", { name: "Send 1 invite" }),
    );
    await waitFor(() =>
      expect(
        posts.filter((c) => c.path === R.members).map((c) => c.body),
      ).toEqual([{ email: "sam@globex.io", role: "guest" }]),
    );
    expect(posts.some((c) => c.path === R.memberRestore("u_removed"))).toBe(
      false,
    );
    fireEvent.click(
      within(d).getByRole("button", { name: "Restore removed@acme.com" }),
    );
    await waitFor(() =>
      expect(posts.map((c) => c.path)).toContain(R.memberRestore("u_removed")),
    );
    const restore = posts.find((c) => c.path === R.memberRestore("u_removed"));
    expect(restore?.body).toBeUndefined();
  });

  it("invite_unreachable from the server: the row turns to can't log in", async () => {
    const { http, HttpResponse } = await import("msw");
    mountHosted("/settings/members", true, undefined, [
      http.post(`*${R.members}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "invite_unreachable",
              message:
                "This address can't log in here with the login methods that are on.",
              details: { field: "email", reason: "no_sign_in_method" },
            },
          },
          { status: 400 },
        ),
      ),
      ...loginHandlers(
        "owner-on",
        createHandlers({ hosted: true }),
        () => false,
      ),
    ]);
    const d = await openInvite();
    list(d, "sam@globex.io ");
    await within(d).findByText(/Outside your domain/);
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    expect(await within(d).findByText(CANT_LINE)).toBeVisible();
    expect(within(d).getByText("can't log in")).toBeVisible();
    // The row's own line, never the server's message.
    expect(d).not.toHaveTextContent(
      "This address can't log in here with the login methods that are on.",
    );
    expect(
      within(d).getByRole("button", { name: "Send 0 invites" }),
    ).toBeDisabled();
  });

  it("Join as Guest: the pills say guest and the invite asks for a guest", async () => {
    mountLogin("/settings/members", "owner-on");
    const posts = calls("POST");
    const d = await openInvite();
    list(d, "sam@globex.io ");
    await within(d).findByText(/Outside your domain/);
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    fireEvent.click(await screen.findByRole("option", { name: "Guest" }));
    expect(await within(d).findByText("guest")).toBeVisible();
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    await waitFor(() =>
      expect(
        posts.filter((c) => c.path === R.members).map((c) => c.body),
      ).toEqual([{ email: "sam@globex.io", role: "guest" }]),
    );
  });

  it("no email sending: today's header, and the 30 days under it", async () => {
    mountLogin("/settings/members", "no-email");
    const d = await openInvite();
    expect(d).toHaveTextContent(
      "Open Artifacts doesn't send invitations. Add their email here, then send them the login link yourself.",
    );
    expect(within(d).getByText("An invite lasts 30 days.")).toBeVisible();
  });

  it("a bad address stays in the box with the error", async () => {
    mountLogin("/settings/members", "owner-on");
    const d = await openInvite();
    list(d, "pat@acme.com nope ");
    expect(
      await within(d).findByText(
        "Enter a valid email address. Use plain letters and numbers, without accents.",
      ),
    ).toBeVisible();
    expect(within(d).getByRole("textbox", { name: "Email" })).toHaveValue(
      "nope",
    );
  });

  it("an older server: Add member, today's one-address dialog", async () => {
    mountHosted("/settings/members");
    const d = await openInvite("Add member");
    expect(
      within(d).getByRole("heading", { name: "Add a member" }),
    ).toBeVisible();
    expect(within(d).queryByText("Join as")).toBeNull();
  });
});

describe("the first-invite step", () => {
  it("first invite, join off, provable, not seen: asks; Skip records it", async () => {
    mountLogin("/settings/members", "first-invite");
    const posts = calls("POST");
    const d = await openInvite();
    expect(
      within(d).getByRole("heading", {
        name: "Who should be able to join Acme Artifacts?",
      }),
    ).toBeVisible();
    expect(d).toHaveTextContent(
      "You can change this any time in Settings, Login.",
    );
    expect(
      within(d).getByRole("radio", { name: /Only people I invite/ }),
    ).toBeChecked();
    fireEvent.click(within(d).getByRole("button", { name: "Skip for now" }));
    expect(
      await screen.findByRole("heading", { name: "Invite people" }),
    ).toBeVisible();
    await waitFor(() =>
      expect(posts.map((c) => c.path)).toContain(
        "/api/v1/settings/login/first-invite-seen",
      ),
    );
  });

  it("Continue with the domain: a fresh login first", async () => {
    mountLogin("/settings/members", "first-invite");
    const d = await openInvite();
    fireEvent.click(
      within(d).getByRole("radio", {
        name: /Anyone at acme.com, and people I invite/,
      }),
    );
    fireEvent.click(within(d).getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(lastRedirect).toHaveBeenCalled());
  });

  it("back from the login (L1): the domain picked again, nothing sent", async () => {
    sessionStorage.setItem(
      DOMAIN_AFTER_REAUTH_KEY,
      JSON.stringify({
        at: Date.now(),
        body: { autoJoin: true, domains: ["acme.com"] },
      }),
    );
    const puts = calls("PUT");
    mountLogin("/settings/members", "first-invite", true);
    const d = await screen.findByRole("dialog", {
      name: "Who should be able to join Acme Artifacts?",
    });
    expect(
      await within(d).findByRole("radio", {
        name: /Anyone at acme.com, and people I invite/,
      }),
    ).toBeChecked();
    expect(puts).toHaveLength(0);
  });

  it("Gmail owner (no provable domain): no step", async () => {
    mountLogin("/settings/members", "gmail");
    const d = await openInvite();
    expect(
      within(d).getByRole("heading", { name: "Invite people" }),
    ).toBeVisible();
  });

  it("already seen: no step", async () => {
    mountLogin("/settings/members", "owner-off");
    const d = await openInvite();
    expect(
      within(d).getByRole("heading", { name: "Invite people" }),
    ).toBeVisible();
  });
});

describe("Settings > Login provider toggles (#3087)", () => {
  const baseSettings = (providers: {
    microsoft: { configured: boolean; enabled: boolean };
    github: { configured: boolean; enabled: boolean };
    apple: { configured: boolean; enabled: boolean };
  }) => ({
    ...scenarioSettings("owner-off"),
    providers,
  });

  it("owner sees switches for configured providers, not-configured pill for unconfigured, and toggles GitHub on", async () => {
    let state = baseSettings({
      microsoft: { configured: true, enabled: true },
      github: { configured: true, enabled: false },
      apple: { configured: false, enabled: false },
    });
    const puts = calls("PUT");
    mountHosted(
      "/settings/login",
      { providers: ["google", "microsoft", "email"] },
      undefined,
      [
        http.get(`*${LOGIN_SETTINGS}`, () => HttpResponse.json(state)),
        http.put(`*${LOGIN_SETTINGS}`, async ({ request }) => {
          const body = (await request.json()) as {
            provider: "microsoft" | "github" | "apple";
            enabled: boolean;
          };
          state = {
            ...state,
            providers: {
              ...state.providers,
              [body.provider]: {
                ...state.providers[body.provider],
                enabled: body.enabled,
              },
            },
          };
          return HttpResponse.json(state);
        }),
      ],
    );

    const msSwitch = await screen.findByRole("switch", { name: "Microsoft" });
    const ghSwitch = screen.getByRole("switch", { name: "GitHub" });
    expect(msSwitch).toHaveAttribute("aria-checked", "true");
    expect(ghSwitch).toHaveAttribute("aria-checked", "false");

    const appleRow = document.querySelector("[data-row=apple]") as HTMLElement;
    expect(within(appleRow).getByText("not configured")).toBeVisible();
    expect(screen.queryByRole("switch", { name: "Apple" })).toBeNull();

    fireEvent.click(ghSwitch);
    await waitFor(() =>
      expect(puts.find((c) => c.path === LOGIN_SETTINGS)?.body).toEqual({
        provider: "github",
        enabled: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "GitHub" })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
  });

  it("refuses to disable the last active sign-in method", async () => {
    const state = baseSettings({
      microsoft: { configured: true, enabled: true },
      github: { configured: true, enabled: false },
      apple: { configured: false, enabled: false },
    });
    const puts = calls("PUT");
    mountHosted("/settings/login", { providers: ["microsoft"] }, undefined, [
      http.get(`*${LOGIN_SETTINGS}`, () => HttpResponse.json(state)),
      http.put(`*${LOGIN_SETTINGS}`, () => HttpResponse.json(state)),
    ]);

    const msSwitch = await screen.findByRole("switch", { name: "Microsoft" });
    expect(msSwitch).toHaveAttribute("aria-checked", "true");
    expect(msSwitch).toBeDisabled();
    expect(
      screen.getByText("At least one sign-in method must stay on."),
    ).toBeVisible();

    fireEvent.click(msSwitch);
    expect(puts.filter((c) => c.path === LOGIN_SETTINGS)).toHaveLength(0);
  });

  it("admin sees read-only status pills for providers and no toggle switches", async () => {
    const state = baseSettings({
      microsoft: { configured: true, enabled: true },
      github: { configured: true, enabled: false },
      apple: { configured: false, enabled: false },
    });
    mountHosted(
      "/settings/login",
      { providers: ["google", "microsoft", "email"], actAs: "admin" },
      undefined,
      [http.get(`*${LOGIN_SETTINGS}`, () => HttpResponse.json(state))],
    );

    await screen.findByRole("heading", { name: "How people log in" });
    expect(screen.queryByRole("switch", { name: "Microsoft" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "GitHub" })).toBeNull();
    const msRow = document.querySelector("[data-row=microsoft]") as HTMLElement;
    const ghRow = document.querySelector("[data-row=github]") as HTMLElement;
    const appleRow = document.querySelector("[data-row=apple]") as HTMLElement;
    expect(within(msRow).getByText("on")).toBeVisible();
    expect(within(ghRow).getByText("off")).toBeVisible();
    expect(within(appleRow).getByText("not configured")).toBeVisible();
  });

  it("401 reauth_required on provider toggle shows warning notice with same-origin Sign in again link", async () => {
    const state = baseSettings({
      microsoft: { configured: true, enabled: true },
      github: { configured: true, enabled: false },
      apple: { configured: false, enabled: false },
    });
    mountHosted(
      "/settings/login",
      { providers: ["google", "microsoft", "email"] },
      undefined,
      [
        http.get(`*${LOGIN_SETTINGS}`, () => HttpResponse.json(state)),
        http.put(`*${LOGIN_SETTINGS}`, () =>
          HttpResponse.json(
            {
              error: {
                code: "reauth_required",
                message: "Fresh sign-in required",
                details: {
                  reauthUrl:
                    "/auth/login/google?reauth=1&next=%2Fsettings%2Flogin",
                },
              },
            },
            { status: 401 },
          ),
        ),
      ],
    );

    fireEvent.click(await screen.findByRole("switch", { name: "GitHub" }));
    expect(
      await screen.findByText("Confirm it's you to continue"),
    ).toBeVisible();
    const link = screen.getByRole("link", { name: "Sign in again" });
    const parsed = new URL(link.getAttribute("href") ?? "", location.origin);
    expect(parsed.origin).toBe(location.origin);
    expect(`${parsed.pathname}${parsed.search}`).toBe(
      "/auth/login/google?reauth=1&next=%2Fsettings%2Flogin",
    );
  });
});
