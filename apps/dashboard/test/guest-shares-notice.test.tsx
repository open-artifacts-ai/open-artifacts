// Parity 2 (A6, Manager's ruling): on Access-only installs, each member's
// one-time notice of guest editor shares on their own artifacts, and the org
// owner's install-wide summary with Transfer for guests who own artifacts.
import { R } from "@oa/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import {
  calls,
  findVisibleToast,
  installHarness,
  mountHosted,
} from "./harness";

installHarness();

const SHARES = "Your shares that are view-only";
const OWNERS = "Guests who own artifacts";
const shares = () => screen.findByRole("list", { name: SHARES });

const withGuestsReadOnly = (
  over?: (m: import("@oa/shared").Me) => import("@oa/shared").Me,
) => {
  return (m: import("@oa/shared").Me) => {
    const base = {
      ...m,
      instance: {
        ...m.instance,
        features: [
          ...new Set([
            ...(m.instance.features ?? []),
            "guests_read_only" as const,
          ]),
        ],
      },
    };
    return over ? over(base) : base;
  };
};

it("self-hosted without guests_read_only never shows the guest view-only banner", async () => {
  mountHosted("/", { selfHosted: true, guestShares: 2, guestOwners: 1 });
  await screen.findAllByText("Landing page");
  expect(screen.queryByRole("list", { name: SHARES })).toBeNull();
  expect(screen.queryByRole("list", { name: OWNERS })).toBeNull();
  expect(screen.queryByText("Guests can only view")).toBeNull();
});

