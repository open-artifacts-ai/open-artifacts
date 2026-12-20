// #3939/#3942: the who-is-notified dropdown, tested directly (no harness).
import { HOSTED_AI_AGENT_KEY } from "@oa/shared";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type NotifyRecipient,
  WhoIsNotified,
} from "../src/viewer/comments/notifyMenu";

const recipient = (over: Partial<NotifyRecipient>): NotifyRecipient => ({
  key: "k",
  name: "Name",
  sub: "mentioned",
  kind: "agent",
  a: {
    kind: "agent",
    name: "Name",
    linked: true,
    animal: { id: "fox", color: 2 },
    me: false,
  },
  canTick: true,
  ...over,
});

const trigger = () =>
  document.querySelector<HTMLElement>("[data-notify-trigger]") as HTMLElement;
const open = () => {
  fireEvent.pointerDown(trigger(), { button: 0, pointerType: "mouse" });
  return screen.findByRole("menu");
};

describe("WhoIsNotified (#3942)", () => {
  it("an unlinked agent draws the dashed robot in the trigger and the menu item", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: "agent:bot",
            name: "Claude Code",
            a: { kind: "agent", name: "Claude Code", linked: false, me: false },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    const face = trigger().querySelector<HTMLElement>('[data-avatar="agent"]');
    expect(face).not.toBeNull();
    expect(face).toHaveAttribute("data-linked", "false");

    const menu = await open();
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Claude Code/,
    });
    expect(
      item.querySelector<HTMLElement>('[data-avatar="agent"]'),
    ).toHaveAttribute("data-linked", "false");
  });

  it("an unknown-linked agent also draws the dashed robot (never a bare chevron)", () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: "agent:legacy",
            name: "Old Bot",
            a: { kind: "agent", name: "Old Bot", me: false },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    expect(trigger().querySelector('[data-avatar="agent"]')).toHaveAttribute(
      "data-linked",
      "false",
    );
  });

  it("a can't-see-this-page person is excluded from the trigger stack and has no share item without onShare", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: "person:pia",
            name: "@pia",
            kind: "person",
            sub: "can't see this page",
            canTick: false,
            a: { kind: "user", name: "Pia", me: false },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    expect(trigger().getAttribute("aria-label")).toBe("No one is notified");
    expect(trigger().querySelector("[data-notify-face]")).toBeNull();

    const menu = await open();
    expect(within(menu).queryByText(/Share this page with/)).toBeNull();
  });

  it("offers the share item only when onShare is provided", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: "person:pia",
            name: "@pia",
            kind: "person",
            sub: "can't see this page",
            canTick: false,
            a: { kind: "user", name: "Pia", me: false },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
        onShare={vi.fn()}
      />,
    );
    const menu = await open();
    expect(within(menu).getByText(/Share this page with @pia/)).toBeTruthy();
  });

  it("a menu item is one line: semibold name then a truncating muted reason", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: "agent:long",
            name: "OA M2 Proofs Opus W",
            sub: "page agent",
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    const menu = await open();
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /OA M2 Proofs Opus W/,
    });
    const name = within(item).getByText("OA M2 Proofs Opus W");
    expect(name.className).toMatch(/font-semibold/);
    const sub = within(item).getByText("page agent");
    expect(sub.className).toMatch(/truncate/);
    // The reason is not stacked under the name: both live in one flex row.
    expect(item.querySelectorAll("[data-avatar]")).toHaveLength(1);
  });

  it("an away agent shows the offline presence dot on its 20px menu face", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({ key: "agent:away", name: "OA Manager", away: true }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    const menu = await open();
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /OA Manager/,
    });
    const dot = item.querySelector<HTMLElement>("[data-presence]");
    expect(dot).not.toBeNull();
    expect(dot?.dataset.presence).toBe("off");
  });

  it("renders HostedAiMark (zero animal tiles or dashed robots) for @Assistant in trigger and menu (#5253)", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            sub: "gets replies",
            a: {
              kind: "agent",
              name: "Assistant",
              hosted: true,
              linked: true,
              animal: { id: "rhino", color: 5 },
              me: false,
            },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    expect(trigger().querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(trigger().querySelectorAll("[data-animal]")).toHaveLength(0);
    expect(trigger().querySelectorAll('[data-avatar="agent"]')).toHaveLength(0);

    const menu = await open();
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Assistant/,
    });
    expect(item.querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(item.querySelectorAll("[data-animal]")).toHaveLength(0);
    expect(item.querySelectorAll('[data-avatar="agent"]')).toHaveLength(0);
  });

  it("renders HostedAiMark by HOSTED_AI_AGENT_KEY even when NotifyRecipient.a omits hosted and linked (#5253)", async () => {
    render(
      <WhoIsNotified
        recipients={[
          recipient({
            key: HOSTED_AI_AGENT_KEY,
            name: "Assistant",
            sub: "mentioned",
            a: {
              kind: "agent",
              name: "Assistant",
              me: false,
            },
          }),
        ]}
        excluded={new Set()}
        onToggle={vi.fn()}
      />,
    );
    expect(trigger().querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(trigger().querySelectorAll('[data-avatar="agent"]')).toHaveLength(0);

    const menu = await open();
    const item = within(menu).getByRole("menuitemcheckbox", {
      name: /Assistant/,
    });
    expect(item.querySelectorAll("[data-hosted-ai-mark]")).toHaveLength(1);
    expect(item.querySelectorAll('[data-avatar="agent"]')).toHaveLength(0);
  });
});
