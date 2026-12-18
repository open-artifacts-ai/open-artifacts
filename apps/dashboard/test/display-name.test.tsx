import { type Me, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { qk } from "../src/api/queries";
import { installClock } from "./clock";
import { installHarness, lastClient, mount, server, wait } from "./harness";

installHarness();
installClock();

const TITLE = "What do you like to be called?";
const needsName = (over: Partial<Me> = {}): Me => ({
  ...fixtures.me,
  displayName: null,
  suggestedName: "Ada Lovelace",
  needsDisplayName: true,
  ...over,
});
const serveMe = (me: Me) =>
  server.use(http.get(`*${R.me}`, () => HttpResponse.json(me)));
const patches = () => {
  const out: unknown[] = [];
  server.events.on("request:start", async ({ request }) => {
    if (request.method === "PATCH" && new URL(request.url).pathname === R.me)
      out.push(await request.clone().json());
  });
  return out;
};
/** The server's shape: zod issues under details. */
const INVALID = {
  error: {
    code: "bad_request",
    message: "Invalid request body",
    details: [
      {
        code: "custom",
        path: ["displayName"],
        message: "Name contains invalid characters",
      },
    ],
  },
};
const dialog = () => screen.findByRole("dialog", { name: TITLE });
const nameField = () =>
  screen.findByLabelText("Your name") as Promise<HTMLInputElement>;

beforeEach(() => sessionStorage.clear());

describe("display-name dialog", () => {
  it("doesn't show when the server doesn't ask for a name", async () => {
    mount("/");
    await screen.findByRole("heading", { name: "Library" });
    await wait(50);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows when needsDisplayName, prefilled from suggestedName", async () => {
    serveMe(needsName());
    mount("/");
    await dialog();
    expect((await nameField()).value).toBe("Ada Lovelace");
    expect(
      screen.getByText(
        "Teammates see this name on invites and shared artifacts.",
      ),
    ).toBeInTheDocument();
  });

  it("starts empty with Save disabled without a suggestedName", async () => {
    serveMe(needsName({ suggestedName: null }));
    mount("/");
    expect((await nameField()).value).toBe("");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(await nameField(), { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(await nameField(), {
      target: { value: "x".repeat(81) },
    });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Name must be at most 80 characters",
    );
  });

  it("Save PATCHes the trimmed name, updates Me and closes", async () => {
    serveMe(needsName());
    const sent = patches();
    mount("/");
    fireEvent.change(await nameField(), { target: { value: "  Grace H  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent).toEqual([{ displayName: "Grace H", handle: "grace-h" }]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const me = lastClient.getQueryData<Me>(qk.me);
    expect(me?.displayName).toBe("Grace H");
    expect(me?.needsDisplayName).toBe(false);
  });

  it.each([false, true])(
    "blocks a taken handle, clears it on edit and still allows Not now (hosted=%s)",
    async (hosted) => {
      serveMe(needsName({ instance: { ...fixtures.me.instance, hosted } }));
      server.use(
        http.get(`*${R.meHandle}`, ({ request }) =>
          HttpResponse.json(
            new URL(request.url).searchParams.get("handle") === "ada"
              ? { available: false, suggestion: "ada-2" }
              : { available: true, suggestion: null },
          ),
        ),
      );
      const sent = patches();
      mount("/");
      const handle = await screen.findByLabelText("Handle");
      const save = screen.getByRole("button", { name: "Save" });
      fireEvent.change(handle, { target: { value: "ADA" } });
      await screen.findByRole("button", { name: "@ada-2" });
      expect(handle).toHaveAttribute("aria-invalid", "true");
      expect(await nameField()).not.toHaveAttribute("aria-invalid");
      expect(save).toBeDisabled();
      const form = save.closest("form");
      if (!form) throw new Error("Missing name form");
      fireEvent.submit(form);
      fireEvent.change(handle, { target: { value: "ada-3" } });
      expect(screen.queryByText(/is taken/)).toBeNull();
      expect(handle).not.toHaveAttribute("aria-invalid");
      expect(save).toBeEnabled();
      fireEvent.change(handle, { target: { value: "ada" } });
      await screen.findByRole("button", { name: "@ada-2" });
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(sent).toEqual([]);
      expect(
        sessionStorage.getItem(
          `oa:display-name-skipped:${fixtures.me.user.id}`,
        ),
      ).toBe("1");
    },
  );

  it.each([false, true])(
    "keeps a save-time conflict on Handle only and saves the suggested alternative (hosted=%s)",
    async (hosted) => {
      serveMe(needsName({ instance: { ...fixtures.me.instance, hosted } }));
      const sent = patches();
      let refuse!: () => void;
      const pending = new Promise<void>((resolve) => {
        refuse = resolve;
      });
      server.use(
        http.get(`*${R.meHandle}`, () =>
          HttpResponse.json({ available: true, suggestion: null }),
        ),
        http.patch(
          `*${R.me}`,
          async () => {
            await pending;
            return HttpResponse.json(
              {
                error: {
                  code: "conflict",
                  message: "@ada-lovelace is taken",
                  details: { available: false, suggestion: "ada-lovelace-2" },
                },
              },
              { status: 409 },
            );
          },
          { once: true },
        ),
      );
      mount("/");
      await screen.findByText("@ada-lovelace is available");
      const handle = screen.getByLabelText("Handle");
      const save = screen.getByRole("button", { name: "Save" });
      fireEvent.click(save);
      await waitFor(() => expect(save).toBeDisabled());
      refuse();
      const alternative = await screen.findByRole("button", {
        name: "@ada-lovelace-2",
      });
      expect(save).toBeDisabled();
      expect(handle).toHaveAttribute("aria-invalid", "true");
      expect(await nameField()).not.toHaveAttribute("aria-invalid");
      expect(screen.getAllByText(/is taken/)).toHaveLength(1);
      fireEvent.click(alternative);
      expect(handle).toHaveValue("ada-lovelace-2");
      expect(handle).not.toHaveAttribute("aria-invalid");
      expect(screen.queryByText(/is taken/)).toBeNull();
      await screen.findByText("@ada-lovelace-2 is available");
      expect(save).toBeEnabled();
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(sent).toEqual([
        { displayName: "Ada Lovelace", handle: "ada-lovelace" },
        { displayName: "Ada Lovelace", handle: "ada-lovelace-2" },
      ]);
    },
  );

  it("shows the server's 400 message inline and stays open", async () => {
    serveMe(needsName());
    server.use(
      http.patch(`*${R.me}`, () => HttpResponse.json(INVALID, { status: 400 })),
    );
    mount("/");
    await nameField();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Name contains invalid characters",
    );
    expect(await dialog()).toBeInTheDocument();
    expect(await nameField()).toHaveAttribute("aria-invalid", "true");
  });

  it("falls back to the error message without details", async () => {
    serveMe(needsName());
    server.use(
      http.patch(`*${R.me}`, () =>
        HttpResponse.json(
          { error: { code: "rate_limited", message: "Slow down" } },
          { status: 429 },
        ),
      ),
    );
    mount("/");
    await nameField();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Slow down");
  });

  it("Not now closes it for this session and this user only", async () => {
    serveMe(needsName());
    const sent = patches();
    const first = mount("/");
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent).toEqual([]);
    expect(
      sessionStorage.getItem(`oa:display-name-skipped:${fixtures.me.user.id}`),
    ).toBe("1");
    first.history.destroy();
    document.body.innerHTML = "";

    // Same user, same session: stays hidden.
    mount("/");
    await screen.findByRole("heading", { name: "Library" });
    await wait(50);
    expect(screen.queryByRole("dialog")).toBeNull();
    document.body.innerHTML = "";

    // Another user in the same browser session still gets asked.
    serveMe(needsName({ user: { ...fixtures.me.user, id: "u_other" } }));
    mount("/");
    expect(await dialog()).toBeInTheDocument();
  });

  it("Escape dismisses it, an outside click doesn't", async () => {
    serveMe(needsName());
    mount("/");
    const d = await dialog();
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(screen.getByRole("dialog", { name: TITLE })).toBeInTheDocument();
    fireEvent.keyDown(d, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closing it moves focus to the page heading, not <body>", async () => {
    serveMe(needsName());
    mount("/");
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const h1 = screen.getByRole("heading", { name: "Library", level: 1 });
    await waitFor(() => expect(document.activeElement).toBe(h1));
    expect(h1).toHaveAttribute("tabindex", "-1");
  });

  it("closing it after Save also lands on the heading", async () => {
    serveMe(needsName());
    mount("/");
    await nameField();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { name: "Library", level: 1 }),
      ),
    );
  });

  it("sign-out forgets Not now, so the next login asks again", async () => {
    serveMe(needsName());
    sessionStorage.setItem("unrelated", "keep");
    mount("/");
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    sessionStorage.setItem("oa:display-name-skipped:u_other", "1");
    const menu = await screen.findByRole("button", { name: "Account menu" });
    fireEvent.keyDown(menu, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));
    await waitFor(() =>
      expect(
        Object.keys(sessionStorage).filter((k) =>
          k.startsWith("oa:display-name-skipped:"),
        ),
      ).toEqual([]),
    );
    expect(sessionStorage.getItem("unrelated")).toBe("keep");
  });

  it("a failed sign-out keeps Not now", async () => {
    serveMe(needsName());
    server.use(
      http.post("*/auth/logout", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "down" } },
          { status: 500 },
        ),
      ),
    );
    mount("/");
    await dialog();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const menu = await screen.findByRole("button", { name: "Account menu" });
    fireEvent.keyDown(menu, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));
    expect(await screen.findByText("Couldn't log out")).toBeInTheDocument();
    expect(
      sessionStorage.getItem(`oa:display-name-skipped:${fixtures.me.user.id}`),
    ).toBe("1");
  });

  it("still works when sessionStorage throws", async () => {
    const get = Storage.prototype.getItem;
    const set = Storage.prototype.setItem;
    Storage.prototype.getItem = () => {
      throw new Error("blocked");
    };
    Storage.prototype.setItem = () => {
      throw new Error("blocked");
    };
    try {
      serveMe(needsName());
      mount("/");
      await dialog();
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally {
      Storage.prototype.getItem = get;
      Storage.prototype.setItem = set;
    }
  });
});

