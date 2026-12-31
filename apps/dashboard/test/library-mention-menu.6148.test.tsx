// #6148: Library @Assistant composer @-mention autocomplete menu parity with
// artifact comments (<MentionMenu>, word boundaries, code exclusion, keyboard &
// touch navigation, personalized Assistant handle + @Assistant fallback, roles
// before sessions with role-wins-on-collision, upward anchoring on 390px mobile).
import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  AI_FRONTIER_MODELS_FLAG,
  type BusAgent,
  type BusRole,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_FLAG,
  LIBRARY_THREAD_FLAG,
  type LibraryThread,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks/fixtures";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import type { LibraryDestination } from "../src/library/assistant/LibraryAssistant";
import { LibraryAssistant } from "../src/library/assistant/LibraryAssistantSwitch";
import {
  buildLibraryMentionPool,
  libraryMentionToken,
  matchLibraryMentionPool,
  replaceLibraryMentionToken,
} from "../src/library/assistant/libraryRecipients";
import { mentionMenuPos } from "../src/viewer/comments/asks";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

const nowIso = () => new Date().toISOString();

const libraryDest: LibraryDestination = {
  label: "Library",
  readOnly: false,
};

const emptyThread = (): LibraryThread => ({
  status: "idle",
  entries: [],
  hasEarlier: false,
  summarized: false,
  draft: null,
  steps: [],
  pending: [],
  unread: false,
  empty: true,
});

const makeMe = (hosted: boolean, personalized = false) => ({
  ...fixtures.me,
  busOn: true,
  canConnect: true,
  user: { ...fixtures.me.user, role: "owner" as const },
  instance: {
    ...fixtures.me.instance,
    hosted,
    ...(hosted
      ? { billing: { tier: "solo" as const, status: "active" as const } }
      : {}),
  },
  flags: {
    ...fixtures.me.flags,
    [HOSTED_AI_FLAG]: true,
    [LIBRARY_THREAD_FLAG]: true,
    [AI_FRONTIER_MODELS_FLAG]: hosted,
    [AI_ASSISTANT_PERSONALIZATION_FLAG]: personalized,
  },
});

const makeRole = (overrides: Partial<BusRole> & { name: string }): BusRole => ({
  id: `role-${overrides.name.toLowerCase().replace(/\s+/g, "-")}`,
  namespace: "project",
  agentId: `agent-${overrides.name.toLowerCase().replace(/\s+/g, "-")}`,
  holderName: overrides.name,
  holderLinked: true,
  vacant: false,
  lastHolderName: null,
  freedAt: null,
  setAt: nowIso(),
  ...overrides,
});

const makeAgent = (
  overrides: Partial<BusAgent> & { name: string },
): BusAgent => ({
  id: `agent-${overrides.name.toLowerCase().replace(/\s+/g, "-")}`,
  namespace: "project",
  kind: "claude-code",
  product: "Claude Code",
  machineId: "mach-1",
  machineLabel: "MacBook",
  global: false,
  state: "live",
  running: true,
  since: null,
  startedAt: nowIso(),
  updatedAt: nowIso(),
  ...overrides,
});

