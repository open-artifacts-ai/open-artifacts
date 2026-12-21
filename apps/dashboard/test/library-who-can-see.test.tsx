// #3292 S4: Library "Who can see" filter row and column/card labels.
import type { ArtifactSummary } from "@oa/shared";
import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { arts, calls, installHarness, mount, page, server } from "./harness";

installHarness();

beforeEach(() => {
  // Multi-member workspace so Team visibility option is visible in Filter popover.
  server.use(
    http.get(`*${R.meTeammates}`, () =>
      HttpResponse.json({
        members: [{ id: "u-bob", name: "Bob Builder", initials: "BB" }],
      }),
    ),
  );
});

async function openFilterPopover() {
  const trigger = await waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      "[data-library-filter-trigger]",
    );
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  if (!document.querySelector("[data-library-filter-popover]")) {
    fireEvent.click(trigger);
  }
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>(
      "[data-library-filter-popover]",
    );
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
}

const ENG = {
  id: "SpEngNpQrSt2uVwX",
  name: "Engineering",
  kind: "shared" as const,
  publicLinks: true,
};
const PERSONAL = {
  id: fixtures.me.user.id,
  name: "Personal",
  kind: "personal" as const,
  publicLinks: true,
};

const findRow = async (title: string) => {
  const link = await screen.findByRole("link", { name: title });
  const article = link.closest("article");
  if (!article) throw new Error(`no <article> for ${title}`);
  return article;
};

