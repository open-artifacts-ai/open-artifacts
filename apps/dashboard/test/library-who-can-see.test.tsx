// #3292 S4: Library "Who can see" filter row and column/card labels.
import type { ArtifactSummary } from "@oa/shared";
import { R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";
import { arts, calls, installHarness, mount, page, server } from "./harness";

installHarness();

// The "Who can see" radiogroup is the legacy Library header (kill-switch:
// library.header_v2 off); v2's Visibility filter is in library-header-v2.test.tsx.
const legacyMe = {
  ...fixtures.me,
  flags: { ...fixtures.me.flags, "library.header_v2": false },
};
beforeEach(() => {
  server.use(http.get(`*${R.me}`, () => HttpResponse.json(legacyMe)));
});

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
  it("renders the filter chips row on Library, updates URL/query, and clears cleanly", async () => {
    const reqs = calls("GET");
    const router = mount("/?view=list");

    const group = await screen.findByRole("radiogroup", {
      name: "Who can see",
    });
    const chips = within(group).getAllByRole("radio");
    expect(chips.map((c) => c.textContent)).toEqual([
      "All",
      "Only me",
      "Shared with people",
      "Anyone in Acme Artifacts",
      "Public",
    ]);
    expect(within(group).getByRole("radio", { name: "All" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    // Must not collide with Waiting on's "All" button (#3468 / library-asks.test.tsx)
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    // Filter to Only me -> Parser script only
    fireEvent.click(within(group).getByRole("radio", { name: "Only me" }));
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

    // Filter to Shared with people -> Landing page & Shared draft
    fireEvent.click(
      within(group).getByRole("radio", { name: "Shared with people" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        audience: "shared",
      }),
    );
    await screen.findByRole("link", { name: "Landing page" });
    await screen.findByRole("link", { name: "Shared draft" });
    expect(screen.queryByRole("link", { name: "Parser script" })).toBeNull();

    // Filter to Anyone in Acme Artifacts -> Meeting notes
    fireEvent.click(
      within(group).getByRole("radio", { name: "Anyone in Acme Artifacts" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ audience: "team" }),
    );
    await screen.findByRole("link", { name: "Meeting notes" });
    expect(screen.queryByRole("link", { name: "Q4 report" })).toBeNull();

    // Filter to Public -> Q4 report & Team poll
    fireEvent.click(within(group).getByRole("radio", { name: "Public" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        audience: "public",
      }),
    );
    await screen.findByRole("link", { name: "Q4 report" });
    expect(screen.queryByRole("link", { name: "Meeting notes" })).toBeNull();

    // Clear filters removes audience and restores All
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() =>
      expect(
        (router.state.location.search as Record<string, unknown>).audience,
      ).toBeUndefined(),
    );
    expect(within(group).getByRole("radio", { name: "All" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await screen.findByRole("link", { name: "Parser script" });
  });

  it("falls back to 'Anyone in your team' when org name is empty", async () => {
    const base = arts[0] as ArtifactSummary;
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...legacyMe,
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
    const group = await screen.findByRole("radiogroup", {
      name: "Who can see",
    });
    expect(
      within(group).getByRole("radio", { name: "Anyone in your team" }),
    ).toBeInTheDocument();
    const row = await findRow("Team doc");
    expect(
      within(row).getByText("Anyone in your team with the link"),
    ).toBeInTheDocument();
  });

  it("hides the filter chips row for guests", async () => {
    server.use(
      http.get(`*${R.me}`, () =>
        HttpResponse.json({
          ...legacyMe,
          user: { ...fixtures.me.user, role: "guest" },
        }),
      ),
    );
    mount("/?view=list");
    await screen.findByRole("heading", { level: 1, name: "Shared with you" });
    expect(
      screen.queryByRole("radiogroup", { name: "Who can see" }),
    ).toBeNull();
  });

  it("hides the filter chips row on Archived", async () => {
    mount("/archived");
    await screen.findByRole("heading", { level: 1, name: "Archived" });
    expect(
      screen.queryByRole("radiogroup", { name: "Who can see" }),
    ).toBeNull();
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
    const group = await screen.findByRole("radiogroup", {
      name: "Who can see",
    });
    expect(within(group).getByRole("radio", { name: "All" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(reqs.some((u) => u.search.get("audience") === "bogus")).toBe(false);
    fireEvent.click(within(group).getByRole("radio", { name: "Public" }));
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