describe("libraryMentionToken, matchLibraryMentionPool & replaceLibraryMentionToken (#6148)", () => {
  it("opens on word-boundary @ and rejects emails and inline/fenced code", () => {
    expect(libraryMentionToken("@", 1)).toEqual({ query: "", start: 0 });
    expect(libraryMentionToken("@M", 2)).toEqual({ query: "M", start: 0 });
    expect(libraryMentionToken("Hey @Man", 8)).toEqual({
      query: "Man",
      start: 4,
    });
    expect(libraryMentionToken("Line 1\n@Des", 11)).toEqual({
      query: "Des",
      start: 7,
    });
    expect(libraryMentionToken("(@Pro", 5)).toEqual({ query: "Pro", start: 1 });
    expect(libraryMentionToken("`code` @Man", 11)).toEqual({
      query: "Man",
      start: 7,
    });
    expect(libraryMentionToken("```\nfoo\n```\n@Man", 16)).toEqual({
      query: "Man",
      start: 12,
    });

    // Non-word boundary / emails must never open the menu.
    expect(libraryMentionToken("foo@bar", 7)).toBeNull();
    expect(libraryMentionToken("a@b.com", 7)).toBeNull();
    expect(libraryMentionToken("hello@", 6)).toBeNull();

    // Closed inline code, unclosed inline code, and closed/unclosed fenced code blocks.
    expect(libraryMentionToken("`@Man`", 5)).toBeNull();
    expect(libraryMentionToken("Use `hi @Man` here", 12)).toBeNull();
    expect(libraryMentionToken("`@Man", 5)).toBeNull();
    expect(libraryMentionToken("Use `hi @Man", 12)).toBeNull();
    expect(libraryMentionToken("```\n@Man\n```", 8)).toBeNull();
    expect(libraryMentionToken("```ts\n@Man", 10)).toBeNull();
    expect(libraryMentionToken("~~~\n@Man", 8)).toBeNull();
  });

  it("orders Built-in Assistant first, then Roles before Sessions, with role-wins-on-collision and @Assistant fallback", () => {
    const roles: BusRole[] = [
      makeRole({ name: "Manager", agentId: "mgr-1" }),
      makeRole({ name: "Design", agentId: "des-1", awayHolder: true }),
      makeRole({ name: "OA Design", agentId: "oad-1" }),
    ];
    const agents: BusAgent[] = [
      makeAgent({ id: "mgr-1", name: "Manager", role: "Manager" }),
      // Session colliding with role "Manager" must be dropped (role wins).
      makeAgent({ id: "shadow-mgr", name: "Manager", namespace: "other" }),
      makeAgent({ id: "des-1", name: "Design", role: "Design", state: "away" }),
      makeAgent({ id: "oad-1", name: "OA Design", role: "OA Design" }),
      makeAgent({ id: "spec-1", name: "AlphaBot" }),
      makeAgent({ id: "oa-mgr", name: "oa-manager" }),
      makeAgent({
        id: "auto-1",
        name: "agy-2",
        kind: "antigravity",
        unnamed: true,
      }),
    ];
    const pool = buildLibraryMentionPool(roles, agents, {
      handle: "Nova",
      displayHandle: "@Nova",
      fallbackHandle: HOSTED_AI_AGENT_HANDLE,
      avatar: { kind: "animal", animal: "fox", color: 2 },
      updatedAt: nowIso(),
    });

    // Bare "@" lists Built-in Assistant, then online Roles (alphabetical), then away Roles, then Sessions.
    const all = matchLibraryMentionPool(pool, "");
    expect(all?.map((e) => e.name)).toEqual([
      "Nova",
      "Manager",
      "OA Design",
      "Design",
      "AlphaBot",
      "oa-manager",
    ]);

    // Strict prefix filtering: "@m" matches Manager and excludes substring-only "oa-manager".
    expect(matchLibraryMentionPool(pool, "m")?.map((e) => e.name)).toEqual([
      "Manager",
    ]);
    expect(matchLibraryMentionPool(pool, "oa")?.map((e) => e.name)).toEqual([
      "OA Design",
      "oa-manager",
    ]);

    // Fallback alias "@Assistant" matches personalized "@Nova" by prefix, not substring.
    expect(matchLibraryMentionPool(pool, "Ass")?.map((e) => e.name)).toEqual([
      "Nova",
    ]);
    expect(matchLibraryMentionPool(pool, "ss")?.map((e) => e.name)).toEqual([]);
    expect(matchLibraryMentionPool(pool, "Nov")?.map((e) => e.name)).toEqual([
      "Nova",
    ]);

    // Finished mention closes the menu; prefix of multi-word name stays open.
    expect(matchLibraryMentionPool(pool, "Manager ")).toBeNull();
    expect(matchLibraryMentionPool(pool, "Nova ")).toBeNull();
    expect(matchLibraryMentionPool(pool, "Assistant ")).toBeNull();
    expect(matchLibraryMentionPool(pool, "OA ")?.map((e) => e.name)).toEqual([
      "OA Design",
    ]);
  });

  it("replaces active @query range (including mid-token suffix) preserving surrounding prose and punctuation", () => {
    expect(
      replaceLibraryMentionToken("Hey @M please check", 4, 6, "Manager"),
    ).toEqual({
      next: "Hey @Manager please check",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 6,
    });
    // Mid-token caret: Hey @ma|n please -> Hey @Manager please (no stray suffix "n").
    expect(
      replaceLibraryMentionToken("Hey @man please", 4, 7, "Manager"),
    ).toEqual({
      next: "Hey @Manager please",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 8,
    });
    // Mid-token caret on both sides of an internal dot: @ma|.dev and @ma.|dev.
    expect(
      replaceLibraryMentionToken("Hey @ma.dev please", 4, 7, "Manager"),
    ).toEqual({
      next: "Hey @Manager please",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 11,
    });
    expect(
      replaceLibraryMentionToken("Hey @ma.dev please", 4, 8, "Manager"),
    ).toEqual({
      next: "Hey @Manager please",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 11,
    });
    // Mid-token caret preserves following terminal punctuation.
    expect(
      replaceLibraryMentionToken("Hey @man, please", 4, 7, "Manager"),
    ).toEqual({
      next: "Hey @Manager , please",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 8,
    });
    expect(
      replaceLibraryMentionToken("Hey @man. Next", 4, 7, "Manager"),
    ).toEqual({
      next: "Hey @Manager . Next",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 8,
    });
    expect(
      replaceLibraryMentionToken("Hey @ma. Next", 4, 7, "Manager"),
    ).toEqual({
      next: "Hey @Manager . Next",
      caret: 13,
      insertedToken: "@Manager ",
      replacedEnd: 7,
    });
    expect(replaceLibraryMentionToken("@OA", 0, 3, "OA Design")).toEqual({
      next: '@"OA Design" ',
      caret: 13,
      insertedToken: '@"OA Design" ',
      replacedEnd: 3,
    });
    expect(
      replaceLibraryMentionToken("Hi @M\nnext line", 3, 5, "Manager"),
    ).toEqual({
      next: "Hi @Manager \nnext line",
      caret: 12,
      insertedToken: "@Manager ",
      replacedEnd: 5,
    });
  });

  it("anchors upward above composer on 390px mobile keyboard viewport with preferAbove", () => {
    const pos = mentionMenuPos(
      { top: 340, bottom: 440, left: 12, width: 366 },
      {
        innerWidth: 390,
        innerHeight: 844,
        vvTop: 0,
        vvLeft: 0,
        vvWidth: 390,
        vvHeight: 480,
      },
      { top: 0, left: 0 },
      false,
      true,
    );
    expect(pos.transform).toBe("translateY(-100%)");
    expect(pos.top).toBe(336);
    expect(pos.maxHeight).toBe(328);
    expect(pos.width).toBe(366);
    expect(pos.left).toBe(12);
  });
});

