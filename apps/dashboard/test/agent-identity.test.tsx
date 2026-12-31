// #6135 Connected apps identity & single ON/OFF switch (Design of Record v4: WUhssHpRYUNTLneQ):
// one flat row per AI app/harness, brand mark or initials face, clean display name,
// Bus linked inline indicator, single ON/OFF switch replacing Revoke, optimistic toggle
// + inline Undo toast, dimmed disconnected state, and internal bridge filtering.
import { type OAuthClient, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const BASE = fixtures.oauthClients[0] as OAuthClient;
const serve = (clients: OAuthClient[]) =>
  http.get("*/api/v1/oauth-clients", () => HttpResponse.json(clients));
const SUBTITLE = "Apps you approved can act as you in this workspace.";

const rowOf = async (text: string) => {
  const card = await screen.findByRole("region", { name: "Connected apps" });
  const el = (await within(card).findByText(text)).closest("li");
  if (!el) throw new Error(`no row for ${text}`);
  return el as HTMLElement;
};

describe("Connected apps card (#6135)", () => {
  it("renders the subtitle under the heading and the quiet single-line footer below the list", async () => {
    mount("/settings/connections");
    const r = await rowOf("Example MCP client 1.2.0");
    const card = r.closest("section") as HTMLElement;
    const line = within(card).getByText(SUBTITLE);
    expect(line).toBeVisible();
    expect(line).toHaveClass("text-[length:var(--oa-text-xs)]");
    expect(line.previousElementSibling).toContainElement(
      within(card).getByRole("heading", { name: "Connected apps" }),
    );
    expect(line.compareDocumentPosition(r)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(
      within(card).getByText(
        "Each switch controls both artifacts and memory access for that app.",
      ),
    ).toBeVisible();
  });

  it("renders the empty state when no apps are connected", async () => {
    server.use(serve([]));
    mount("/settings/connections");
    const card = await screen.findByRole("region", {
      name: "Connected apps",
    });
    expect(
      await within(card).findByText("No apps connected yet."),
    ).toBeVisible();
    expect(within(card).getByText(SUBTITLE)).toBeVisible();
    expect(card).toHaveTextContent(
      "Connect any AI agent with the MCP server above. It shows here once you approve it.",
    );
  });
});

describe("Connected app rows (#6135)", () => {
  it("shows display name, Connected metadata, and single ON/OFF switch with no legacy badges or ••• menu", async () => {
    mount("/settings/connections");
    const r = await rowOf("Example MCP client 1.2.0");
    expect(r).toHaveTextContent(/Connected · First seen .+ · Last used .+ ago/);
    expect(within(r).queryByText("reported by the agent")).toBeNull();
    expect(within(r).queryByRole("button", { name: /More for/ })).toBeNull();
    expect(within(r).queryByRole("button", { name: /Revoke/ })).toBeNull();
    expect(
      within(r).getByRole("switch", {
        name: "Enable Example MCP client (artifacts and memory)",
      }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("shows Never used when lastUsedAt is absent", async () => {
    server.use(
      serve([
        {
          grantId: BASE.grantId,
          clientName: "Old client",
          createdAt: "2026-01-02T10:00:00.000Z",
        },
      ]),
    );
    mount("/settings/connections");
    const r = await rowOf("Old client");
    expect(r).toHaveTextContent(/Connected · First seen Jan 2 · Never used/);
  });

  it("uses label as the display name and preserves full title attribute for long labels", async () => {
    const long = "L".repeat(60);
    server.use(serve([{ ...BASE, label: long }]));
    mount("/settings/connections");
    const t = within(await rowOf(long)).getByText(long);
    expect(t).toHaveAttribute("title", long);
  });

  it("uses agent initials for unknown clients (from clientName, not label)", async () => {
    server.use(
      serve([
        { ...BASE, clientName: "Acme Client", label: "Studio work laptop" },
      ]),
    );
    mount("/settings/connections");
    const r = await rowOf("Studio work laptop");
    expect(r.querySelector("[data-face]")).toHaveTextContent("AC");
  });

  it("renders disconnected state with dimmed face/title and paused metadata when disabledAt is set", async () => {
    server.use(
      serve([
        {
          ...BASE,
          clientName: "ChatGPT",
          clientVersion: undefined,
          label: undefined,
          disabledAt: "2026-12-30T10:00:00.000Z",
        },
      ]),
    );
    mount("/settings/connections");
    const r = await rowOf("ChatGPT");
    expect(r).toHaveAttribute("data-app-enabled", "false");
    expect(r).toHaveTextContent("Disconnected · artifacts and memory paused");
    expect(r.querySelector("[data-face]")?.className).toContain("opacity-55");
    expect(
      within(r).getByRole("switch", {
        name: "Enable ChatGPT (artifacts and memory)",
      }),
    ).toHaveAttribute("aria-checked", "false");
  });

  it("filters out internal Desktop and generic Memory bridge grants", async () => {
    server.use(
      serve([
        {
          ...BASE,
          grantId: "g-claude",
          clientName: "Claude Code",
          clientVersion: undefined,
          label: undefined,
        },
        {
          ...BASE,
          grantId: "g-desk",
          clientName: "Open Artifacts Desktop",
          label: undefined,
        },
        {
          ...BASE,
          grantId: "g-desk-mem",
          clientName: "Open Artifacts Desktop Memory",
          label: undefined,
          resource: "/memory/mcp",
        },
        {
          ...BASE,
          grantId: "g-mem",
          clientName: "Open Artifacts Memory 0.1.0",
          label: undefined,
          resource: "/memory/mcp",
        },
      ]),
    );
    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    await within(card).findByText("Claude Code");
    expect(within(card).getAllByRole("listitem")).toHaveLength(1);
    expect(card.textContent).not.toContain("Open Artifacts Desktop");
    expect(card.textContent).not.toContain("Open Artifacts Memory");
  });

  it("rolls back cleanly and shows inline alert when PATCH { enabled } fails", async () => {
    server.use(
      http.patch(`*${R.oauthClients}/:grantId`, () =>
        HttpResponse.json(
          { error: { code: "internal", message: "Switch failed" } },
          { status: 500 },
        ),
      ),
    );
    mount("/settings/connections");
    const card = await screen.findByRole("region", { name: "Connected apps" });
    const sw = await within(card).findByRole("switch", {
      name: "Enable Example MCP client (artifacts and memory)",
    });
    fireEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute("aria-checked", "true"));
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Switch failed",
    );
  });
});