describe("Settings → Profile", () => {
  const field = () =>
    screen.findByLabelText("Display name") as Promise<HTMLInputElement>;

  it("is a settings tab for members", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "member" },
        }),
      ),
    );
    mount("/settings/connections");
    expect(
      await screen.findByRole("link", { name: "Profile" }),
    ).toHaveAttribute("href", "/settings/profile");
  });

  it("redirects guests away", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
        }),
      ),
    );
    const router = mount("/settings/profile");
    await waitFor(() => expect(router.state.location.pathname).toBe("/shared"));
  });

  it("prefills, shows the email read-only and saves the trimmed name", async () => {
    serveMe(needsName({ needsDisplayName: false, suggestedName: "Ada L" }));
    const sent = patches();
    mount("/settings/profile");
    const input = await field();
    expect(input.value).toBe("Ada L");
    expect(screen.getByLabelText("Email")).toHaveValue(fixtures.me.user.email);
    expect(screen.getByLabelText("Email")).toHaveAttribute("readonly");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "  Ada Lovelace " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sent).toEqual([
        { displayName: "Ada Lovelace", handle: "ada-lovelace" },
      ]),
    );
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(await screen.findByText("Handle saved")).toBeInTheDocument();
    expect(lastClient.getQueryData<Me>(qk.me)?.displayName).toBe(
      "Ada Lovelace",
    );
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  const HIDDEN = (who: string) =>
    `Others see your ${who} instead of this name, because it looks like an agent's name. Pick a different display name to show it.`;

  it("says others see the email when the name reads as an agent's (#2277)", async () => {
    serveMe(
      needsName({
        needsDisplayName: false,
        displayName: "Ada's agent",
        nameHiddenAs: "email",
      }),
    );
    mount("/settings/profile");
    const input = await field();
    const hint = await screen.findByText(HIDDEN("email"));
    expect(input.getAttribute("aria-describedby")).toContain(hint.id);
  });

  it("says others see the login name when that shows instead (#2277)", async () => {
    serveMe(
      needsName({
        needsDisplayName: false,
        displayName: "Ada's agent",
        nameHiddenAs: "sso",
      }),
    );
    mount("/settings/profile");
    await field();
    expect(await screen.findByText(HIDDEN("login name"))).toBeInTheDocument();
  });

  it("shows no hint when the name passes", async () => {
    serveMe(needsName({ needsDisplayName: false, nameHiddenAs: null }));
    mount("/settings/profile");
    await field();
    expect(screen.queryByText(/looks like an agent/)).toBeNull();
  });

  it("disables Save until the name changes", async () => {
    serveMe(
      needsName({ needsDisplayName: false, displayName: "Ada", handle: "ada" }),
    );
    mount("/settings/profile");
    const input = await field();
    expect(input.value).toBe("Ada");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: " Ada " } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: "Ada B" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("offers a free handle when the typed handle is taken", async () => {
    serveMe(
      needsName({
        needsDisplayName: false,
        displayName: "Ana Ruiz",
        handle: "ana-ruiz",
      }),
    );
    server.use(
      http.get(`*${R.meHandle}`, ({ request }) =>
        HttpResponse.json(
          new URL(request.url).searchParams.get("handle") === "ana"
            ? { available: false, suggestion: "ana-2" }
            : { available: true, suggestion: null },
        ),
      ),
    );
    mount("/settings/profile");
    const input = await screen.findByLabelText("Handle");
    fireEvent.change(input, { target: { value: "ANA" } });
    fireEvent.click(await screen.findByRole("button", { name: "@ana-2" }));
    expect(input).toHaveValue("ana-2");
    expect(await screen.findByText("@ana-2 is available")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Handle saved")).toBeInTheDocument();
  });

  it("shows the server's 400 inline", async () => {
    server.use(
      http.patch(`*${R.me}`, () => HttpResponse.json(INVALID, { status: 400 })),
    );
    mount("/settings/profile");
    fireEvent.change(await field(), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Name contains invalid characters",
    );
  });
});
