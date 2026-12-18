import { MEMORY_MCP_PATH, type Me, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { snippets, tokenFile } from "../src/settings/snippets";
import { installHarness, lastClient, mount, server } from "./harness";

installHarness();

const mainUrl = fixtures.me.instance.mcpUrl;
const memoryUrl = fixtures.me.instance.appUrl + MEMORY_MCP_PATH;
const main = { ...fixtures.oauthClients[0], grantId: "main", resource: "/mcp" };
const memory = { ...main, grantId: "mem", resource: MEMORY_MCP_PATH };
const path = "/settings/connections";

function serve(enabled: boolean, cap?: "plan" | "restricted") {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        flags: { ...fixtures.me.flags, "memory.enabled": enabled },
        ...(cap && {
          auth: { method: "google", readOnly: true, cap, expiresAt: null },
        }),
      }),
    ),
    http.get(`*${R.oauthClients}`, () => HttpResponse.json([main, memory])),
  );
  return writeText;
}

it("switches the URL, client config, verification and auth together without touching the grant filter", async () => {
  const write = serve(true);
  mount(path);
  const card = within(
    await screen.findByRole("region", { name: "MCP server" }),
  );
  expect(card.getByRole("radio", { name: "Main (/mcp)" })).toBeChecked();
  expect(card.getByLabelText("Main MCP URL")).toHaveValue(mainUrl);
  const filter = await screen.findByRole("button", { name: "Memory (1)" });
  fireEvent.click(filter);
  fireEvent.mouseDown(card.getByRole("tab", { name: "Codex CLI" }));
  fireEvent.click(card.getByRole("radio", { name: "Token" }));
  expect(card.getByRole("tabpanel")).toHaveTextContent(
    "[mcp_servers.open-artifacts]",
  );
  fireEvent.click(card.getByRole("radio", { name: "Memory (/memory/mcp)" }));
  expect(card.getByRole("radio", { name: "OAuth" })).toBeChecked();
  expect(card.getByRole("tabpanel")).toHaveTextContent(
    `codex mcp add open-artifacts-memory --url ${memoryUrl}`,
  );
  expect(card.getByText("load_memory")).toBeVisible();
  expect(filter).toHaveAttribute("aria-pressed", "true");
  expect(document.querySelector('[data-conn-scope="main"]')).toBeNull();
  fireEvent.click(card.getByRole("button", { name: "Copy URL" }));
  expect(await card.findByText("Copied")).toBeVisible();
  expect(write).toHaveBeenLastCalledWith(memoryUrl);
  fireEvent.click(card.getByRole("radio", { name: "Token" }));
  expect(card.queryByText("Copied")).toBeNull();
  const expected = snippets(memoryUrl, {
    tokenFile: tokenFile(),
    name: "open-artifacts-memory",
    verifyTool: "load_memory",
  }).find((s) => s.agent === "Codex CLI" && s.variant === "token");
  fireEvent.click(card.getByRole("button", { name: "Copy setup" }));
  expect(await card.findByText("Copied")).toBeVisible();
  expect(write).toHaveBeenLastCalledWith(expected?.code);
  expect(write.mock.lastCall?.[0]).toContain(
    "[mcp_servers.open-artifacts-memory]",
  );
  fireEvent.mouseDown(card.getByRole("tab", { name: "Cursor" }));
  expect(
    card.getByText(
      "Cursor uses OAuth. Switch to OAuth for setup instructions.",
    ),
  ).toBeVisible();
  expect(card.queryByRole("button", { name: "Copy setup" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Main (1)" }));
  expect(card.getByLabelText("Memory MCP URL")).toHaveValue(memoryUrl);
  fireEvent.click(card.getByRole("radio", { name: "Main (/mcp)" }));
  expect(card.getByRole("radio", { name: "OAuth" })).toBeChecked();
  expect(card.getByRole("tabpanel")).toHaveTextContent("~/.cursor/mcp.json");
  expect(card.getByRole("tabpanel")).toHaveTextContent(mainUrl);
  expect(card.queryByText("load_memory")).toBeNull();
  expect(document.querySelector('[data-conn-scope="memory"]')).toBeNull();
});

it("reports a denied clipboard, ignores stale success, and allows a retry", async () => {
  const write = serve(true);
  let resolve!: () => void;
  write
    .mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done;
      }),
    )
    .mockRejectedValueOnce(new Error("denied"));
  mount(path);
  const card = within(
    await screen.findByRole("region", { name: "MCP server" }),
  );
  fireEvent.click(card.getByRole("button", { name: "Copy URL" }));
  expect(card.queryByText("Copied")).toBeNull();
  fireEvent.click(card.getByRole("radio", { name: "Memory (/memory/mcp)" }));
  await act(async () => resolve());
  expect(card.queryByText("Copied")).toBeNull();
  const copy = card.getByRole("button", { name: "Copy setup" });
  fireEvent.click(copy);
  expect(
    await card.findByText(
      "Couldn’t copy. Select the text and copy it manually.",
    ),
  ).toBeVisible();
  expect(card.queryByText("Copied")).toBeNull();
  fireEvent.click(copy);
  expect(await card.findByText("Copied")).toBeVisible();
  expect(card.queryByText(/Couldn’t copy/)).toBeNull();
});

