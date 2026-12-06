import {
  type Me,
  R,
  SIGN_IN_PAGE,
  type SignInMethod,
  type SignInMethodProvider,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { SignInMethodsCard } from "../src/settings/SignInMethods";
import {
  calls,
  findVisibleToast,
  installHarness,
  lastRedirect,
  mount,
  server,
  wrapper,
} from "./harness";

installHarness();

const serveMe = (over: Partial<Me> = {}) =>
  server.use(
    http.get(`*${R.me}`, () => HttpResponse.json({ ...fixtures.me, ...over })),
  );

const serveMethods = (methods: SignInMethod[]) =>
  server.use(
    http.get(`*${R.meSignInMethods}`, () => HttpResponse.json({ methods })),
  );

const ALL_METHODS: SignInMethod[] = [
  {
    provider: "google",
    linkedAt: "2026-10-01T12:00:00.000Z",
    current: true,
    usable: true,
    removable: true,
  },
  {
    provider: "microsoft",
    linkedAt: "2026-10-05T08:30:00.000Z",
    current: false,
    usable: true,
    removable: true,
  },
  {
    provider: "github",
    linkedAt: "2026-10-10T15:45:00.000Z",
    current: false,
    usable: true,
    removable: true,
  },
  {
    provider: "apple",
    linkedAt: "2026-10-12T09:00:00.000Z",
    current: false,
    usable: false,
    removable: true,
  },
  {
    provider: "access",
    linkedAt: null,
    current: false,
    usable: true,
    removable: false,
  },
  {
    provider: "email",
    linkedAt: null,
    current: false,
    usable: true,
    removable: false,
  },
];

describe("Settings → Profile → Sign-in methods", () => {
  it("lists every linked method with provider details, badges, and Remove actions", async () => {
    serveMethods(ALL_METHODS);
    mount("/settings/profile");

    const list = await screen.findByRole("list", {
      name: "Linked sign-in methods",
    });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(6);

    // Google: current session, linked date, removable
    expect(within(items[0]).getByText("Google")).toBeInTheDocument();
    expect(within(items[0]).getByText("Current session")).toBeInTheDocument();
    expect(within(items[0]).getByText(/Oct 1, 2026/)).toBeInTheDocument();
    expect(
      within(items[0]).getByRole("button", { name: "Remove Google" }),
    ).toBeEnabled();

    // Microsoft & GitHub
    expect(within(items[1]).getByText("Microsoft")).toBeInTheDocument();
    expect(within(items[2]).getByText("GitHub")).toBeInTheDocument();

    // Apple: unusable badge, still removable
    expect(within(items[3]).getByText("Apple")).toBeInTheDocument();
    expect(within(items[3]).getByText("Unavailable")).toBeInTheDocument();
    expect(
      within(items[3]).getByRole("button", { name: "Remove Apple" }),
    ).toBeEnabled();

    // Access & Email: non-removable, no Remove button
    expect(within(items[4]).getByText("Cloudflare Access")).toBeInTheDocument();
    expect(
      within(items[4]).getByText(/Managed by Cloudflare Access/),
    ).toBeInTheDocument();
    expect(within(items[4]).queryByRole("button")).toBeNull();

    expect(within(items[5]).getByText("Email code")).toBeInTheDocument();
    expect(within(items[5]).getByText(/Sent on demand/)).toBeInTheDocument();
    expect(within(items[5]).queryByRole("button")).toBeNull();
  });

  it("shows organization-managed label and no Remove button for directory-bound Google", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-09-15T10:00:00.000Z",
        current: true,
        usable: true,
        removable: false,
      },
      {
        provider: "email",
        linkedAt: null,
        current: false,
        usable: true,
        removable: false,
      },
    ]);
    mount("/settings/profile");

    const list = await screen.findByRole("list", {
      name: "Linked sign-in methods",
    });
    expect(
      within(list).getByText(/Managed by your organization/),
    ).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /Remove/i })).toBeNull();
  });

  it("removes a non-last method after confirmation and refreshes the list", async () => {
    let methods: SignInMethod[] = [
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "github",
        linkedAt: "2026-10-10T15:45:00.000Z",
        current: false,
        usable: true,
        removable: true,
      },
    ];
    server.use(
      http.get(`*${R.meSignInMethods}`, () => HttpResponse.json({ methods })),
      http.delete("*/api/v1/me/sign-in-methods/:provider", ({ params }) => {
        const provider = String(params.provider) as SignInMethodProvider;
        methods = methods.filter((m) => m.provider !== provider);
        return HttpResponse.json({ signedOut: false });
      }),
    );
    const deletes = calls("DELETE");
    mount("/settings/profile");

    const removeGithub = await screen.findByRole("button", {
      name: "Remove GitHub",
    });
    fireEvent.click(removeGithub);

    // Cancel first — no DELETE issued.
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(deletes).toHaveLength(0);

    // Reopen and confirm.
    fireEvent.click(removeGithub);
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    expect(
      within(confirmDialog).getByText(/redirected to sign in again/i),
    ).toBeInTheDocument();
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Remove" }),
    );

    await waitFor(() =>
      expect(deletes.map((d) => d.path)).toEqual([R.meSignInMethod("github")]),
    );
    await findVisibleToast("GitHub sign-in removed");
    await waitFor(() => expect(screen.queryByText("GitHub")).toBeNull());
  });

  it("redirects to /sign-in when DELETE answers signedOut: true", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "email",
        linkedAt: null,
        current: false,
        usable: true,
        removable: false,
      },
    ]);
    server.use(
      http.delete(`*${R.meSignInMethod("google")}`, () =>
        HttpResponse.json({ signedOut: true }),
      ),
    );
    mount("/settings/profile");

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Google" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove Google sign-in?",
    });
    expect(
      within(dialog).getByText(/redirected to sign in again/i),
    ).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() =>
      expect(lastRedirect).toHaveBeenCalledWith(SIGN_IN_PAGE),
    );
  });

  it("disables Remove on the last usable method with a clear explanation", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "github",
        linkedAt: "2026-10-10T15:45:00.000Z",
        current: false,
        usable: false,
        removable: true,
      },
    ]);
    mount("/settings/profile");

    // Google is the only usable method -> disabled with explanation.
    const removeGoogle = await screen.findByRole("button", {
      name: "Remove Google",
    });
    expect(removeGoogle).toBeDisabled();
    const note = screen.getByText(
      "Your only active sign-in method. Add another way in before removing it.",
    );
    expect(removeGoogle.getAttribute("aria-describedby")).toBe(note.id);

    // GitHub is unavailable, and Google remains usable -> GitHub IS removable.
    expect(screen.getByRole("button", { name: "Remove GitHub" })).toBeEnabled();
  });

  it("handles 409 last_method from the server cleanly", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "email",
        linkedAt: null,
        current: false,
        usable: true,
        removable: false,
      },
    ]);
    server.use(
      http.delete(`*${R.meSignInMethod("google")}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "conflict",
              message: "You cannot remove your only sign-in method",
              details: { reason: "last_method" },
            },
          },
          { status: 409 },
        ),
      ),
    );
    mount("/settings/profile");

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove Google" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove Google sign-in?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "You cannot remove your only active sign-in method.",
    );
  });

  it("surfaces a same-origin reauthUrl step-up link on reauth_required (401 or 403)", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "github",
        linkedAt: "2026-10-10T15:45:00.000Z",
        current: false,
        usable: true,
        removable: true,
      },
    ]);
    server.use(
      http.delete(`*${R.meSignInMethod("github")}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "reauth_required",
              message: "Confirm it's you: log in again",
              details: {
                reauthUrl: "/auth/google?reauth=1&next=%2Fsettings%2Fsecurity",
              },
            },
          },
          { status: 403 },
        ),
      ),
    );
    mount("/settings/profile");

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove GitHub" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Confirm it's you to continue");
    const link = within(notice).getByRole("link", { name: "Sign in again" });
    expect(link).toHaveAttribute(
      "href",
      `${location.origin}/auth/google?reauth=1&next=%2Fsettings%2Fsecurity`,
    );
  });

  it("rejects cross-origin reauthUrl and falls back without an unsafe link", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "github",
        linkedAt: "2026-10-10T15:45:00.000Z",
        current: false,
        usable: true,
        removable: true,
      },
    ]);
    server.use(
      http.delete(`*${R.meSignInMethod("github")}`, () =>
        HttpResponse.json(
          {
            error: {
              code: "reauth_required",
              message: "Confirm it's you: log in again",
              details: { reauthUrl: "https://evil.example/steal" },
            },
          },
          { status: 401 },
        ),
      ),
    );
    mount("/settings/profile");

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove GitHub" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Sign out and sign back in");
    expect(within(notice).queryByRole("link")).toBeNull();
  });

  it("shows an error notice with Retry when loading fails and recovers on retry", async () => {
    let fail = true;
    server.use(
      http.get(`*${R.meSignInMethods}`, () => {
        if (fail) {
          return HttpResponse.json(
            { error: { code: "bad_request", message: "boom" } },
            { status: 400 },
          );
        }
        return HttpResponse.json({
          methods: [
            {
              provider: "google",
              linkedAt: "2026-10-01T12:00:00.000Z",
              current: true,
              usable: true,
              removable: true,
            },
          ],
        });
      }),
    );
    mount("/settings/profile");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load sign-in methods");
    fail = false;
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("list", { name: "Linked sign-in methods" }),
    ).toBeInTheDocument();
  });

  it("sends only one DELETE on a same-tick double click of Remove", async () => {
    serveMethods([
      {
        provider: "google",
        linkedAt: "2026-10-01T12:00:00.000Z",
        current: true,
        usable: true,
        removable: true,
      },
      {
        provider: "github",
        linkedAt: "2026-10-10T15:45:00.000Z",
        current: false,
        usable: true,
        removable: true,
      },
    ]);
    server.use(
      http.delete(`*${R.meSignInMethod("github")}`, () =>
        HttpResponse.json({ signedOut: false }),
      ),
    );
    const deletes = calls("DELETE");
    mount("/settings/profile");

    fireEvent.click(
      await screen.findByRole("button", { name: "Remove GitHub" }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    const confirm = within(dialog).getByRole("button", { name: "Remove" });
    act(() => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });

    await findVisibleToast("GitHub sign-in removed");
    expect(
      deletes.filter((d) => d.path === R.meSignInMethod("github")),
    ).toHaveLength(1);
  });

  it("allows a plan-capped (frozen) user to remove a non-last method", async () => {
    serveMe({
      auth: {
        method: "google",
        readOnly: true,
        cap: "plan",
        expiresAt: null,
      },
    });
    serveMethods(ALL_METHODS);
    server.use(
      http.delete(`*${R.meSignInMethod("github")}`, () =>
        HttpResponse.json({ signedOut: true }),
      ),
    );
    const deletes = calls("DELETE");
    mount("/settings/profile");

    const removeGithub = await screen.findByRole("button", {
      name: "Remove GitHub",
    });
    expect(removeGithub).toBeEnabled();
    fireEvent.click(removeGithub);
    const dialog = await screen.findByRole("alertdialog", {
      name: "Remove GitHub sign-in?",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() =>
      expect(deletes.map((d) => d.path)).toEqual([R.meSignInMethod("github")]),
    );
    await waitFor(() =>
      expect(lastRedirect).toHaveBeenCalledWith(SIGN_IN_PAGE),
    );
  });

  it("renders nothing and makes no API request for a guest user", () => {
    const gets = calls("GET");
    const guestMe: Me = {
      ...fixtures.me,
      user: { ...fixtures.me.user, role: "guest" },
    };
    const { container } = render(<SignInMethodsCard me={guestMe} />, {
      wrapper,
    });
    expect(container).toBeEmptyDOMElement();
    expect(gets.filter((c) => c.path === R.meSignInMethods)).toHaveLength(0);
  });
});
