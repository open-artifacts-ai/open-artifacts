// Connections: Disconnect Google Workspace for a frozen directory (#2149).
import { type Me, SETTINGS_DIRECTORY_FLAG } from "@oa/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it } from "vitest";
import {
  calls,
  findVisibleToast,
  installHarness,
  mountHosted as mountHostedDefault,
} from "./harness";

installHarness();

const mountHosted: typeof mountHostedDefault = (
  path,
  opts = true,
  me,
  overrides = [],
) =>
  mountHostedDefault(
    path,
    opts,
    (m) => {
      const next: Me = {
        ...m,
        flags: { ...m.flags, [SETTINGS_DIRECTORY_FLAG]: true },
      };
      return me ? me(next) : next;
    },
    overrides,
  );

const TEAM = {
  tier: "team" as const,
  status: "active" as const,
  trialEndsAt: null,
  graceUntil: null,
  creatorsThisMonth: 4,
  readOnly: false,
};
const FROZEN = { directory: "frozen" as const, billing: TEAM };
const BUTTON = { name: "Disconnect Google Workspace" };
const asMember = (m: Me): Me => ({
  ...m,
  user: { ...m.user, role: "member" },
});

it("frozen Team owner: the row shows with the button", async () => {
  mountHosted("/settings/connections", FROZEN);
  expect(
    await screen.findByRole("heading", { name: "Google Workspace" }),
  ).toBeVisible();
  expect(screen.getByRole("button", BUTTON)).toBeVisible();
  // #2404: "Business" goes to Contact us, not the Plan page.
  expect(screen.getByRole("link", { name: "Business" })).toHaveAttribute(
    "href",
    expect.stringContaining(
      "https://signup.open-artifacts.app/contact?source=dashboard",
    ),
  );
});

it("a member does not see it", async () => {
  mountHosted("/settings/connections", FROZEN, asMember);
  await screen.findByRole("heading", { name: "MCP server" });
  expect(screen.queryByRole("button", BUTTON)).toBeNull();
});

it("Business does not show it: the Directory tab owns it", async () => {
  mountHosted("/settings/connections", { directory: "frozen" });
  await screen.findByRole("heading", { name: "MCP server" });
  expect(screen.queryByRole("button", BUTTON)).toBeNull();
});

it("no binding (mode off): hidden", async () => {
  mountHosted("/settings/connections", { directory: "off", billing: TEAM });
  await screen.findByRole("heading", { name: "MCP server" });
  expect(screen.queryByRole("button", BUTTON)).toBeNull();
});

it("frozen with bound false (never connected, or disconnected): hidden", async () => {
  mountHosted("/settings/connections", FROZEN, (m) => ({
    ...m,
    instance: {
      ...m.instance,
      directory: m.instance.directory && {
        ...m.instance.directory,
        bound: false,
      },
    },
  }));
  await screen.findByRole("heading", { name: "MCP server" });
  expect(screen.queryByRole("button", BUTTON)).toBeNull();
});

it("Disconnect confirms, calls DELETE /directory, and the row goes through bound", async () => {
  const sent = calls("DELETE");
  mountHosted("/settings/connections", FROZEN);
  fireEvent.click(await screen.findByRole("button", BUTTON));
  const d = await screen.findByRole("alertdialog", {
    name: "Disconnect Google Workspace?",
  });
  expect(d).toHaveTextContent(
    "Group sync stays off and Open Artifacts loses access to your directory. People and roles already here stay as they are.",
  );
  fireEvent.click(within(d).getByRole("button", { name: "Disconnect" }));
  await waitFor(() =>
    expect(sent.map((c) => c.path)).toContain("/api/v1/directory"),
  );
  await waitFor(() => expect(screen.queryByRole("button", BUTTON)).toBeNull());
  await findVisibleToast("Google Workspace disconnected.");
});

it("Cancel sends nothing", async () => {
  const sent = calls("DELETE");
  mountHosted("/settings/connections", FROZEN);
  fireEvent.click(await screen.findByRole("button", BUTTON));
  const d = await screen.findByRole("alertdialog");
  fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(sent).toHaveLength(0);
  expect(screen.getByRole("button", BUTTON)).toBeVisible();
});

it("a failed disconnect toasts and keeps the row", async () => {
  mountHosted("/settings/connections", FROZEN, undefined, [
    http.delete("*/api/v1/directory", () =>
      HttpResponse.json(
        { error: { code: "internal", message: "boom" } },
        { status: 500 },
      ),
    ),
  ]);
  fireEvent.click(await screen.findByRole("button", BUTTON));
  const d = await screen.findByRole("alertdialog");
  fireEvent.click(within(d).getByRole("button", { name: "Disconnect" }));
  await findVisibleToast(/Couldn't disconnect/);
  expect(screen.getByRole("button", BUTTON)).toBeVisible();
});

it("hidden when settings.directory is off (default, Refs #4838)", async () => {
  mountHostedDefault("/settings/connections", FROZEN);
  await screen.findByRole("heading", { name: "MCP server" });
  expect(
    screen.queryByRole("heading", { name: "Google Workspace" }),
  ).toBeNull();
  expect(screen.queryByRole("button", BUTTON)).toBeNull();
});