describe("Library: Who can see (#3292 S4)", () => {
  it("filters by visibility from the Filter popover, updates URL/query, and clears cleanly", async () => {
    const reqs = calls("GET");
    const router = mount("/?view=list");

    const openVis = async () =>
      within(await openFilterPopover()).getByRole("group", {
        name: "Visibility",
      });

    const vis = await openVis();
    expect(
      within(vis)
        .getAllByRole("button")
        .map((c) => c.textContent),
    ).toEqual(["Only me", "Shared", "Team", "Public"]);
    for (const btn of within(vis).getAllByRole("button")) {
      expect(btn).toHaveAttribute("aria-pressed", "false");
    }

    // Filter to Only me -> Parser script only
    fireEvent.click(within(vis).getByRole("button", { name: "Only me" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        audience: "only_me",
      }),
    );
    await waitFor(() =>
      expect(
        reqs.some(
          (u) =>
            u.path === R.artifacts && u.search.get("audience") === "only_me",
        ),
      ).toBe(true),
    );
    await screen.findByRole("link", { name: "Parser script" });
    expect(screen.queryByRole("link", { name: "Landing page" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Q4 report" })).toBeNull();

    // Filter to Shared -> Landing page & Shared draft
    fireEvent.click(
      within(await openVis()).getByRole("button", { name: "Shared" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        audience: "shared",
      }),
    );
    await screen.findByRole("link", { name: "Landing page" });
    await screen.findByRole("link", { name: "Shared draft" });
    expect(screen.queryByRole("link", { name: "Parser script" })).toBeNull();

    // Filter to Team -> Meeting notes
    fireEvent.click(
      within(await openVis()).getByRole("button", { name: "Team" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ audience: "team" }),
    );
    await screen.findByRole("link", { name: "Meeting notes" });
    expect(screen.queryByRole("link", { name: "Q4 report" })).toBeNull();

    // Filter to Public -> Q4 report & Team poll
    fireEvent.click(
      within(await openVis()).getByRole("button", { name: "Public" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        audience: "public",
      }),
    );
    await screen.findByRole("link", { name: "Q4 report" });
    expect(screen.queryByRole("link", { name: "Meeting notes" })).toBeNull();

    // Clear all removes audience and restores unfiltered state
    const popClear = await openFilterPopover();
    fireEvent.click(
      within(popClear).getByRole("button", { name: "Clear all" }),
    );
    await waitFor(() =>
      expect(
        (router.state.location.search as Record<string, unknown>).audience,
      ).toBeUndefined(),
    );
    for (const btn of within(await openVis()).getAllByRole("button")) {
      expect(btn).toHaveAttribute("aria-pressed", "false");
    }
    await screen.findByRole("link", { name: "Parser script" });
  });

  it("falls back to 'Anyone in your team with the link' when org name is empty", async () => {
    const base = arts[0] as ArtifactSummary;
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          instance: { ...fixtures.me.instance, name: "" },
        }),
      ),
      http.get(`*${R.artifacts}`, () =>
        page(
          [
            {
              ...base,
              id: "TmFa2b3c4d5e6f7g",
              title: "Team doc",
              visibility: "team",
            },
          ],
          null,
        ),
      ),
    );
    mount("/?view=list");
    const row = await findRow("Team doc");
    expect(
      within(row).getByText("Anyone in your team with the link"),
    ).toBeInTheDocument();
  });

  it("hides the Visibility section for guests", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...fixtures.me,
          user: { ...fixtures.me.user, role: "guest" },
        }),
      ),
    );
    mount("/?view=list");
    await screen.findByRole("heading", { level: 1, name: "Shared with you" });
    const pop = await openFilterPopover();
    expect(within(pop).queryByRole("group", { name: "Visibility" })).toBeNull();
  });

  it("hides the filter bar on Archived", async () => {
    mount("/archived");
    await screen.findByRole("heading", { level: 1, name: "Archived" });
    expect(screen.queryByRole("button", { name: /^Filter\b/ })).toBeNull();
  });

  it.each(["list", "grid"] as const)(
    "shows exact S4 Who can see labels in %s view and column headers in list view",
    async (view) => {
      const base = arts[0] as ArtifactSummary;
      const other = {
        id: "Bc4eFgHjKm5nPqRs",
        name: "Bob Builder",
        email: "bob@example.com",
      };
      const sharerCan = {
        edit: true,
        share: true,
        setVisibility: true,
        delete: true,
        transfer: true,
        move: true,
        dataWrite: true,
        comment: true,
      };
      const viewerCan = {
        edit: true,
        share: false,
        setVisibility: false,
        delete: false,
        transfer: false,
        move: false,
        dataWrite: true,
        comment: true,
      };
      const sample: ArtifactSummary[] = [
        {
          ...base,
          id: "Aa2b3c4d5e6f7g8h",
          title: "Private Solo",
          visibility: "private",
          space: PERSONAL,
          shareCount: 0,
          can: sharerCan,
        },
        {
          ...base,
          id: "Bb2b3c4d5e6f7g8h",
          title: "Private Direct Two",
          visibility: "private",
          space: PERSONAL,
          shareCount: 2,
          can: sharerCan,
        },
        {
          ...base,
          id: "Cc2b3c4d5e6f7g8h",
          title: "Someone Elses Private",
          visibility: "private",
          owner: other,
          access: "editor",
          shareCount: undefined,
          can: viewerCan,
        },
        {
          ...base,
          id: "Dd2b3c4d5e6f7g8h",
          title: "Space Private Plus Direct",
          visibility: "private",
          space: ENG,
          shareCount: 3,
          can: sharerCan,
        },
        {
          ...base,
          id: "Ee2b3c4d5e6f7g8h",
          title: "Org Team Page",
          visibility: "team",
          space: ENG,
        },
        {
          ...base,
          id: "Ff2b3c4d5e6f7g8h",
          title: "Public Launch",
          visibility: "public",
          space: PERSONAL,
        },
      ];
      server.use(http.get(`*${R.artifacts}`, () => page(sample, null)));

      mount(`/?view=${view}`);

      const solo = await findRow("Private Solo");
      expect(within(solo).getByText("Only me")).toBeInTheDocument();

      const direct = await findRow("Private Direct Two");
      expect(within(direct).getByText("Shared with 2")).toBeInTheDocument();
      expect(within(direct).queryByText(/Shared with 2 people/)).toBeNull();

      const incoming = await findRow("Someone Elses Private");
      expect(within(incoming).getByText("Shared")).toBeInTheDocument();

      const inSpace = await findRow("Space Private Plus Direct");
      const badge = inSpace.querySelector("[data-who-can-see]");
      expect(badge).toHaveTextContent("Engineering");
      expect(badge).not.toHaveTextContent("Shared with 3");

      const team = await findRow("Org Team Page");
      expect(
        within(team).getByText("Anyone in Acme Artifacts with the link"),
      ).toBeInTheDocument();

      const pub = await findRow("Public Launch");
      expect(within(pub).getByText("Anyone with the link")).toBeInTheDocument();

      if (view === "list") {
        const header = document.querySelector("[data-library-list-header]");
        expect(header).not.toBeNull();
        expect(header).toHaveTextContent("Name");
        expect(header).toHaveTextContent("Who can see");
        expect(header).toHaveTextContent("Folder");
        expect(header).toHaveTextContent("Changed");
      } else {
        expect(document.querySelector("[data-library-list-header]")).toBeNull();
      }
    },
  );

  it("uses the same Who can see labels on Archived rows", async () => {
    const base = arts[0] as ArtifactSummary;
    server.use(
      http.get(`*${R.artifacts}`, () =>
        page(
          [
            {
              ...base,
              id: "Gg2b3c4d5e6f7g8h",
              title: "Archived Shared Page",
              visibility: "private",
              archived: true,
              shareCount: 4,
            },
          ],
          null,
        ),
      ),
    );
    mount("/archived");
    const row = await findRow("Archived Shared Page");
    expect(within(row).getByText("Shared with 4")).toBeInTheDocument();
  });

  it("combines audience filter with format and ignores invalid audience URL param", async () => {
    const reqs = calls("GET");
    const router = mount("/?audience=bogus&format=markdown&view=list");
    const pop = await openFilterPopover();
    const vis = within(pop).getByRole("group", { name: "Visibility" });
    for (const btn of within(vis).getAllByRole("button")) {
      expect(btn).toHaveAttribute("aria-pressed", "false");
    }
    expect(reqs.some((u) => u.search.get("audience") === "bogus")).toBe(false);
    fireEvent.click(within(vis).getByRole("button", { name: "Public" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        format: "markdown",
        audience: "public",
      }),
    );
    await waitFor(() =>
      expect(
        reqs.some(
          (u) =>
            u.path === R.artifacts &&
            u.search.get("format") === "markdown" &&
            u.search.get("audience") === "public",
        ),
      ).toBe(true),
    );
  });
});
