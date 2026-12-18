// A query error never reads as "no results": each list says it couldn't load,
// with Retry, instead of an empty list or "No matching …".
import { R, SETTINGS_DIRECTORY_FLAG, viewerPath } from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { makeQueryClient } from "../src/api/queryClient";
import { GroupPicker } from "../src/settings/GroupPicker";
import { installHarness, mount, mountHosted, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

// Radix Select needs these in jsdom.
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};

const notFound = (path: string) =>
  http.get(`*${path}`, () =>
    HttpResponse.json(
      { error: { code: "not_found", message: "Not found" } },
      { status: 404 },
    ),
  );
const region = (name: string) => screen.findByRole("region", { name });

// -- Part 2: GroupPicker

it("GroupPicker: a failed search says so, not No matching groups", async () => {
  server.use(notFound(R.directoryGroups));
  render(
    <QueryClientProvider client={makeQueryClient()}>
      <GroupPicker label="Add a group" onPick={() => {}} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole("combobox", { name: "Add a group" }), {
    target: { value: "eng" },
  });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Couldn't search groups.");
  expect(within(alert).getByRole("button", { name: "Retry" })).toBeVisible();
  expect(screen.queryByText("No matching groups.")).toBeNull();
});

// -- Part 3: the sweep

it("Restricted groups: a failed list says so", async () => {
  mountHosted(
    "/settings/directory",
    true,
    (m) => ({ ...m, flags: { ...m.flags, [SETTINGS_DIRECTORY_FLAG]: true } }),
    [notFound(R.restrictedGroups)],
  );
  const card = await region("Restricted groups");
  expect(await within(card).findByRole("alert")).toHaveTextContent(
    "Couldn't load restricted groups.",
  );
});

it("Share: failed shares say so, not only the owner", async () => {
  const OWNED = (
    fixtures.artifacts.find((a) => a.title === "Landing page") as {
      id: string;
    }
  ).id;
  server.use(notFound(R.shares(OWNED)));
  mount(`${viewerPath(OWNED)}?panel=open&tab=share`);
  expect(
    await screen.findByText("Couldn't load who it's shared with."),
  ).toBeVisible();
});

const CAROL = "Cr7tNpQrSt8uVwXy";
const openTransfer = async () => {
  const card = await region("Departed");
  const row = (await within(card).findByText("Carol Departed")).closest(
    "li",
  ) as HTMLElement;
  // "Transfer all to me" is the button; choosing someone is in the menu (parity 1).
  fireEvent.pointerDown(
    within(row).getByRole("button", { name: "More for Carol Departed" }),
    { button: 0, pointerType: "mouse" },
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Transfer to someone else…" }),
  );
  return screen.findByRole("dialog");
};

it("Transfer: failed spaces say so, not an empty picker", async () => {
  mountHosted("/settings/members", true, undefined, [notFound(R.spaces)]);
  const d = await openTransfer();
  fireEvent.click(within(d).getByRole("radio", { name: /To a shared folder/ }));
  expect(await within(d).findByRole("alert")).toHaveTextContent(
    "Couldn't load shared folders.",
  );
  expect(
    within(d).queryByRole("combobox", { name: "Shared folder" }),
  ).toBeNull();
});

it("Transfer: failed people say so, not an empty picker", async () => {
  // Only the unfiltered list fails: the Departed card still loads.
  mountHosted("/settings/members", true, undefined, [
    http.get(`*${R.members}`, ({ request }) =>
      new URL(request.url).searchParams.has("status")
        ? undefined
        : HttpResponse.json(
            { error: { code: "not_found", message: "Not found" } },
            { status: 404 },
          ),
    ),
    http.get(`*${R.memberTransfer(CAROL)}`, () =>
      HttpResponse.json({ live: 2, deleted: 0 }),
    ),
  ]);
  const d = await openTransfer();
  expect(await within(d).findByRole("alert")).toHaveTextContent(
    "Couldn't load people.",
  );
  expect(
    within(d).queryByRole("combobox", { name: "Give them to" }),
  ).toBeNull();
});

// -- Part 4: Transfer loads every shared space

it("Transfer: the space picker offers spaces past the first page", async () => {
  // Page one is the mock's shared spaces; page two adds Zeta.
  const mocks = createHandlers({ hosted: true });
  mountHosted("/settings/members", true, undefined, [
    http.get(`*${R.spaces}`, async ({ request }) => {
      const url = new URL(request.url);
      const cursor = url.searchParams.get("cursor");
      url.searchParams.delete("cursor");
      const res = await getResponse(
        mocks,
        new Request(url, { headers: request.headers }),
      );
      const first = (await res?.json()) as {
        items: Record<string, unknown>[];
      };
      return cursor
        ? HttpResponse.json({
            items: [
              { ...first.items[0], id: "SpZetNpQrSt9uVwX", name: "Zeta" },
            ],
            nextCursor: null,
          })
        : HttpResponse.json({ items: first.items, nextCursor: "p2" });
    }),
  ]);
  const d = await openTransfer();
  fireEvent.click(within(d).getByRole("radio", { name: /To a shared folder/ }));
  fireEvent.click(
    await within(d).findByRole("combobox", { name: "Shared folder" }),
  );
  expect(await screen.findByRole("option", { name: "Zeta" })).toBeVisible();
});
