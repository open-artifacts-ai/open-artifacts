import { DEFAULT_RUNTIME_FLAGS, type Me, R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import { calls, installHarness, mount, server } from "./harness";

installHarness();

const ENG = "SpEngNpQrSt2uVwX";
const RFC = "FldSpaceRfcs0005";

function paid(
  path: string,
  change: (m: Me) => Me = (m) => m,
  overrides: HttpHandler[] = [],
) {
  const handlers = createHandlers({
    hosted: true,
    flags: { ...DEFAULT_RUNTIME_FLAGS, "folders.enabled": true },
  });
  server.use(
    ...overrides,
    http.get(`*${R.me}`, async ({ request }) => {
      const response = await getResponse(handlers, request);
      const m = (await response?.json()) as Me;
      return HttpResponse.json(
        change({
          ...m,
          instance: {
            ...m.instance,
            plan: "paid",
            hosted: true,
            features: ["spaces"],
          },
        }),
      );
    }),
    ...handlers,
  );
  return mount(path);
}
const shared = async () =>
  within(await screen.findByRole("navigation", { name: "Shared folders" }));

it.each(["admin", "owner", "member"] as const)(
  "paid %s without shared folders sees only the personal tree",
  async (role) => {
    paid("/", (m) => ({ ...m, user: { ...m.user, role }, spaces: [] }));
    const mine = within(
      await screen.findByRole("navigation", { name: "My Artifacts" }),
    );
    await mine.findByRole("link", { name: "Q4 Launch" });
    expect(
      screen.queryByRole("navigation", { name: "Shared folders" }),
    ).toBeNull();
    expect(
      screen.queryByText(/No spaces yet|Set up spaces|Team folders/i),
    ).toBeNull();
  },
);

it("deduplicates by ID alone, keeps the personal tree separate and scopes expansion without navigating", async () => {
  const requests = calls("GET");
  const router = paid("/", (m) => {
    const roots = (m.spaces ?? []).map((s) => ({
      ...s,
      name: "Research Notes",
    }));
    return { ...m, spaces: [...roots, ...roots] };
  });
  const nav = await shared();
  const links = nav.getAllByRole("link", { name: "Research Notes" });
  expect(links).toHaveLength(2);
  expect(links[0]).toHaveAttribute("href", `/?space=${ENG}`);
  expect(links[1]).toHaveAttribute("href", "/?space=SpExcNpQrSt3uVwX");
  const mine = within(screen.getByRole("navigation", { name: "My Artifacts" }));
  expect(
    await mine.findByRole("link", { name: "Research Notes" }),
  ).toHaveAttribute("href", "/f/FldResearch00003");
  const expand = await nav.findByRole("button", {
    name: "Expand Research Notes",
  });
  fireEvent.click(expand);
  expect(nav.getByRole("link", { name: "RFCs" })).toHaveAttribute(
    "href",
    `/f/${RFC}`,
  );
  expect(mine.queryByText("RFCs")).toBeNull();
  expect(router.state.location.search).toEqual({});
  fireEvent.click(links[0]);
  await screen.findByRole("link", { name: "Meeting notes" });
  expect(links[0]).toHaveAttribute("aria-current", "page");
  expect(links[1]).not.toHaveAttribute("aria-current");
  expect(
    requests.some(
      (r) =>
        r.path === R.artifacts &&
        r.search.get("spaceId") === ENG &&
        r.search.get("unfiled") === "true",
    ),
  ).toBe(true);
});

it("deep links reveal the active shared child and its root breadcrumb", async () => {
  paid(`/f/${RFC}`);
  const nav = await shared();
  expect(await nav.findByRole("link", { name: "RFCs" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  const crumbs = within(
    await screen.findByRole("navigation", { name: "Breadcrumb" }),
  );
  expect(crumbs.getByRole("link", { name: "Engineering" })).toHaveAttribute(
    "href",
    `/?space=${ENG}`,
  );
  expect(crumbs.getByRole("link", { name: "Shared folders" })).toHaveAttribute(
    "href",
    "/",
  );
});

it("a viewer with only a sealed folder gets neither a chevron nor creation controls", async () => {
  paid("/?space=SpExcNpQrSt3uVwX", undefined, [
    http.get(`*${R.folders}`, () =>
      HttpResponse.json({
        items: [
          {
            id: RFC,
            name: "Hidden memory",
            kind: "sealed",
            depth: 1,
            parentId: null,
            spaceId: "SpExcNpQrSt3uVwX",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            deletedAt: null,
          },
        ],
        nextCursor: null,
      }),
    ),
  ]);
  const nav = await shared();
  await screen.findByText("View only");
  await waitFor(() => expect(nav.queryByRole("status")).toBeNull());
  expect(nav.queryByRole("button", { name: "Expand Exec" })).toBeNull();
  expect(screen.queryByText("Hidden memory")).toBeNull();
  expect(
    screen.queryByRole("button", { name: /New folder|Upload files/ }),
  ).toBeNull();
});

it("retired settings drops the old selection and returns to Library", async () => {
  const router = paid(`/settings/spaces?space=${ENG}`);
  await screen.findByRole("heading", { level: 1, name: "Library" });
  expect(router.state.location.href).toBe("/");
  expect(screen.queryByText("Spaces")).toBeNull();
});
