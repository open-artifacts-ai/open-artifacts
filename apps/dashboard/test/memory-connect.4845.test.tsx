import { MEMORY_MCP_PATH, R } from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { act, fireEvent, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { snippets, tokenFile } from "../src/settings/snippets";
import { installHarness, mount, server } from "./harness";

installHarness();

const mainUrl = fixtures.me.instance.mcpUrl;
const memoryUrl = fixtures.me.instance.appUrl + MEMORY_MCP_PATH;
const main = { ...fixtures.oauthClients[0], grantId: "main", resource: "/mcp" };
const memory = { ...main, grantId: "mem", resource: MEMORY_MCP_PATH };
const path = "/settings/connections";

function serve(cap?: "plan" | "restricted") {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  server.use(
    http.get(`*${R.me}`, () =>
      HttpResponse.json({
        ...fixtures.me,
        ...(cap && {
          auth: { method: "google", readOnly: true, cap, expiresAt: null },
        }),
      }),
    ),
    http.get(`*${R.oauthClients}`, () => HttpResponse.json([main, memory])),
  );
  return writeText;
}

it("switches the URL, client config, verification and auth together while keeping paired grants grouped as one app", async () => {
  const write = serve();
  mount(path);
  const card = within(
    await screen.findByRole("region", { name: "MCP server" }),
  );
  expect(card.getByRole("radio", { name: "Main (/mcp)" })).toBeChecked();
  expect(card.getByLabelText("Main MCP URL")).toHaveValue(mainUrl);
  // #6135: paired /mcp + /memory/mcp grants render as one flat app row with no filter bar.
  const apps = within(
    await screen.findByRole("region", { name: "Connected apps" }),
  );
  expect(apps.getAllByRole("listitem")).toHaveLength(1);
  expect(apps.queryByRole("button", { name: /Memory \(/ })).toBeNull();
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
  expect(apps.getAllByRole("listitem")).toHaveLength(1);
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
  expect(card.getByLabelText("Memory MCP URL")).toHaveValue(memoryUrl);
  fireEvent.click(card.getByRole("radio", { name: "Main (/mcp)" }));
  expect(card.getByRole("radio", { name: "OAuth" })).toBeChecked();
  expect(card.getByRole("tabpanel")).toHaveTextContent("~/.cursor/mcp.json");
  expect(card.getByRole("tabpanel")).toHaveTextContent(mainUrl);
  expect(card.queryByText("load_memory")).toBeNull();
  expect(apps.getAllByRole("listitem")).toHaveLength(1);
});

it("reports a denied clipboard, ignores stale success, and allows a retry", async () => {
  const write = serve();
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
  serve("plan");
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
  serve("restricted");
  mount(`${path}#memory-mcp`);
  await screen.findByRole("heading", { name: "Connected apps" });
  expect(screen.queryByRole("region", { name: "MCP server" })).toBeNull();
  expect(screen.queryByLabelText("Memory MCP URL")).toBeNull();
});
