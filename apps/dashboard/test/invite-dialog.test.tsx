// #5700: Invite people, one field for every recipient (design of record
// 5CqL3Uhj4zXPLvBs): chips in the To box, one role, sign-in exceptions
// grouped, and a retry of only the failed invites. On the login mocks
// (src/mockLogin.ts); refusals are stubbed per test.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type HttpHandler, HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MEMBERS_REACH } from "../src/api/loginSettings";
import { type LoginScenario, loginHandlers } from "../src/mockLogin";
import { calls, installHarness, mountHosted } from "./harness";

installHarness();

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

beforeEach(() => sessionStorage.clear());

const open = async (
  scenario: LoginScenario = "owner-on",
  overrides: HttpHandler[] = [],
) => {
  mountHosted("/settings/members", true, undefined, [
    ...overrides,
    ...loginHandlers(scenario, createHandlers({ hosted: true }), () => false),
  ]);
  fireEvent.click(await screen.findByRole("button", { name: "Invite people" }));
  return screen.findByRole("dialog", { name: "Invite people" });
};

const field = (d: HTMLElement, name = "To") =>
  within(d).getByRole("textbox", { name }) as HTMLInputElement;
const type = (d: HTMLElement, value: string) =>
  fireEvent.change(field(d), { target: { value } });
const key = (el: Element, k: string, init: object = {}) =>
  fireEvent.keyDown(el, { key: k, ...init });
const paste = (d: HTMLElement, text: string) =>
  fireEvent.paste(field(d), { clipboardData: { getData: () => text } });
/** The addresses in the box, in order. */
const chips = (d: HTMLElement) =>
  within(d)
    .queryAllByRole("button", { name: /^Edit [^ ]+$/ })
    .map((b) => b.getAttribute("aria-label")?.slice("Edit ".length));
const chip = (d: HTMLElement, email: string) =>
  within(d).getByRole("button", { name: `Edit ${email}` });
const send = (d: HTMLElement) =>
  within(d).getByRole("button", { name: /^(Send|Add)\b/ });
const invited = (posts: { path: string; body: unknown }[]) =>
  posts.filter((c) => c.path === R.members).map((c) => c.body);

/** Answers POST members per address: a status and code, or the delivery. */
const invites = (
  answer: (
    email: string,
  ) =>
    | { code: string; status: number; details?: object }
    | { emailed: boolean; uncertain?: boolean },
) =>
  http.post(`*${R.members}`, async ({ request }) => {
    const { email, role } = (await request.json()) as {
      email: string;
      role: string;
    };
    const a = answer(email);
    if ("code" in a)
      return HttpResponse.json(
        { error: { code: a.code, message: "server text", details: a.details } },
        { status: a.status },
      );
    return HttpResponse.json(
      {
        id: `u_${email}`,
        email,
        name: null,
        role,
        lastSeenAt: null,
        emailed: a.emailed,
        ...(a.uncertain
          ? { signIn: { status: "uncertain", reason: "outside_domains" } }
          : {}),
      },
      { status: 201 },
    );
  });
const emails = () => invites(() => ({ emailed: true }));

/** A response held until the test releases it. */
const gate = () => {
  let release = () => {};
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { open, release: () => release() };
};

const BAD = "Enter a valid email address using plain letters and numbers.";
const RETRY = "Couldn’t create this invite. Try again.";

