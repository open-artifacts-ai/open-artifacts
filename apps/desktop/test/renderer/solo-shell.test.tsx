import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OnboardingConnectView } from "../../src/renderer/components/OnboardingConnectView.tsx";
import { SignInView } from "../../src/renderer/components/SignInView.tsx";
import { SoloShell } from "../../src/renderer/components/SoloShell.tsx";

describe("SoloShell (Companion DoR v5: one card in the real OS window)", () => {
  it("keeps one seamless bar across the window and gives the card no title bar of its own", () => {
    const { container } = render(
      <SoloShell os="mac" theme="light" label="Sign in to Open Artifacts">
        <p>card body</p>
      </SoloShell>,
    );

    const shell = screen.getByRole("region", {
      name: "Sign in to Open Artifacts",
    });
    expect(shell).toHaveClass("oa-win", "oa-solo-shell");
    expect(shell).not.toHaveClass("solo");

    // One title bar, on the shell and outside the card.
    const bars = container.querySelectorAll(".oa-titlebar");
    expect(bars).toHaveLength(1);
    expect(bars[0]).toHaveClass("seamless");
    const card = container.querySelector(".oa-solo-card");
    expect(card).not.toBeNull();
    expect(card).not.toHaveClass("wide");
    expect(card?.querySelector(".oa-titlebar")).toBeNull();
    expect(card?.querySelector(".oa-mac-lights")).toBeNull();
    expect(card).toHaveTextContent("card body");

    // macOS: the bar is empty beside the window buttons.
    expect(container.querySelector(".oa-solo-brand")).toBeNull();
  });

  it("shows the mark and name on Windows and wires the caption controls", () => {
    const onMin = vi.fn();
    const onMax = vi.fn();
    const onClose = vi.fn();
    const { container } = render(
      <SoloShell
        os="win"
        theme="dark"
        label="Welcome to Open Artifacts"
        wide
        onWindowMinimize={onMin}
        onWindowMaximize={onMax}
        onWindowClose={onClose}
      >
        <p>card body</p>
      </SoloShell>,
    );

    const brand = container.querySelector(".oa-solo-brand");
    expect(brand).toHaveTextContent("Open Artifacts");
    expect(brand?.querySelector("svg")).not.toBeNull();
    expect(container.querySelector(".oa-solo-card")).toHaveClass("wide");

    fireEvent.click(screen.getByRole("button", { name: "Minimize window" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize window" }));
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(onMin).toHaveBeenCalledTimes(1);
    expect(onMax).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("holds Sign-In in the 440px card and the empty onboarding in the full card", () => {
    const signIn = render(
      <SignInView
        os="mac"
        theme="light"
        mode="input"
        onStartSignIn={vi.fn()}
        onReopenBrowser={vi.fn()}
        onCancelSignIn={vi.fn()}
      />,
    );
    const signInCard = signIn.container.querySelector(".oa-solo-card");
    expect(signInCard).not.toHaveClass("wide");
    expect(signInCard).toHaveTextContent("Welcome to Open Artifacts");
    expect(signInCard).toHaveTextContent("Already have a workspace?");
    expect(signIn.container.querySelectorAll(".oa-titlebar")).toHaveLength(1);
    expect(
      signIn.container.querySelector(".oa-titlebar"),
    ).not.toHaveTextContent("Open Artifacts");
    signIn.unmount();

    const empty = render(
      <OnboardingConnectView
        localSyncEnabled
        os="mac"
        theme="light"
        workspaceHost="artifacts.example.com"
        mcpUrl="https://artifacts.example.com/mcp"
        selectedFolderPath={null}
        connectors={[]}
        onConnect={vi.fn()}
        onPickFolder={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onCopyMcpUrl={vi.fn()}
        onRedetect={vi.fn()}
      />,
    );
    const emptyCard = empty.container.querySelector(".oa-solo-card");
    expect(emptyCard).toHaveClass("onboard-full");
    expect(emptyCard).toHaveTextContent(
      "No desktop AI apps found on this computer",
    );
    expect(empty.container.querySelectorAll(".oa-titlebar")).toHaveLength(1);
    expect(empty.container.querySelector(".oa-titlebar")).not.toHaveTextContent(
      "Welcome to Open Artifacts",
    );
  });
});