describe.each([
  { label: "hosted (HOSTED=1)", hosted: true },
  { label: "self-hosted", hosted: false },
])(
  "Library @Assistant <MentionMenu> integration — $label (#6148)",
  ({ hosted }) => {
    const setup = (opts?: { personalized?: boolean }) => {
      const personalized = opts?.personalized ?? false;
      const sentPayloads: Record<string, unknown>[] = [];
      const roles: BusRole[] = [
        makeRole({
          name: "Manager",
          agentId: "mgr-1",
          product: "Claude Code",
          machineLabel: "MacBook",
        }),
        makeRole({
          name: "Design",
          agentId: "des-1",
          product: "Antigravity",
          machineLabel: "Studio",
        }),
      ];
      const agents: BusAgent[] = [
        makeAgent({
          id: "mgr-1",
          name: "Manager",
          role: "Manager",
          linked: true,
          animal: { id: "owl", color: 3 },
        }),
        // Shadowing session with same name as role must not duplicate Manager.
        makeAgent({
          id: "mgr-shadow",
          name: "Manager",
          namespace: "other",
        }),
        makeAgent({
          id: "des-1",
          name: "Design",
          role: "Design",
        }),
        makeAgent({
          id: "session-1",
          name: "AlphaHelper",
          product: "Codex",
          machineLabel: "DevBox",
        }),
        makeAgent({
          id: "session-oa-mgr",
          name: "oa-manager",
          product: "Claude Code",
          machineLabel: "DevBox",
        }),
      ];

      server.use(
        http.get("*/api/v1/assistant/thread", () =>
          HttpResponse.json(emptyThread()),
        ),
        http.get("*/api/v1/bus/roles", () =>
          HttpResponse.json({ roles, proposals: [], live: true }),
        ),
        http.get("*/api/v1/bus/agents", () =>
          HttpResponse.json({ agents, live: true, droppedNotices: 0 }),
        ),
        http.get(`*${R.assistantIdentity}`, () =>
          HttpResponse.json(
            personalized
              ? {
                  handle: "Nova",
                  displayHandle: "@Nova",
                  fallbackHandle: HOSTED_AI_AGENT_HANDLE,
                  avatar: { kind: "animal", animal: "fox", color: 2 },
                  updatedAt: nowIso(),
                }
              : {
                  handle: null,
                  displayHandle: HOSTED_AI_AGENT_HANDLE,
                  fallbackHandle: HOSTED_AI_AGENT_HANDLE,
                  avatar: { kind: "default" },
                  updatedAt: null,
                },
          ),
        ),
        http.get(`*${R.assistantModel}`, () =>
          HttpResponse.json({
            model: "deepseek/deepseek-v4.1-flash",
            updatedAt: null,
          }),
        ),
        http.post("*/api/v1/assistant/thread/messages", async ({ request }) => {
          sentPayloads.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.json(
            { id: "msg-1", status: "sent" },
            { status: 202 },
          );
        }),
      );

      lastClient.setQueryData(qk.me, makeMe(hosted, personalized));
      const onOpenChange = vi.fn();
      render(
        <LibraryAssistant
          destination={libraryDest}
          docs
          slides
          open
          onOpenChange={onOpenChange}
          hidden={false}
          onCreated={vi.fn()}
        />,
        { wrapper },
      );

      return { sentPayloads, onOpenChange };
    };

    it("opens on @ and @prefix, lists Assistant then Roles before Sessions, navigates via keyboard, inserts token without submitting, and updates mirror + WhoIsNotified", async () => {
      const { sentPayloads } = setup();
      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Assistant",
      )) as HTMLTextAreaElement;
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busAgents)).toBeTruthy(),
      );

      // Type "@" -> menu opens with exact group ordering.
      input.focus();
      fireEvent.change(input, {
        target: { value: "@", selectionStart: 1, selectionEnd: 1 },
      });

      const listbox = await screen.findByRole("listbox");
      const options = within(listbox).getAllByRole("option");
      expect(options.map((o) => o.textContent)).toEqual([
        expect.stringContaining("@Assistant"),
        expect.stringContaining("@Design"),
        expect.stringContaining("@Manager"),
        expect.stringContaining("@AlphaHelper"),
        expect.stringContaining("@oa-manager"),
      ]);
      // Hosted vs self-hosted model badge + footer copy parity, zero em dashes or vendor names.
      expect(listbox.textContent).toContain(
        hosted
          ? "Hosted · DeepSeek v4.1 Flash"
          : "Self-hosted · DeepSeek v4.1 Flash",
      );
      expect(listbox.textContent).not.toContain("—");
      expect(listbox.textContent).not.toMatch(
        /\b(Cloudflare|Workers AI|D1|R2|KV)\b/i,
      );
      if (!hosted) {
        expect(listbox.textContent).toContain("Using your self-hosted AI");
      }

      // Strict prefix filtering: "@M" matches only @Manager and excludes @oa-manager.
      fireEvent.change(input, {
        target: { value: "@M", selectionStart: 2, selectionEnd: 2 },
      });
      expect(
        within(screen.getByRole("listbox")).getAllByRole("option"),
      ).toHaveLength(1);
      expect(screen.getByRole("option")).toHaveTextContent("@Manager");

      // Back to "@" and navigate via ArrowDown -> ArrowDown (Design -> Manager) -> Enter.
      fireEvent.change(input, {
        target: { value: "@", selectionStart: 1, selectionEnd: 1 },
      });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        within(screen.getByRole("listbox")).getAllByRole("option")[1],
      ).toHaveAttribute("aria-selected", "true");
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(
        within(screen.getByRole("listbox")).getAllByRole("option")[2],
      ).toHaveAttribute("aria-selected", "true");

      // Enter picks @Manager WITHOUT submitting the form!
      fireEvent.keyDown(input, { key: "Enter" });
      expect(input.value).toBe("@Manager ");
      expect(input.selectionStart).toBe(9);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(sentPayloads).toHaveLength(0);

      // LibraryMentionMirror highlights @Manager immediately.
      const mirror = document.querySelector("[data-oa-mirror]");
      expect(mirror?.querySelector('[data-oa-pill=""]')?.textContent).toBe(
        "@Manager",
      );

      // WhoIsNotified updates to Manager.
      const notifyTrigger = panel.getByRole("button", {
        name: "Who is notified",
      });
      fireEvent.pointerDown(notifyTrigger);
      fireEvent.click(notifyTrigger);
      expect(
        await screen.findByRole("menuitemcheckbox", { name: /Manager/ }),
      ).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      // With menu closed, Ctrl+Enter submits normally.
      fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
      await waitFor(() => expect(sentPayloads).toHaveLength(1));
      expect(sentPayloads[0]).toEqual(
        expect.objectContaining({
          prompt: "@Manager",
          targets: [{ name: "Manager", namespace: "project" }],
        }),
      );
    });

    it("supports Tab selection, mouse/touch click preservation of surrounding text, Escape without closing dialog, and blur dismissal", async () => {
      const { onOpenChange, sentPayloads } = setup();
      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Assistant",
      )) as HTMLTextAreaElement;
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );

      // Mid-token Tab replaces full active word without leaving a suffix.
      input.focus();
      fireEvent.change(input, {
        target: {
          value: "Hey @man please check",
          selectionStart: 7,
          selectionEnd: 7,
        },
      });
      input.setSelectionRange(7, 7);
      expect(screen.getByRole("listbox")).toBeTruthy();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input.value).toBe("Hey @Manager please check");
      expect(input.selectionStart).toBe(13);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(sentPayloads).toHaveLength(0);

      // IME composition must not hijack ArrowDown/ArrowUp/Enter/Tab.
      fireEvent.change(input, {
        target: { value: "@", selectionStart: 1, selectionEnd: 1 },
      });
      expect(screen.getByRole("listbox")).toBeTruthy();
      for (const key of ["ArrowDown", "ArrowUp", "Enter", "Tab"] as const) {
        const ev = new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        });
        input.dispatchEvent(ev);
        expect(ev.defaultPrevented, `IME ${key} should not be canceled`).toBe(
          false,
        );
      }
      const key229 = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(key229);
      expect(key229.defaultPrevented).toBe(false);
      expect(
        within(screen.getByRole("listbox")).getAllByRole("option")[0],
      ).toHaveAttribute("aria-selected", "true");
      expect(input.value).toBe("@");

      // Mouse/touch selection via mousedown keeps focus and preserves surrounding text.
      fireEvent.change(input, {
        target: {
          value: "Check @Alp next",
          selectionStart: 10,
          selectionEnd: 10,
        },
      });
      const opt = screen.getByRole("option", { name: /@AlphaHelper/ });
      fireEvent.mouseDown(opt);
      expect(input.value).toBe("Check @AlphaHelper next");
      expect(input.selectionStart).toBe(19);
      expect(document.activeElement).toBe(input);

      // Escape dismisses MentionMenu WITHOUT closing the dialog.
      fireEvent.change(input, {
        target: { value: "@M", selectionStart: 2, selectionEnd: 2 },
      });
      expect(screen.getByRole("listbox")).toBeTruthy();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
      expect(screen.getByRole("dialog")).toBeTruthy();

      // Blur dismisses MentionMenu without closing dialog.
      fireEvent.change(input, {
        target: { value: "@M @D", selectionStart: 5, selectionEnd: 5 },
      });
      expect(screen.getByRole("listbox")).toBeTruthy();
      fireEvent.blur(input, { relatedTarget: null });
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
    });

    it("does not open inside emails or inline/fenced code", async () => {
      setup();
      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Assistant",
      )) as HTMLTextAreaElement;
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );

      for (const [value, caret] of [
        ["email leo@example.com", 14],
        ["a@b", 3],
        ["use `@Man` inline", 9],
        ["use `hi @Man", 12],
        ["```\n@Man\n```", 8],
        ["```ts\n@Man", 10],
      ] as const) {
        fireEvent.change(input, {
          target: { value, selectionStart: caret, selectionEnd: caret },
        });
        expect(screen.queryByRole("listbox"), value).toBeNull();
      }
    });

    it("shows personalized Assistant @handle, avatar, and @Assistant fallback alias (#6108)", async () => {
      setup({ personalized: true });
      const panel = within(screen.getByRole("dialog"));
      const input = (await panel.findByLabelText(
        "Message @Nova",
      )) as HTMLTextAreaElement;
      await waitFor(() =>
        expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
      );

      // Typing @Ass matches personalized @Nova via fallback alias.
      input.focus();
      fireEvent.change(input, {
        target: { value: "@Ass", selectionStart: 4, selectionEnd: 4 },
      });
      const opt = await screen.findByRole("option");
      expect(opt).toHaveTextContent("@Nova");
      expect(opt).toHaveTextContent("Matched fallback alias @Assistant");
      expect(opt.querySelector('[data-avatar-kind="animal"]')).toBeTruthy();

      // Picking inserts canonical @Nova token highlighted by LibraryMentionMirror.
      fireEvent.keyDown(input, { key: "Enter" });
      expect(input.value).toBe("@Nova ");
      expect(
        document.querySelector('[data-oa-mirror] [data-oa-pill=""]')
          ?.textContent,
      ).toBe("@Nova");
    });

    it("positions MentionMenu upward above the composer at 390px mobile viewport without clipping", async () => {
      const origInnerW = window.innerWidth;
      const origInnerH = window.innerHeight;
      const origVV = window.visualViewport;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 390,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 844,
      });
      Object.defineProperty(window, "visualViewport", {
        configurable: true,
        value: Object.assign(new EventTarget(), {
          width: 390,
          height: 480,
          offsetTop: 0,
          offsetLeft: 0,
          scale: 1,
        }),
      });

      try {
        setup();
        const panel = within(screen.getByRole("dialog"));
        const input = (await panel.findByLabelText(
          "Message @Assistant",
        )) as HTMLTextAreaElement;
        const form = input.closest("form") as HTMLFormElement;
        vi.spyOn(form, "getBoundingClientRect").mockReturnValue({
          top: 340,
          bottom: 444,
          left: 12,
          right: 378,
          width: 366,
          height: 104,
          x: 12,
          y: 340,
          toJSON: () => ({}),
        });

        await waitFor(() =>
          expect(lastClient.getQueryData(qk.busRoles)).toBeTruthy(),
        );

        input.focus();
        fireEvent.change(input, {
          target: { value: "@", selectionStart: 1, selectionEnd: 1 },
        });

        const listbox = await screen.findByRole("listbox");
        expect(listbox.closest("[data-mention-menu]")).toBeTruthy();
        expect(listbox.style.transform).toBe("translateY(-100%)");
        expect(listbox.style.top).toBe("336px");
        expect(listbox.style.width).toBe("366px");
        expect(Number.parseFloat(listbox.style.maxHeight)).toBeLessThanOrEqual(
          328,
        );
      } finally {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: origInnerW,
        });
        Object.defineProperty(window, "innerHeight", {
          configurable: true,
          value: origInnerH,
        });
        Object.defineProperty(window, "visualViewport", {
          configurable: true,
          value: origVV,
        });
      }
    });
  },
);