describe("one place to type", () => {
  it("has a To field and no Name input; nothing to send yet", async () => {
    const d = await open();
    expect(field(d)).toHaveAttribute("placeholder", "name@example.com");
    expect(field(d)).toHaveFocus();
    expect(d).toHaveTextContent(
      "Paste a list or press Enter after each address. Up to 50.",
    );
    expect(within(d).queryByRole("textbox", { name: /Name/ })).toBeNull();
    expect(d).not.toHaveTextContent("They get an email with a link");
    expect(within(d).getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it.each(["Enter", ",", ";", " "])(
    "%j commits the address into a chip, without sending",
    async (k) => {
      const posts = calls("POST");
      const d = await open();
      type(d, "Pat@Acme.com");
      expect(key(field(d), k)).toBe(false); // default prevented
      expect(chips(d)).toEqual(["pat@acme.com"]);
      expect(field(d)).toHaveValue("");
      expect(field(d)).toHaveAttribute("placeholder", "Add another");
      expect(invited(posts)).toEqual([]);
    },
  );

  it("Tab commits and keeps its default, so focus moves on", async () => {
    const d = await open();
    type(d, "pat@acme.com");
    expect(key(field(d), "Tab")).toBe(true);
    expect(chips(d)).toEqual(["pat@acme.com"]);
  });

  it("a typed separator commits too (phone keyboards)", async () => {
    const d = await open();
    type(d, "pat@acme.com ");
    expect(chips(d)).toEqual(["pat@acme.com"]);
  });

  it("ignores IME composition", async () => {
    const d = await open();
    type(d, "pat@acme.com");
    key(field(d), "Enter", { isComposing: true });
    fireEvent.input(field(d), {
      target: { value: "pat@acme.com " },
      isComposing: true,
    });
    expect(chips(d)).toEqual([]);
  });

  it("blur leaves the draft, and Send includes it", async () => {
    const posts = calls("POST");
    const d = await open("owner-on", [emails()]);
    type(d, "pat@acme.com");
    fireEvent.blur(field(d));
    expect(chips(d)).toEqual([]);
    expect(field(d)).toHaveValue("pat@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    await waitFor(() =>
      expect(invited(posts)).toEqual([
        { email: "pat@acme.com", role: "member" },
      ]),
    );
  });

  it("Enter on an empty field sends nothing", async () => {
    const posts = calls("POST");
    const d = await open();
    type(d, "pat@acme.com ");
    key(field(d), "Enter");
    expect(invited(posts)).toEqual([]);
  });

  it("Backspace on empty focuses the last chip; Delete removes it", async () => {
    const d = await open();
    paste(d, "pat@acme.com, sam@globex.io");
    key(field(d), "Backspace");
    expect(chip(d, "sam@globex.io")).toHaveFocus();
    key(chip(d, "sam@globex.io"), "Delete");
    expect(chips(d)).toEqual(["pat@acme.com"]);
    expect(field(d)).toHaveFocus();
  });

  it("a chip edits in place, committing any draft first", async () => {
    const d = await open();
    paste(d, "pat@acme.com sam@globex.io");
    type(d, "lee@acme.com");
    fireEvent.click(chip(d, "pat@acme.com"));
    expect(field(d)).toHaveValue("pat@acme.com");
    expect(chips(d)).toEqual(["sam@globex.io", "lee@acme.com"]);
  });

  it("× removes a chip", async () => {
    const d = await open();
    paste(d, "pat@acme.com sam@globex.io");
    fireEvent.click(
      within(d).getByRole("button", { name: "Remove pat@acme.com" }),
    );
    expect(chips(d)).toEqual(["sam@globex.io"]);
  });

  it("announces the count", async () => {
    const d = await open();
    paste(d, "pat@acme.com sam@globex.io");
    expect(within(d).getByText("2 addresses on the list.")).toHaveAttribute(
      "role",
      "status",
    );
  });
});

describe("parsing", () => {
  it("a pasted list becomes chips, deduplicated after lowercasing", async () => {
    const d = await open();
    paste(d, "pat@acme.com;\nPAT@acme.com, sam@globex.io");
    expect(chips(d)).toEqual(["pat@acme.com", "sam@globex.io"]);
    expect(d).toHaveTextContent("Duplicate addresses included once.");
    expect(
      within(d).getByRole("button", { name: "Send 2 invites" }),
    ).toBeEnabled();
  });

  it("refuses more than 50 as a unit and keeps the text", async () => {
    const d = await open();
    const list = Array.from({ length: 51 }, (_, i) => `t${i}@acme.com`);
    paste(d, list.join("\n"));
    expect(chips(d)).toEqual([]);
    expect(field(d).value).toBe(list.join(" "));
    expect(d).toHaveTextContent(
      "Up to 50 at once. Shorten this list to continue.",
    );
    expect(send(d)).toBeDisabled();
    type(d, list.slice(0, 50).join(" "));
    expect(chips(d)).toHaveLength(50);
    expect(d).not.toHaveTextContent("Shorten this list");
  });

  it("an invalid entry stays as an editable chip and holds Send", async () => {
    const d = await open();
    paste(d, "pat@acme.com ben@");
    expect(chips(d)).toEqual(["pat@acme.com", "ben@"]);
    expect(d).toHaveTextContent(BAD);
    expect(send(d)).toBeDisabled();
    fireEvent.click(within(d).getByRole("button", { name: "Edit" }));
    expect(field(d)).toHaveValue("ben@");
  });
});

describe("how they sign in", () => {
  it("is said once, with outside domains flagged apart", async () => {
    const d = await open();
    paste(d, "pat@acme.com sam@globex.io lee@globex.io");
    expect(
      await within(d).findByText(
        "Use organization sign-in or an email code. Invites last 30 days.",
      ),
    ).toBeVisible();
    expect(d).toHaveTextContent(
      "2 addresses outside acme.com · globex.io. Members can see team pages.",
    );
  });

  it("Guest changes the outside note and the role line", async () => {
    const d = await open();
    paste(d, "sam@globex.io");
    expect(d).toHaveTextContent(
      "Members can publish and see team pages. You can make them admins after they join.",
    );
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Member", "Guest"]);
    fireEvent.click(screen.getByRole("option", { name: "Guest" }));
    expect(d).toHaveTextContent(
      "1 address outside acme.com · globex.io. Only shared pages will be visible.",
    );
    expect(d).toHaveTextContent(
      "Guests can only access pages shared with them.",
    );
  });

  it("groups conditional sign-in apart (email codes off)", async () => {
    const d = await open("codes-off");
    paste(d, "pat@acme.com sam@globex.io");
    expect(
      await within(d).findByText(
        "Organization sign-in only. Invites last 30 days.",
      ),
    ).toBeVisible();
    await waitFor(() =>
      expect(d).toHaveTextContent(
        "1 address outside acme.com · globex.io. These people need a work account that supports organization sign-in. Email codes are off.",
      ),
    );
  });

  it("an address with no way in is held; the rest still send", async () => {
    const posts = calls("POST");
    const d = await open("owner-on", [
      emails(),
      http.get(`*${MEMBERS_REACH}`, ({ request }) =>
        HttpResponse.json({
          ways: request.url.includes("globex") ? [] : ["email_code"],
        }),
      ),
    ]);
    paste(d, "pat@acme.com sam@globex.io");
    expect(
      await within(d).findByText(
        "No sign-in method is available for this address.",
      ),
    ).toBeVisible();
    expect(d).toHaveTextContent(
      "Sign in with an email code. Invites last 30 days.",
    );
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    await waitFor(() =>
      expect(invited(posts)).toEqual([
        { email: "pat@acme.com", role: "member" },
      ]),
    );
    expect(chips(d)).toEqual(["sam@globex.io"]);
  });

  it("only held addresses: nothing to send", async () => {
    const d = await open("no-google");
    paste(d, "sam@globex.io");
    expect(
      await within(d).findByText("Select an address to edit it."),
    ).toBeVisible();
    expect(within(d).getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("says nothing about outside domains until the check answers", async () => {
    const held = gate();
    const d = await open("owner-on", [
      http.get(`*${MEMBERS_REACH}`, async () => {
        await held.open;
        return HttpResponse.json({ ways: ["email_code"] });
      }),
    ]);
    paste(d, "sam@globex.io");
    expect(d).toHaveTextContent("Checking sign-in options…");
    expect(d).not.toHaveTextContent("outside acme.com");
    held.release();
    await waitFor(() =>
      expect(d).toHaveTextContent("1 address outside acme.com · globex.io."),
    );
  });

  it("still flags an outside domain when the check fails", async () => {
    const d = await open("owner-on", [
      http.get(`*${MEMBERS_REACH}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    ]);
    paste(d, "sam@globex.io");
    await waitFor(() =>
      expect(d).toHaveTextContent("1 address outside acme.com · globex.io."),
    );
  });

  it("waits for outstanding checks before sending, and drops what they refuse", async () => {
    const posts = calls("POST");
    const held = gate();
    const d = await open("owner-on", [
      emails(),
      http.get(`*${MEMBERS_REACH}`, async ({ request }) => {
        await held.open;
        return HttpResponse.json({
          ways: request.url.includes("globex") ? [] : ["email_code"],
        });
      }),
    ]);
    paste(d, "pat@acme.com sam@globex.io");
    expect(d).toHaveTextContent("Checking sign-in options…");
    fireEvent.click(within(d).getByRole("button", { name: "Send 2 invites" }));
    expect(within(d).getByRole("button", { name: "Checking…" })).toBeDisabled();
    expect(invited(posts)).toEqual([]);
    held.release();
    await waitFor(() =>
      expect(invited(posts)).toEqual([
        { email: "pat@acme.com", role: "member" },
      ]),
    );
  });
});

describe("results", () => {
  it("all emailed: Invites sent, each address, the origin to copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const d = await open("owner-on", [emails()]);
    paste(d, "pat@acme.com sam@globex.io");
    fireEvent.click(within(d).getByRole("button", { name: "Send 2 invites" }));
    expect(
      await within(d).findByRole("heading", { name: "2 invites sent" }),
    ).toBeVisible();
    expect(within(d).getAllByText("Sent")).toHaveLength(2);
    expect(d).toHaveTextContent(
      "They can sign in with their invited email address. Invitations expire in 30 days.",
    );
    expect(d).toHaveTextContent(location.origin);
    fireEvent.click(within(d).getByRole("button", { name: "Copy" }));
    expect(await within(d).findByText("Login link copied.")).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(location.origin);
    const done = within(d).getByRole("button", { name: "Done" });
    expect(done).toHaveFocus();
    fireEvent.click(done);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("one address: Invite sent; no clipboard says to copy by hand", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    const d = await open("owner-on", [emails()]);
    paste(d, "pat@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    expect(
      await within(d).findByRole("heading", { name: "Invite sent" }),
    ).toBeVisible();
    fireEvent.click(within(d).getByRole("button", { name: "Copy" }));
    expect(
      await within(d).findByText("Select the link and copy it manually."),
    ).toBeVisible();
  });

  it("tells emailed, failed and uncertain apart", async () => {
    const d = await open("owner-on", [
      invites((email) => ({
        emailed: email.startsWith("pat"),
        uncertain: email.startsWith("lee"),
      })),
    ]);
    paste(d, "pat@acme.com sam@acme.com lee@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 3 invites" }));
    expect(
      await within(d).findByRole("heading", { name: "Invites created" }),
    ).toBeVisible();
    for (const status of ["Sent", "Email failed", "Unconfirmed"])
      expect(within(d).getByText(status)).toBeVisible();
    expect(d).toHaveTextContent(
      "Delivery is unconfirmed for some addresses. Share the login link with anyone who needs it. Only invited addresses can use their invitation.",
    );
  });

  it("email off: Add, the box, Share the login link", async () => {
    const posts = calls("POST");
    const d = await open("no-email", [invites(() => ({ emailed: false }))]);
    expect(d).toHaveTextContent(
      "Email is off. Add people here, then share the login link yourself. Invitations expire in 30 days.",
    );
    paste(d, "new@acme.com");
    expect(
      await within(d).findByText("Use organization sign-in or an email code."),
    ).toBeVisible();
    fireEvent.click(within(d).getByRole("button", { name: "Add 1 person" }));
    expect(
      await within(d).findByRole("heading", { name: "Share the login link" }),
    ).toBeVisible();
    expect(within(d).getByText("Share link")).toBeVisible();
    expect(invited(posts)).toEqual([{ email: "new@acme.com", role: "member" }]);
  });
});

describe("partial failure", () => {
  it("keeps the failures with their reasons and role, and retries only those", async () => {
    const posts = calls("POST");
    let fail = true;
    const d = await open("owner-on", [
      invites((email) =>
        fail && email.startsWith("sam")
          ? { code: "internal", status: 500 }
          : { emailed: true },
      ),
    ]);
    paste(d, "pat@acme.com sam@acme.com");
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    fireEvent.click(await screen.findByRole("option", { name: "Guest" }));
    fireEvent.click(within(d).getByRole("button", { name: "Send 2 invites" }));
    expect(await within(d).findByText(RETRY)).toBeVisible();
    expect(d).toHaveTextContent(
      "1 invite created. Only the remaining addresses are shown above.",
    );
    expect(chips(d)).toEqual(["sam@acme.com"]);
    expect(
      within(d).getByRole("combobox", { name: "Join as" }),
    ).toHaveTextContent("Guest");
    expect(field(d)).toHaveFocus();
    expect(within(d).queryByRole("button", { name: "Copy" })).toBeNull();
    fail = false;
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    expect(
      await within(d).findByRole("heading", { name: "2 invites sent" }),
    ).toBeVisible();
    expect(within(d).getByText("pat@acme.com")).toBeVisible();
    expect(invited(posts)).toEqual([
      { email: "pat@acme.com", role: "guest" },
      { email: "sam@acme.com", role: "guest" },
      { email: "sam@acme.com", role: "guest" },
    ]);
  });

  it("an earlier delivery that needs the link shows it beside the failures", async () => {
    const d = await open("owner-on", [
      invites((email) =>
        email.startsWith("sam")
          ? { code: "internal", status: 500 }
          : { emailed: false },
      ),
    ]);
    paste(d, "pat@acme.com sam@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 2 invites" }));
    expect(await within(d).findByText("Email failed")).toBeVisible();
    expect(within(d).getByRole("button", { name: "Copy" })).toBeVisible();
  });

  it.each([
    [
      "invite_unreachable",
      400,
      { field: "email", reason: "no_sign_in_method" },
      "No sign-in method is available for this address.",
    ],
    [
      "directory_managed",
      409,
      undefined,
      "Restore this account in your organization’s directory.",
    ],
    [
      "guest_lapsed",
      409,
      undefined,
      "Guest access expired. Share a page to invite them back.",
    ],
    ["plan_limit", 402, {}, "Your plan limit has been reached."],
  ])(
    "%s: its own line, held from the retry",
    async (code, status, details, line) => {
      const d = await open("owner-on", [
        invites(() => ({ code, status, details })),
      ]);
      paste(d, "pat@acme.com");
      fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
      expect(await within(d).findByText(line)).toBeVisible();
      expect(d).not.toHaveTextContent("server text");
      expect(within(d).getByRole("button", { name: "Send" })).toBeDisabled();
    },
  );

  it("only an owner gets the plan link", async () => {
    const d = await open("owner-on", [
      invites(() => ({ code: "plan_limit", status: 402 })),
    ]);
    paste(d, "pat@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    expect(
      await within(d).findByRole("link", { name: "Choose a plan" }),
    ).toHaveAttribute("href", "/settings/plan");
  });

  it("an admin gets no plan link", async () => {
    const d = await open("admin", [
      invites(() => ({ code: "plan_limit", status: 402 })),
    ]);
    paste(d, "pat@acme.com");
    fireEvent.click(within(d).getByRole("button", { name: "Send 1 invite" }));
    expect(
      await within(d).findByText("Your plan limit has been reached."),
    ).toBeVisible();
    expect(within(d).queryByRole("link", { name: "Choose a plan" })).toBeNull();
  });
});

describe("while sending", () => {
  it("locks a second send and dismissal, and says how far it is", async () => {
    const posts = calls("POST");
    const held = gate();
    const d = await open("owner-on", [
      http.post(`*${R.members}`, async () => {
        await held.open;
        return HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        );
      }),
    ]);
    paste(d, "pat@acme.com sam@acme.com");
    const button = within(d).getByRole("button", { name: "Send 2 invites" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(
      await within(d).findByRole("button", { name: "Sending…" }),
    ).toBeDisabled();
    expect(d).toHaveTextContent("Sending 1 of 2…");
    expect(within(d).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(within(d).getByRole("button", { name: "Close" })).toBeDisabled();
    expect(field(d)).toBeDisabled();
    key(d, "Escape");
    expect(screen.getByRole("dialog")).toBe(d);
    await act(async () => held.release());
    await waitFor(() => expect(invited(posts)).toHaveLength(2));
    expect(await within(d).findAllByText(RETRY)).toHaveLength(2);
  });
});

describe("removed people", () => {
  const restored = http.post(`*${R.memberRestore("u_removed")}`, () =>
    HttpResponse.json({
      id: "u_removed",
      email: "removed@acme.com",
      name: null,
      role: "member",
      lastSeenAt: null,
    }),
  );

  it("are never sent; Restore goes by their id, whatever Join as says", async () => {
    const posts = calls("POST");
    const d = await open("owner-on", [restored, emails()]);
    paste(d, "removed@acme.com");
    expect(
      await within(d).findByText(
        "Removed Nov 12. Restore prior access and untransferred pages, without an admin role.",
      ),
    ).toBeVisible();
    expect(within(d).getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(within(d).getByRole("combobox", { name: "Join as" }));
    fireEvent.click(await screen.findByRole("option", { name: "Guest" }));
    fireEvent.click(
      within(d).getByRole("button", { name: "Restore removed@acme.com" }),
    );
    expect(
      await within(d).findByRole("heading", { name: "Access restored" }),
    ).toBeVisible();
    expect(d).toHaveTextContent("removed@acme.com can sign in again.");
    expect(invited(posts)).toEqual([]);
    expect(
      posts.find((c) => c.path === R.memberRestore("u_removed"))?.body,
    ).toBeUndefined();
  });

  const restores = (posts: { path: string }[]) =>
    posts.filter((c) => c.path === R.memberRestore("u_removed"));
  const restoreButton = (d: HTMLElement) =>
    within(d).findByRole("button", { name: "Restore removed@acme.com" });

  it("two clicks before the next render restore once", async () => {
    const posts = calls("POST");
    const d = await open("owner-on", [restored]);
    paste(d, "removed@acme.com");
    const button = await restoreButton(d);
    await waitFor(() => expect(button).toBeEnabled());
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await within(d).findByRole("heading", { name: "Access restored" });
    expect(restores(posts)).toHaveLength(1);
  });

  it("Restore waits for the removed list, whatever case it has", async () => {
    const posts = calls("POST");
    const held = gate();
    const d = await open("owner-on", [
      restored,
      http.get(`*${R.members}`, async ({ request }) => {
        if (new URL(request.url).searchParams.get("status") !== "removed")
          return;
        await held.open;
        return HttpResponse.json([
          {
            id: "u_removed",
            email: "Removed@Acme.com",
            name: null,
            role: "member",
            lastSeenAt: null,
            status: "removed",
          },
        ]);
      }),
    ]);
    paste(d, "removed@acme.com");
    const button = await restoreButton(d);
    expect(button).toBeDisabled();
    held.release();
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await within(d).findByRole("heading", { name: "Access restored" });
    expect(restores(posts)).toHaveLength(1);
  });

  it("a failed restore stays, and can be tried again", async () => {
    const d = await open("owner-on", [
      http.post(`*${R.memberRestore("u_removed")}`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "x" } },
          { status: 500 },
        ),
      ),
    ]);
    paste(d, "removed@acme.com");
    fireEvent.click(
      await within(d).findByRole("button", {
        name: "Restore removed@acme.com",
      }),
    );
    expect(
      await within(d).findByText("Couldn’t restore access. Try again."),
    ).toBeVisible();
    expect(
      within(d).getByRole("button", { name: "Restore removed@acme.com" }),
    ).toBeEnabled();
  });
});

describe("an older server (no login settings)", () => {
  const openLegacy = async (answer: HttpHandler = emails()) => {
    mountHosted("/settings/members", true, undefined, [answer]);
    fireEvent.click(await screen.findByRole("button", { name: "Add member" }));
    return screen.findByRole("dialog", { name: "Invite a member" });
  };

  it("takes one address: no role, no name", async () => {
    const posts = calls("POST");
    const d = await openLegacy();
    expect(d).toHaveTextContent("One address at a time on this server.");
    expect(within(d).queryByRole("combobox")).toBeNull();
    expect(within(d).queryByRole("textbox", { name: /Name/ })).toBeNull();
    fireEvent.change(field(d, "Email"), {
      target: { value: "New@Example.com" },
    });
    fireEvent.click(within(d).getByRole("button", { name: "Add 1 person" }));
    expect(
      await within(d).findByRole("heading", { name: "Invite sent" }),
    ).toBeVisible();
    expect(invited(posts)).toEqual([
      { email: "new@example.com", role: "member" },
    ]);
  });

  // The field hides once it has its one address, so focus can't stay there.
  it.each(["Enter", ",", ";", " "])(
    "%j moves focus to the address it made",
    async (k) => {
      const d = await openLegacy();
      const input = field(d, "Email");
      fireEvent.change(input, { target: { value: "new@example.com" } });
      key(input, k);
      expect(chip(d, "new@example.com")).toHaveFocus();
    },
  );

  it("a typed separator and a paste move focus too", async () => {
    const d = await openLegacy();
    fireEvent.change(field(d, "Email"), {
      target: { value: "new@example.com " },
    });
    expect(chip(d, "new@example.com")).toHaveFocus();
    fireEvent.click(chip(d, "new@example.com"));
    expect(field(d, "Email")).toHaveFocus();
    fireEvent.change(field(d, "Email"), { target: { value: "" } });
    fireEvent.paste(field(d, "Email"), {
      clipboardData: { getData: () => "two@example.com" },
    });
    expect(chip(d, "two@example.com")).toHaveFocus();
  });

  it("Tab leaves the field in place until focus has moved on", async () => {
    const d = await openLegacy();
    const input = field(d, "Email");
    fireEvent.change(input, { target: { value: "new@example.com" } });
    expect(key(input, "Tab")).toBe(true);
    // Hidden only once it loses focus, so the browser's Tab starts from it.
    expect(input).toHaveFocus();
    expect(input).toHaveClass("not-focus:hidden");
    expect(input).not.toHaveClass("hidden");
  });

  it("a refused invite leaves focus on the address", async () => {
    const d = await openLegacy(
      invites(() => ({ code: "plan_limit", status: 402 })),
    );
    fireEvent.change(field(d, "Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.click(within(d).getByRole("button", { name: "Add 1 person" }));
    expect(
      await within(d).findByText("Your plan limit has been reached."),
    ).toBeVisible();
    expect(chip(d, "new@example.com")).toHaveFocus();
  });

  it("refuses a second address", async () => {
    const d = await openLegacy();
    fireEvent.paste(field(d, "Email"), {
      clipboardData: { getData: () => "a@example.com b@example.com" },
    });
    expect(d).toHaveTextContent("Enter one address.");
    expect(send(d)).toBeDisabled();
  });
});
