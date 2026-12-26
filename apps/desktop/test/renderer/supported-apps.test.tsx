import { CONNECTOR_REGISTRY } from "@oa/desktop-core/connector-registry";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SwitchProps } from "../../src/renderer/components/ConnectorSetup.tsx";
import { ConnectorsPanel } from "../../src/renderer/components/ConnectorsPanel.tsx";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import type { ConnectorItemState } from "../../src/renderer/types.ts";

const apps: ConnectorItemState[] = CONNECTOR_REGISTRY.filter(
  (app) => app.supportsOneClick,
).map(({ id, displayName }) => ({
  id,
  displayName,
  status: "installed",
  detected: true,
  configPath: null,
}));
const button = (name: string) => screen.getByRole("button", { name });
describe.each(["Onboarding", "Connectors"])("%s supported apps", (surface) => {
  const onConnect = vi.fn(),
    onRedetect = vi.fn();
  const view = (
    props: Partial<SwitchProps> = {},
    connectors: ConnectorItemState[] = [],
    host = "hq.open-artifacts.app",
  ) => {
    const common = {
      theme: "dark",
      os: "mac",
      onConnect,
      onRedetect,
      connectors,
      mcpUrl: `https://${host}/mcp`,
      ...props,
    } as const;
    return surface === "Onboarding" ? (
      <OnboardingConnectView
        {...common}
        os={common.os}
        workspaceHost={host}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
      />
    ) : (
      <ConnectorsPanel {...common} />
    );
  };
  it("excludes stale T3 Code detection and offers no Windows setup or retries", () => {
    const { container } = render(view({ os: "win", guided: ["t3code", "pi"] }));
    expect(screen.getByText("1 AI app detected")).toBeVisible();
    expect(screen.queryByText("T3 Code")).toBeNull();
    fireEvent.click(button("Show all supported apps"));
    const row = container.querySelector('[data-setup-row="t3code"]');
    expect(row).toHaveTextContent("Unavailable on Windows");
    expect(row).toHaveTextContent(
      "Run T3 Code and oa-bus together on Linux or macOS.",
    );
    expect(row).not.toHaveTextContent(/Check that|Couldn’t find/);
    expect(row?.querySelector("button, [role=alert]")).toBeNull();
  });
  it("counts only verifiable connections even with both guided apps detected", () => {
    render(
      view(
        { guided: ["t3code", "pi"] },
        apps.map((app) => ({
          ...app,
          status: "connected",
          localVerified: true,
        })),
      ),
    );
    expect(
      screen.getByText(`${apps.length} of ${apps.length} connected`),
    ).toBeVisible();
  });
  it("keeps the empty disclosure and keyboard focus while checking, and reports failure", () => {
    const { rerender, container } = render(view({ checkingApps: true }));
    const card = container.querySelector(".oa-solo-card");
    if (surface === "Onboarding") expect(card).toHaveClass("onboard-full");
    expect(screen.queryByText("Show all supported apps")).toBeNull();
    rerender(view());
    if (surface === "Onboarding") expect(card).toHaveClass("onboard-full");
    expect(screen.getByText(/^No desktop AI apps found/)).toBeVisible();
    const toggle = button("Show all supported apps");
    const panel = document.getElementById(
      toggle.getAttribute("aria-controls") ?? "",
    );
    expect(panel).not.toBeVisible();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel).toBeVisible();
    expect(screen.getAllByText("Not detected")).toHaveLength(11);
    expect(onConnect).not.toHaveBeenCalled();
    const retry = button("Re-check");
    retry.focus();
    fireEvent.click(retry);
    rerender(view({ checkingApps: true }));
    expect(retry).toHaveFocus();
    expect(button("Hide other apps")).toBeVisible();
    rerender(view({ scanFailed: true }));
    expect(button("Re-check")).toHaveFocus();
    expect(screen.getByText("Scan incomplete")).toHaveAttribute(
      "role",
      "status",
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t check");
    fireEvent.click(button("Hide other apps"));
    expect(panel).not.toBeVisible();
  });
  it("shows a real switch only after local detection and hides disclosure after a complete scan", () => {
    const { rerender } = render(view());
    fireEvent.click(button("Show all supported apps"));
    fireEvent.click(button("Set up Cursor"));
    expect(screen.queryByText(/Install CLI tools/)).toBeNull();
    fireEvent.click(button("Re-check Cursor"));
    expect(onConnect).not.toHaveBeenCalled();
    const host = "research-and-international-collaboration-studio.example.org";
    rerender(view({ guided: ["t3code", "pi", "orca"] }, apps, host));
    expect(screen.getByText(/These apps use/)).toHaveTextContent(host);
    expect(screen.queryByText("Hide other apps")).toBeNull();
    expect(
      screen.getByRole("switch", { name: "Toggle Cursor" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getAllByRole("switch")).toHaveLength(8);
  });
  it.each([
    ["T3 Code", "t3code"],
    ["Pi", "pi"],
  ] as const)("checks %s without writing or claiming proof", (name, id) => {
    const { rerender, container } = render(view({}, apps));
    expect(screen.getByText(/These apps use/)).toHaveTextContent(
      "Open Artifacts HQ",
    );
    fireEvent.click(button("Show all supported apps"));
    const row = container.querySelector<HTMLElement>(
      `[data-setup-row="${id}"]`,
    );
    const mark = row?.querySelector("img");
    expect(mark).toHaveAttribute("width", "18");
    if (id === "pi") expect(mark?.style.imageRendering).toBe("pixelated");
    else expect(decodeURIComponent(mark?.src ?? "")).toContain("#e9ebee");
    fireEvent.click(button(`Set up ${name}`));
    expect(button(`Re-check ${name}`)).toHaveFocus();
    expect(screen.getByText("oa-bus doctor")).toBeVisible();
    fireEvent.click(button("Cancel"));
    expect(button(`Set up ${name}`)).toHaveFocus();
    fireEvent.click(button(`Set up ${name}`));
    fireEvent.click(button(`Re-check ${name}`));
    expect(screen.getByRole("alert")).toHaveTextContent(
      `Couldn’t find ${name}`,
    );
    expect(button(`Try again ${name}`)).toHaveFocus();
    fireEvent.click(button(`Try again ${name}`));
    fireEvent.click(button(`Re-check ${name}`));
    rerender(view({ guided: [id] }, apps));
    const group = screen.getByRole("group", {
      name: "Publish and receive comments",
    });
    expect(within(group).getByText(name)).toBeVisible();
    fireEvent.click(button(`Set up ${name}`));
    expect(screen.getByText(/Install CLI tools/)).toBeVisible();
    expect(screen.queryByText(`Re-check ${name}`)).toBeNull();
    expect(button("Done")).toHaveFocus();
    fireEvent.click(button("Done"));
    expect(button(`Set up ${name}`)).toHaveFocus();
    expect(screen.queryByText("oa-bus doctor")).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("switch", { name: `Toggle ${name}` })).toBeNull();
    expect(onConnect).not.toHaveBeenCalled();
  });
  it("guides Orca setup under Publish only without writing or claiming proof", () => {
    const { rerender, container } = render(view({}, apps));
    fireEvent.click(button("Show all supported apps"));
    const row = container.querySelector<HTMLElement>('[data-setup-row="orca"]');
    const mark = row?.querySelector("img");
    expect(mark).toHaveAttribute("width", "18");
    expect(decodeURIComponent(mark?.src ?? "")).toContain("#e9ebee");
    fireEvent.click(button("Set up Orca"));
    expect(button("Re-check Orca")).toHaveFocus();
    expect(screen.getByText("https://hq.open-artifacts.app/mcp")).toBeVisible();
    expect(
      screen.getByText(
        /For live comments in Orca worktrees, connect Claude Code, Codex, or OpenCode above instead\./,
      ),
    ).toBeVisible();
    rerender(view({ guided: ["orca"] }, apps));
    const group = screen.getByRole("group", { name: "Publish only" });
    expect(within(group).getByText("Orca")).toBeVisible();
    fireEvent.click(button("Set up Orca"));
    expect(screen.queryByText("Re-check Orca")).toBeNull();
    expect(button("Done")).toHaveFocus();
    fireEvent.click(button("Done"));
    expect(screen.queryByRole("switch", { name: "Toggle Orca" })).toBeNull();
    expect(onConnect).not.toHaveBeenCalled();
  });
});