it("a member sees each changed share on their artifacts, linked", async () => {
  mountHosted("/", { selfHosted: true, guestShares: 2 }, withGuestsReadOnly());
  const items = within(await shares()).getAllByRole("listitem");
  expect(items).toHaveLength(2);
  expect(items[0]).toHaveTextContent("Landing page · guest");
  expect(
    within(items[0] as HTMLElement).getByRole("link", { name: "Landing page" }),
  ).toHaveAttribute("href", expect.stringMatching(/^\/a\//));
  expect(screen.queryByText(/Plus others not listed/)).toBeNull();
});

it("the notices' copy", async () => {
  mountHosted(
    "/",
    { selfHosted: true, guestShares: 2, guestOwners: 1 },
    withGuestsReadOnly(),
  );
  await shares();
  for (const text of [
    "Guests can only view",
    "Guests have view-only access to these artifacts of yours, even if you chose Editor. To let someone edit, ask an admin to make them a member.",
    "Guests can only view, everywhere on this instance",
    "2 guest shares set to edit access, on 1 person's artifacts, work as view-only. People who can manage those artifacts see their own list.",
    "These guests own artifacts they can't edit. You can move them to a member.",
  ])
    expect(screen.getByText(text)).toBeVisible();
});

it.each([
  [
    1,
    1,
    "1 guest share set to edit access, on 1 person's artifacts, works as view-only. People who can manage those artifacts see their own list.",
  ],
  [
    2,
    1,
    "2 guest shares set to edit access, on 1 person's artifacts, work as view-only. People who can manage those artifacts see their own list.",
  ],
  [
    3,
    2,
    "3 guest shares set to edit access, on 2 people's artifacts, work as view-only. People who can manage those artifacts see their own list.",
  ],
])(
  "the summary's counts agree on their own: %i shares, %i people",
  async (shares_, owners, text) => {
    mountHosted(
      "/",
      { selfHosted: true, guestShares: 1 },
      withGuestsReadOnly((m) => ({
        ...m,
        notices: {
          ...m.notices,
          guestSummary: {
            shares: shares_,
            owners,
            guestOwners: [],
            more: false,
          },
        },
      })),
    );
    expect(await screen.findByText(text)).toBeVisible();
  },
);

it("a released address never shows, in either notice", async () => {
  const gone = "removed+Xy12@invalid";
  mountHosted(
    "/",
    { selfHosted: true, guestShares: 1 },
    withGuestsReadOnly((m) => ({
      ...m,
      notices: {
        guestShares: {
          items: [
            {
              artifactId: "a1",
              title: "Plan",
              guestEmail: gone,
              role: "editor",
            },
          ],
          more: false,
        },
        guestSummary: {
          shares: 1,
          owners: 1,
          guestOwners: [
            { userId: "u1", email: gone, artifacts: 1, status: "active" },
          ],
          more: false,
        },
      },
    })),
  );
  await shares();
  expect(
    screen.getByRole("button", {
      name: "Transfer a former member's artifacts",
    }),
  ).toBeTruthy();
  expect(screen.getAllByText(/Former member/)).toHaveLength(2);
  expect(document.body).not.toHaveTextContent("@invalid");
});

it("Got it dismisses guest_shares only", async () => {
  const seen = calls("POST");
  mountHosted("/", { selfHosted: true, guestShares: 1 }, withGuestsReadOnly());
  await shares();
  const summary = await screen.findByText(
    "Guests can only view, everywhere on this instance",
  );
  const own = (await shares()).closest("[data-slot=alert]") as HTMLElement;
  fireEvent.click(within(own).getByRole("button", { name: "Got it" }));
  await waitFor(() =>
    expect(screen.queryByRole("list", { name: SHARES })).toBeNull(),
  );
  expect(summary).toBeVisible();
  expect(seen.map((c) => c.path)).toContain(R.noticeDismiss("guest_shares"));
  expect(seen.map((c) => c.path)).not.toContain(
    R.noticeDismiss("guest_summary"),
  );
});

it("a failed dismiss toasts and the notice comes back", async () => {
  mountHosted("/", { selfHosted: true, guestShares: 1 }, withGuestsReadOnly(), [
    http.post(`*${R.noticeDismiss("guest_shares")}`, () =>
      HttpResponse.json(
        { error: { code: "internal", message: "Dismiss failed" } },
        { status: 500 },
      ),
    ),
  ]);
  const own = (await shares()).closest("[data-slot=alert]") as HTMLElement;
  fireEvent.click(within(own).getByRole("button", { name: "Got it" }));
  await findVisibleToast("Dismiss failed");
  expect(await shares()).toBeVisible();
});

it("more than 50 says there are others", async () => {
  mountHosted("/", { selfHosted: true, guestShares: 51 }, withGuestsReadOnly());
  expect(within(await shares()).getAllByRole("listitem")).toHaveLength(50);
  expect(
    screen.getByText(
      "Plus others not listed here. Check Share on your artifacts.",
    ),
  ).toBeVisible();
});

it("the owner's summary: counts, and Transfer for a guest who owns artifacts", async () => {
  const seen = calls("POST");
  mountHosted(
    "/",
    { selfHosted: true, guestShares: 2, guestOwners: 1 },
    withGuestsReadOnly(),
  );
  expect(
    await screen.findByText(
      "2 guest shares set to edit access, on 1 person's artifacts, work as view-only. People who can manage those artifacts see their own list.",
    ),
  ).toBeVisible();
  const owners = await screen.findByRole("list", { name: OWNERS });
  expect(owners).toHaveTextContent("owner1@outside.example · 1 artifact");
  fireEvent.click(
    within(owners).getByRole("button", {
      name: "Transfer owner1@outside.example's artifacts",
    }),
  );
  const d = await screen.findByRole("dialog", {
    name: "Transfer owner1@outside.example's 1 artifact",
  });
  // An Access-only install's default: spaces off, so only a person.
  expect(
    within(d).queryByRole("radio", { name: /To a shared folder/ }),
  ).toBeNull();
  fireEvent.click(within(d).getByRole("combobox", { name: "Give them to" }));
  fireEvent.click(await screen.findByRole("option", { name: "Bob Builder" }));
  expect(
    await within(d).findByText(
      "You won't see titles or contents. Bob Builder becomes the owner, owner1@outside.example loses access, and people they shared with keep theirs.",
    ),
  ).toBeVisible();
  fireEvent.click(within(d).getByRole("button", { name: "Transfer 1" }));
  await waitFor(() =>
    expect(
      seen.find((c) => c.path === R.memberTransfer("Go0001AbCdEfGhIj"))?.body,
    ).toEqual({ to: { kind: "user", userId: "Bc4eFgHjKm5nPqRs" } }),
  );
});

it("direct login (not Access-only) and hosted: no notices", async () => {
  mountHosted("/", { selfHosted: true, mode: "direct", guestShares: 2 });
  await screen.findAllByText("Landing page");
  expect(screen.queryByRole("list", { name: SHARES })).toBeNull();
  expect(screen.queryByText(/everywhere on this instance/)).toBeNull();
});

it("hosted: no notices", async () => {
  mountHosted("/", { guestShares: 2, guestOwners: 1 });
  await screen.findAllByText("Landing page");
  expect(screen.queryByRole("list", { name: SHARES })).toBeNull();
  expect(screen.queryByRole("list", { name: OWNERS })).toBeNull();
});