it("a locked plan can review Memory instructions but cannot copy them", async () => {
  serve(true, "plan");
  mount(`${path}#memory-mcp`);
  const card = within(
    await screen.findByRole("region", { name: "MCP server" }),
  );
  expect(card.getByText(/Your plan is read-only/)).toBeVisible();
  expect(card.getByRole("textbox")).toHaveValue(memoryUrl);
  expect(card.getByText("load_memory")).toBeVisible();
  expect(card.getByRole("button", { name: "Copy URL" })).toBeDisabled();
  expect(card.getByRole("button", { name: "Copy setup" })).toBeDisabled();
});

it("a revoke-only user gets no setup even with a Memory link", async () => {
  serve(true, "restricted");
  mount(`${path}#memory-mcp`);
  await screen.findByRole("heading", { name: "Connected apps" });
  expect(screen.queryByRole("region", { name: "MCP server" })).toBeNull();
  expect(screen.queryByLabelText("Memory MCP URL")).toBeNull();
});

it("shows the usual empty state if only a cached Memory grant remains while disabled", async () => {
  serve(false);
  server.use(http.get(`*${R.oauthClients}`, () => HttpResponse.json([memory])));
  mount(path);
  expect(await screen.findByText("No apps connected yet.")).toBeVisible();
  expect(screen.queryByLabelText("Filter connections by endpoint")).toBeNull();
  expect(document.querySelector("[data-conn-scope]")).toBeNull();
});

it("discards a pending Memory revocation when the flag changes", async () => {
  serve(true);
  mount(path);
  const setEnabled = (enabled: boolean) =>
    act(() => {
      lastClient.setQueryData(qk.me, (me: Me) => ({
        ...me,
        flags: { ...me.flags, "memory.enabled": enabled },
      }));
    });
  fireEvent.click(await screen.findByRole("button", { name: "Memory (1)" }));
  const apps = within(screen.getByRole("region", { name: "Connected apps" }));
  fireEvent.pointerDown(apps.getByRole("button", { name: /More for/ }), {
    button: 0,
    pointerType: "mouse",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Revoke…" }));
  expect(await apps.findByRole("alert")).toHaveTextContent("(Memory)?");
  setEnabled(false);
  await screen.findByLabelText("MCP server URL");
  expect(document.querySelector("[data-conn-revoke-banner]")).toBeNull();
  setEnabled(true);
  expect(
    await screen.findByRole("button", { name: "All (2)" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(document.querySelector("[data-conn-revoke-banner]")).toBeNull();
});

it.each([false, true])(
  "fails closed on a Memory link with the flag off (initially enabled: %s)",
  async (enabled) => {
    const write = serve(enabled);
    mount(`${path}#memory-mcp`);
    if (enabled) {
      await screen.findByLabelText("Memory MCP URL");
      fireEvent.click(
        await screen.findByRole("button", { name: "Memory (1)" }),
      );
      act(() =>
        lastClient.setQueryData(qk.me, (me: Me) => ({
          ...me,
          flags: { ...me.flags, "memory.enabled": false },
        })),
      );
    }
    expect(await screen.findByLabelText("MCP server URL")).toHaveValue(mainUrl);
    await waitFor(() =>
      expect(document.querySelector('[data-conn-scope="memory"]')).toBeNull(),
    );
    expect(screen.queryByRole("radiogroup", { name: "MCP server" })).toBeNull();
    expect(screen.queryByLabelText("Memory MCP URL")).toBeNull();
    expect(screen.queryByText("load_memory")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Memory \(/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));
    expect(write).toHaveBeenCalledWith(mainUrl);
  },
);
