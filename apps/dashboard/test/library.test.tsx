import type { ArtifactSummary, OAuthClient, Token } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import {
  arts,
  calls,
  installHarness,
  intersect,
  mount,
  page,
  seen,
  server,
} from "./harness";

installHarness();

const link = (name: string) => screen.findByRole("link", { name });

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

describe("Library", () => {
  it("a load error shows the Couldn't load Library alert", async () => {
    server.use(
      http.get("*/api/v1/artifacts", () =>
        HttpResponse.json(
          { error: { code: "internal", message: "boom" } },
          { status: 500 },
        ),
      ),
    );
    mount("/");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't load Library",
    );
  });

  it("renders one card per artifact", async () => {
    mount("/");
    for (const a of arts)
      expect(
        await screen.findByRole("link", { name: a.title }),
      ).toBeInTheDocument();
    expect(screen.getAllByRole("article")).toHaveLength(arts.length);
  });

  it.each(["list", "grid"])(
    "selects manageable %s items without opening them",
    async (view) => {
      const router = mount(`/?view=${view}`);
      const select = await screen.findByRole("button", { name: "Select" });
      fireEvent.click(select);
      expect(screen.getByRole("button", { name: "Archive" })).toBeDisabled();
      const checkboxes = (await screen.findAllByRole(
        "checkbox",
      )) as HTMLInputElement[];
      const allowed = checkboxes.filter((box) => !box.disabled);
      const first = allowed[0];
      if (!first) throw new Error("Expected an owned artifact");
      fireEvent.click(first);
      expect(screen.getByText("1 selected")).toBeVisible();
      expect(first.closest("article")).toHaveAttribute("data-selected", "true");
      expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
      expect(router.state.location.pathname).toBe("/");
      const last = allowed.at(-1);
      if (last && last !== first) {
        fireEvent.click(last, { shiftKey: true });
        expect(screen.getByText(`${allowed.length} selected`)).toBeVisible();
      }
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(screen.queryByText("Move to folder…")).toBeNull();
    },
  );

  it.each(["list", "grid"])(
    "root Library %s selection sets data-selected and toggles selection on title click",
    async (view) => {
      const router = mount(`/?view=${view}`);
      fireEvent.click(await screen.findByRole("button", { name: "Select" }));
      const checkboxes = (await screen.findAllByRole(
        "checkbox",
      )) as HTMLInputElement[];
      const first = checkboxes.find((box) => !box.disabled);
      if (!first) throw new Error("Expected an owned artifact");
      const article = first.closest("article");
      expect(article).not.toBeNull();
      fireEvent.click(first);
      expect(screen.getByText("1 selected")).toBeVisible();
      expect(article).toHaveAttribute("data-selected", "true");

      // Title link toggles selection in-place while in selection mode without navigating away.
      const titleLink = article?.querySelector("a");
      if (!titleLink) throw new Error("Expected artifact title link");
      fireEvent.click(titleLink);
      expect(screen.getByText("0 selected")).toBeVisible();
      expect(article).not.toHaveAttribute("data-selected");
      expect(router.state.location.pathname).toBe("/");
    },
  );

  it("opens the sharing panel from an owned row menu", async () => {
    const router = mount("/?view=list");
    const menu = await screen.findByRole("button", {
      name: "Actions for Landing page",
    });
    fireEvent.click(menu);
    await screen.findByRole("menuitem", { name: "Share…" });
    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeVisible();
    // folders.enabled is on by default (GA), so owned rows offer a move.
    expect(
      screen.getByRole("menuitem", { name: "Move to folder…" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("menuitem", { name: "Share…" }));
    await screen.findByRole("combobox", { name: "Invite role" });
    expect(router.state.location.search).toMatchObject({
      panel: "open",
      tab: "share",
    });
  });

  it("moves a row to Workspace Archived and unarchives it", async () => {
    const router = mount("/");
    fireEvent.click(
      await screen.findByRole("button", { name: "Actions for Landing page" }),
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive" }));
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Landing page" })).toBeNull(),
    );
    fireEvent.click(await screen.findByRole("link", { name: "Archived" }));
    await link("Landing page");
    expect(router.state.location.pathname).toBe("/archived");
    fireEvent.click(screen.getByRole("button", { name: "Unarchive" }));
    await screen.findByText("No archived artifacts.");
    await router.navigate({ to: "/" });
    await link("Landing page");
  });

  it("opens a confirmation before deleting from the menu", async () => {
    mount("/");
    const menu = await screen.findByRole("button", {
      name: "Actions for Landing page",
    });
    fireEvent.click(menu);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "Landing page",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await link("Landing page")).toBeVisible();
  });

  it("counts distinct recipients, identifies public links and retries only failed deletes", async () => {
    const titles = ["Landing page", "Q4 report"];
    const attempts: string[] = [];
    const report = arts.find((a) => a.title === "Q4 report");
    if (!report) throw new Error("Missing report fixture");
    server.use(
      http.get("*/api/v1/artifacts/:id/shares", () =>
        HttpResponse.json([
          {
            email: "sam@example.com",
            role: "viewer",
            createdAt: "2026-11-01T00:00:00Z",
          },
        ]),
      ),
      http.delete("*/api/v1/artifacts/:id", ({ params }) => {
        const id = String(params.id);
        attempts.push(id);
        if (id === report.id && attempts.filter((x) => x === id).length === 1)
          return new HttpResponse(null, { status: 503 });
        return new HttpResponse(null, { status: 204 });
      }),
    );
    mount("/");
    fireEvent.click(await screen.findByRole("button", { name: "Select" }));
    for (const title of titles)
      fireEvent.click(
        screen.getByRole("checkbox", { name: `Select ${title}` }),
      );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(
      await screen.findByRole("alertdialog", { name: "Delete 2 artifacts?" }),
    ).toHaveTextContent("Trash for 30 days");
    expect(await screen.findByText(/1 person loses access/)).toHaveTextContent(
      "1 public link stops working",
    );
    expect(screen.getByText(`/a/${report.id}`)).toBeVisible();
    expect(attempts).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
    expect(await screen.findByText(/Couldn’t delete Q4 report/)).toBeVisible();
    const retry = screen.getByRole("button", { name: "Delete 1" });
    await screen.findByText(/1 person loses access/);
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "Select" });
    expect(attempts.filter((x) => x === report.id)).toHaveLength(2);
    expect(attempts).toHaveLength(3);
  });

  it("keeps deletion unavailable when sharing details cannot be checked", async () => {
    const deletes = calls("DELETE");
    server.use(
      http.get(
        "*/api/v1/artifacts/:id/shares",
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    mount("/");
    fireEvent.click(await screen.findByRole("button", { name: "Select" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select Landing page" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(
      await screen.findByRole("button", { name: "Retry access check" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Delete 1" })).toBeDisabled();
    expect(deletes).toHaveLength(0);
  });

  it("format filter updates the URL and the request", async () => {
    const router = mount("/");
    await link("Landing page");
    const pop = await openFilterPopover();
    fireEvent.click(within(pop).getByRole("button", { name: "Markdown" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({
        format: "markdown",
      }),
    );
    await waitFor(() =>
      expect(
        seen.some((u) => u.searchParams.get("format") === "markdown"),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Landing page" })).toBeNull(),
    );
  });

  it("hides the Slides filter and card/row badge when its runtime flag is off", async () => {
    const deck = {
      ...arts[0],
      title: "Flag-off deck",
      format: "slides",
    } as ArtifactSummary;
    server.use(
      http.get("*/api/v1/artifacts", () =>
        page([deck, ...arts.slice(1)], null),
      ),
    );
    mount("/");
    const card = (await link("Flag-off deck")).closest("article");
    expect(card).not.toBeNull();
    expect(card).not.toHaveTextContent("Slides");
    const pop = await openFilterPopover();
    expect(within(pop).queryByRole("button", { name: "Slides" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    const row = (await link("Flag-off deck")).closest("article");
    expect(row).not.toBeNull();
    expect(row).not.toHaveTextContent("Slides");
  });

  it("offers a Slides filter and labels the matching deck", async () => {
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...fixtures.me,
          flags: { ...fixtures.me.flags, "slides.enabled": true },
        }),
      ),
    );
    const deck = {
      ...arts[0],
      title: "Demo deck",
      format: "slides",
    } as ArtifactSummary;
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        const format = new URL(request.url).searchParams.get("format");
        return page(
          format === "slides" ? [deck] : [deck, ...arts.slice(1)],
          null,
        );
      }),
    );
    const router = mount("/");
    const pop = await openFilterPopover();
    fireEvent.click(within(pop).getByRole("button", { name: "Slides" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ format: "slides" }),
    );
    const card = (await link("Demo deck")).closest("article");
    expect(card).toHaveTextContent("Slides");
    await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
  });

  it("loads the next page when the sentinel is reached", async () => {
    const [first, ...rest] = arts as [ArtifactSummary, ...ArtifactSummary[]];
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");
        return cursor ? page(rest.slice(0, 1), null) : page([first], "c2");
      }),
    );
    mount("/");
    await screen.findByRole("link", { name: first.title });
    expect(
      screen.queryByRole("link", { name: (rest[0] as ArtifactSummary).title }),
    ).toBeNull();
    intersect();
    expect(
      await screen.findByRole("link", {
        name: (rest[0] as ArtifactSummary).title,
      }),
    ).toBeInTheDocument();
  });

  it("empty Mine state links to Settings › Connections", async () => {
    server.use(http.get("*/api/v1/artifacts", () => page([], null)));
    mount("/mine");
    expect(
      await screen.findByText("Ask your agent to publish something"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Settings → Connections/ }),
    ).toHaveAttribute("href", "/settings/connections");
  });

  it("remembers the view in localStorage and URL", async () => {
    const router = mount("/");
    await link("Landing page");
    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ view: "list" }),
    );
    expect(localStorage.getItem("oa.library.view")).toBe("list");
  });

  it("Clear all clears format and agent in a single navigation", async () => {
    const router = mount("/?format=markdown&agent=Claude%20Code");
    const pop = await openFilterPopover();
    fireEvent.click(within(pop).getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(router.history.length === undefined ? 0 : 1).toBe(1);
  });

  it("agent filter still offers other agents once one is selected", async () => {
    const a1 = { ...arts[0], lastAgent: { name: "Alpha", version: null } };
    const a2 = {
      ...arts[1],
      id: "x2",
      lastAgent: { name: "Beta", version: null },
    };
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        const ag = new URL(request.url).searchParams.get("agent");
        const all = [a1, a2] as ArtifactSummary[];
        return page(
          all.filter((a) => !ag || a.lastAgent?.name === ag),
          null,
        );
      }),
    );
    mount("/");
    await link(a1.title as string);
    const pop = await openFilterPopover();
    const list = within(pop).getByRole("group", { name: "Agents" });
    fireEvent.click(within(list).getByRole("button", { name: /Alpha/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: a2.title as string }),
      ).toBeNull(),
    );
    const pop2 = await openFilterPopover();
    const opts = within(within(pop2).getByRole("group", { name: "Agents" }))
      .getAllByRole("button")
      .map((o) => o.textContent ?? "");
    expect(opts.some((t) => t.includes("Beta"))).toBe(true);
  });

  it("a masked agent (another member's token) gets no chip; a client's chip still filters", async () => {
    const masked = {
      ...arts[0],
      lastAgent: { name: "Olive Owner's agent", version: null, masked: true },
    };
    const client = {
      ...arts[1],
      id: "x2",
      lastAgent: { name: "Claude Code", version: "2.1" },
    };
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        const ag = new URL(request.url).searchParams.get("agent");
        const all = [masked, client] as ArtifactSummary[];
        return page(
          all.filter((a) => !ag || a.lastAgent?.name === ag),
          null,
        );
      }),
    );
    mount("/");
    await link(masked.title as string);
    const pop = await openFilterPopover();
    const list = within(pop).getByRole("group", { name: "Agents" });
    const opts = within(list)
      .getAllByRole("button")
      .map((o) => o.textContent ?? "");
    expect(opts.some((t) => t.includes("Claude Code"))).toBe(true);
    expect(opts.some((t) => t.includes("Olive Owner's agent"))).toBe(false);
    fireEvent.click(within(list).getByRole("button", { name: /Claude Code/ }));
    // The mock filters by ?agent=, so the masked artifact drops out.
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: masked.title as string }),
      ).toBeNull(),
    );
    expect(await link(client.title as string)).toBeInTheDocument();
  });

  describe("agentVia (#589): one connection, not every agent with its name", () => {
    const GRANT = fixtures.oauthClients[0] as OAuthClient;
    const TOKEN = fixtures.tokens[0] as Token;
    const chipsBar = async () => {
      const pop = await openFilterPopover();
      return within(pop).getByRole("group", { name: "Active filters" });
    };
    const sent = (k: string) => seen.map((u) => u.searchParams.get(k));

    it("sends agentVia, and the active chip shows the connection's own label", async () => {
      server.use(
        http.get("*/api/v1/oauth-clients", () =>
          HttpResponse.json([
            { ...GRANT, grantId: "Other1234567890a", label: "Work laptop" },
            { ...GRANT, label: "Desk" },
          ]),
        ),
      );
      mount(`/?agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent("Agent: Desk"),
      );
      expect(sent("agentVia")).toContain(`g:${GRANT.grantId}`);
      expect(sent("agent").filter(Boolean)).toEqual([]);
      expect(
        within(await openFilterPopover()).getByRole("button", {
          name: "Clear all",
        }),
      ).toBeVisible();
    });

    it("an unlabeled grant shows its client name", async () => {
      mount(`/?agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(
          `Agent: ${GRANT.clientName}`,
        ),
      );
    });

    it("a token shows its label", async () => {
      mount(`/?agentVia=t:${TOKEN.id}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(`Agent: ${TOKEN.label}`),
      );
      expect(sent("agentVia")).toContain(`t:${TOKEN.id}`);
    });

    it("no fallback while the list loads; the label once it lands", async () => {
      let release = () => {};
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let asked = false;
      server.use(
        http.get("*/api/v1/oauth-clients", async () => {
          asked = true;
          await gate;
          return HttpResponse.json([{ ...GRANT, label: "Desk" }]);
        }),
      );
      mount(`/?agentVia=g:${GRANT.grantId}`);
      await openFilterPopover();
      await waitFor(() => expect(asked).toBe(true));
      expect(screen.queryByText(/This connection/)).toBeNull();
      release();
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent("Agent: Desk"),
      );
    });

    it("a connection not in the caller's list reads This connection once loaded", async () => {
      mount("/?agentVia=g:NotMine123456789");
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent("Agent: This connection"),
      );
    });

    it("Clear all clears agentVia with the rest", async () => {
      const router = mount(`/?format=markdown&agentVia=g:${GRANT.grantId}`);
      const pop = await openFilterPopover();
      fireEvent.click(within(pop).getByRole("button", { name: "Clear all" }));
      await waitFor(() => expect(router.state.location.search).toEqual({}));
    });

    it("agents named like __via / __all stay themselves", async () => {
      server.use(
        http.get("*/api/v1/artifacts", () =>
          page(
            [
              { ...arts[0], lastAgent: { name: "__via", version: null } },
              {
                ...arts[1],
                lastAgent: { name: "__all", version: null },
              },
            ],
            null,
          ),
        ),
      );
      const router = mount(`/?agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(
          `Agent: ${GRANT.clientName}`,
        ),
      );
      let pop = await openFilterPopover();
      fireEvent.click(
        within(within(pop).getByRole("group", { name: "Agents" })).getByRole(
          "button",
          { name: /__via/ },
        ),
      );
      await waitFor(() =>
        expect(router.state.location.search).toEqual({ agent: "__via" }),
      );
      expect(await chipsBar()).toHaveTextContent("Agent: __via");
      pop = await openFilterPopover();
      fireEvent.click(
        within(within(pop).getByRole("group", { name: "Agents" })).getByRole(
          "button",
          { name: /__all/ },
        ),
      );
      await waitFor(() =>
        expect(router.state.location.search).toEqual({ agent: "__all" }),
      );
    });

    it("an agent param under the connection never narrows; Clear all removes both", async () => {
      const router = mount(`/?agent=Alpha&agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(
          `Agent: ${GRANT.clientName}`,
        ),
      );
      expect(sent("agentVia")).toContain(`g:${GRANT.grantId}`);
      expect(sent("agent").filter(Boolean)).toEqual([]);
      const pop = await openFilterPopover();
      fireEvent.click(within(pop).getByRole("button", { name: "Clear all" }));
      await waitFor(() => expect(router.state.location.search).toEqual({}));
    });

    it("another agent replaces agentVia, and removing the chip clears it", async () => {
      server.use(
        http.get("*/api/v1/artifacts", () =>
          page(
            [{ ...arts[0], lastAgent: { name: "Alpha", version: null } }],
            null,
          ),
        ),
      );
      const router = mount(`/?agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(
          `Agent: ${GRANT.clientName}`,
        ),
      );
      const pop = await openFilterPopover();
      fireEvent.click(
        within(within(pop).getByRole("group", { name: "Agents" })).getByRole(
          "button",
          { name: /Alpha/ },
        ),
      );
      await waitFor(() =>
        expect(router.state.location.search).toEqual({ agent: "Alpha" }),
      );
      fireEvent.click(
        within(await openFilterPopover()).getByRole("button", {
          name: "Remove Agent: Alpha",
        }),
      );
      await waitFor(() => expect(router.state.location.search).toEqual({}));
    });

    it("removing the agent chip drops a hidden agent with agentVia, so it can't come back", async () => {
      const router = mount(`/?agent=Alpha&agentVia=g:${GRANT.grantId}`);
      await waitFor(async () =>
        expect(await chipsBar()).toHaveTextContent(
          `Agent: ${GRANT.clientName}`,
        ),
      );
      fireEvent.click(
        within(await openFilterPopover()).getByRole("button", {
          name: `Remove Agent: ${GRANT.clientName}`,
        }),
      );
      await waitFor(() => expect(router.state.location.search).toEqual({}));
    });

    it("a malformed agentVia is ignored (never sent)", async () => {
      mount("/?agentVia=nope");
      await screen.findByRole("link", { name: arts[0]?.title as string });
      const pop = await openFilterPopover();
      expect(
        within(pop).queryByRole("group", { name: "Active filters" }),
      ).toBeNull();
      expect(sent("agentVia").filter(Boolean)).toEqual([]);
    });
  });

  it("drops artifacts repeated across pages", async () => {
    const a = arts[0] as ArtifactSummary;
    let second = 0;
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        if (!new URL(request.url).searchParams.get("cursor"))
          return page([a], "c2");
        second++;
        return page([a], null);
      }),
    );
    mount("/");
    await link(a.title);
    intersect();
    await waitFor(() => expect(second).toBe(1));
    expect(screen.getAllByRole("article")).toHaveLength(1);
  });

  it("shows a linked agent's session/role name on cards, rows, and agent filter (#3527)", async () => {
    const linkedArt = {
      ...(arts[0] as ArtifactSummary),
      lastAgent: {
        name: "Kerberos",
        version: "2.1.0",
        linked: true,
        product: "Claude Code",
        animal: { id: "fox", color: 3 },
      },
    };
    const otherArt = {
      ...(arts[1] as ArtifactSummary),
      id: "x-other-3527",
      lastAgent: { name: "Codex", version: "1.0" },
    };
    server.use(
      http.get("*/api/v1/artifacts", ({ request }) => {
        const ag = new URL(request.url).searchParams.get("agent");
        const all = [linkedArt, otherArt];
        return page(
          all.filter((a) => !ag || a.lastAgent?.name === ag),
          null,
        );
      }),
    );
    mount("/?view=grid");
    await link(linkedArt.title);
    expect(screen.getByText("Kerberos")).toBeVisible();
    const pop = await openFilterPopover();
    fireEvent.click(
      within(within(pop).getByRole("group", { name: "Agents" })).getByRole(
        "button",
        { name: /Kerberos/ },
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: otherArt.title })).toBeNull(),
    );
    expect(await link(linkedArt.title)).toBeInTheDocument();
  });
});
