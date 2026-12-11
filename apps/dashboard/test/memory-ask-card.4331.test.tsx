import {
  type ArtifactSummary,
  type CommentAuthor,
  type CommentThread,
  DEFAULT_RUNTIME_FLAGS,
  viewerPath,
} from "@oa/shared";
import { createHandlers, fixtures } from "@oa/shared/mocks";
import { render, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { MemoryAlwaysOnAskCard } from "../src/folders/MemoryAlwaysOnAskCard";
import { installHarness, mount, server } from "./harness";

vi.mock("../src/viewer/bridge", () => ({
  createBridge: () => ({
    dispose: vi.fn(),
    requestThumbnail: vi.fn(),
    setTheme: vi.fn(),
    setArtifact: vi.fn(),
  }),
}));

installHarness();

const BASE_ARTIFACT = fixtures.artifacts[0] as ArtifactSummary;

function setFlags(flags: Partial<typeof DEFAULT_RUNTIME_FLAGS>) {
  server.use(
    ...createHandlers({ flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags } }),
  );
}

/** Manager: a linked agent whose real face is a purple-palette jellyfish. */
const MANAGER: CommentAuthor = {
  kind: "agent",
  id: "g:manager",
  name: "Manager",
  product: "Antigravity",
  linked: true,
  animal: { id: "jellyfish", color: 5 },
  for: "Leo Urbina",
  role: { name: "Manager", machine: "leonardos-macbook-pro" },
  me: false,
};

const HARDCODED_OWL_PATH =
  "M5 9.5V4l3.5 2.5h7L19 4v5.5c0 6-3 10.5-7 10.5s-7-4.5-7-10.5z";

function expectNoHardcodedOwl(root: HTMLElement) {
  expect(root.innerHTML).not.toMatch(/2b6cb0/i);
  expect(root.innerHTML).not.toMatch(/rgb\(43,\s*108,\s*176\)/);
  expect(root.querySelector(`path[d="${HARDCODED_OWL_PATH}"]`)).toBeNull();
  expect(root.querySelector(".oa-mem-ask-tile")).toBeNull();
}

const baseProps = {
  agentName: "Manager",
  ruleText: "Keep replies brief.",
  ruleChars: 19,
  currentAlwaysOnChars: 920,
};

describe("#4331 MemoryAlwaysOnAskCard: standalone header", () => {
  it("draws the real author's animal avatar and colour, never the hardcoded blue owl", () => {
    const { container } = render(
      <MemoryAlwaysOnAskCard {...baseProps} author={MANAGER} />,
    );
    const card = container.querySelector(
      "[data-memory-always-on-ask]",
    ) as HTMLElement;
    const meta = card.querySelector(".oa-mem-ask-meta") as HTMLElement;
    expect(meta).not.toBeNull();
    expect(meta.textContent).toMatch(/Manager asks you · just now/);
    const face = meta.querySelector('[data-avatar="agent"]') as HTMLElement;
    expect(face).not.toBeNull();
    expect(face.dataset.animal).toBe("jellyfish");
    expect(face.dataset.linked).toBe("true");
    expect(face.style.backgroundColor).toBe("var(--oa-presence-5)");
    expect(card.dataset.boxed).toBe("true");
    expectNoHardcodedOwl(card);
  });

  it("draws the dashed robot for an unlinked agent and no tile at all without an author", () => {
    const unlinked: CommentAuthor = {
      kind: "agent",
      id: "g:x",
      name: "Helper",
      me: false,
    };
    const a = render(
      <MemoryAlwaysOnAskCard
        {...baseProps}
        agentName="Helper"
        author={unlinked}
      />,
    );
    const robot = a.container.querySelector(
      '.oa-mem-ask-meta [data-avatar="agent"]',
    ) as HTMLElement;
    expect(robot.dataset.linked).toBe("false");
    expectNoHardcodedOwl(a.container);
    a.unmount();

    const b = render(<MemoryAlwaysOnAskCard {...baseProps} />);
    const meta = b.container.querySelector(".oa-mem-ask-meta") as HTMLElement;
    expect(meta.textContent).toMatch(/Manager asks you/);
    expect(meta.querySelector("[data-avatar]")).toBeNull();
    expectNoHardcodedOwl(b.container);
  });
});

describe("#4331 MemoryAlwaysOnAskCard: embedded in a comment thread", () => {
  it("from={false} boxed={false} drops the duplicate header and the nested card chrome", () => {
    const { container } = render(
      <MemoryAlwaysOnAskCard
        {...baseProps}
        author={MANAGER}
        from={false}
        boxed={false}
      />,
    );
    const card = container.querySelector(
      "[data-memory-always-on-ask]",
    ) as HTMLElement;
    expect(card.querySelector(".oa-mem-ask-meta")).toBeNull();
    expect(card.textContent).not.toMatch(/asks you/);
    expect(card.querySelector("[data-avatar]")).toBeNull();
    expect(card.dataset.boxed).toBe("false");
    expect(card.classList.contains("oa-mem-ask-card-bare")).toBe(true);
    // The question, rule and options still render.
    expect(
      within(card).getByText("Add this rule to your Always-on global memory?"),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("button", { name: /Add to Always-on/ }),
    ).toBeInTheDocument();
    expectNoHardcodedOwl(card);
  });

  it("the real comment thread owns one header: the author's own jellyfish, no nested 'asks you' row", async () => {
    setFlags({ "memory.enabled": true });
    const meTarget = {
      kind: "user" as const,
      id: fixtures.me.user.id,
      name: fixtures.me.user.name ?? "Leo",
      me: true,
    };
    const thread: CommentThread = {
      id: "ThrMem4331000001",
      version: 1,
      anchor: { kind: "note" },
      status: "open",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      comments: [
        {
          id: "CmtMem4331000001",
          author: MANAGER,
          body: "",
          createdAt: "2026-12-10T00:00:00.000Z",
          editedAt: null,
          typed: false,
          can: { edit: false, delete: false },
          ask: {
            question: "Add this rule to your Always-on global memory?",
            memoryProposal: {
              kind: "always_on_memory",
              ruleText: "Run **pnpm check-no-sleeps** before `git push`.",
              ruleChars: 46,
              currentAlwaysOnChars: 920,
              options: {
                always: "opt-always",
                regular: "opt-regular",
                discard: "opt-discard",
              },
            },
            options: [
              { id: "opt-always", label: "Add to Always-on" },
              { id: "opt-regular", label: "Save as regular memory" },
              { id: "opt-discard", label: "Don't save" },
            ],
            to: [meTarget],
            decider: meTarget,
            role: "decide",
            closed: false,
          },
        },
      ],
    };
    server.use(
      http.get(`*/api/v1/artifacts/${BASE_ARTIFACT.id}/comments`, () =>
        HttpResponse.json({ threads: [thread], open: 1, truncated: false }),
      ),
    );

    mount(`${viewerPath(BASE_ARTIFACT.id)}?panel=open&tab=comments`);

    const card = await waitFor(() => {
      const cards = document.querySelectorAll("[data-memory-always-on-ask]");
      expect(cards).toHaveLength(1);
      return cards[0] as HTMLElement;
    });
    // No duplicate header or nested chrome inside the thread.
    expect(card.querySelector(".oa-mem-ask-meta")).toBeNull();
    expect(card.textContent).not.toMatch(/Manager asks you/);
    expect(card.dataset.boxed).toBe("false");
    expectNoHardcodedOwl(card);
    // The thread's own header draws Manager's real face, exactly once.
    const faces = document.querySelectorAll(
      '[data-avatar="agent"][data-animal="jellyfish"]',
    );
    expect(faces.length).toBeGreaterThanOrEqual(1);
    expect(card.querySelector('[data-avatar="agent"]')).toBeNull();
    // ruleText reads as formatted Markdown, not raw syntax.
    const rule = card.querySelector("[data-memory-rule-text]") as HTMLElement;
    expect(rule.querySelector("strong")?.textContent).toBe(
      "pnpm check-no-sleeps",
    );
    expect(rule.querySelector("code")?.textContent).toBe("git push");
    expect(rule.textContent).not.toMatch(/\*\*|`/);
  });
});

describe("#4331 MemoryAlwaysOnAskCard: ruleText Markdown", () => {
  const renderRule = (ruleText: string) => {
    const r = render(
      <MemoryAlwaysOnAskCard
        {...baseProps}
        ruleText={ruleText}
        ruleChars={ruleText.length}
      />,
    );
    return r.container.querySelector("[data-memory-rule-text]") as HTMLElement;
  };

  it("renders **bold** and `inline code` cleanly with no raw asterisks or backticks", () => {
    const rule = renderRule(
      "Always run **pnpm check-no-sleeps** and `tsc --noEmit` before pushing.",
    );
    expect(rule.querySelector("strong")?.textContent).toBe(
      "pnpm check-no-sleeps",
    );
    expect(rule.querySelector("code")?.textContent).toBe("tsc --noEmit");
    expect(rule.textContent).toBe(
      "Always run pnpm check-no-sleeps and tsc --noEmit before pushing.",
    );
    expect(rule.textContent).not.toMatch(/\*\*|`/);
  });

  it("renders lists and newlines as blocks", () => {
    const rule = renderRule("Before publishing:\n- light and dark\n- 390px");
    const items = rule.querySelectorAll("ul > li");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe("light and dark");
    expect(items[1]?.textContent).toBe("390px");
    expect(rule.querySelector("p")?.textContent).toBe("Before publishing:");
  });

  it("never injects raw HTML or script: tags stay literal text", () => {
    const evil =
      '<img src=x onerror="alert(1)"><script>alert(2)</script> **ok** [x](javascript:alert(3))';
    const rule = renderRule(evil);
    expect(rule.querySelector("img")).toBeNull();
    expect(rule.querySelector("script")).toBeNull();
    expect(rule.querySelector("[onerror]")).toBeNull();
    expect(rule.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(rule.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(rule.textContent).toContain("<script>alert(2)</script>");
    expect(rule.querySelector("strong")?.textContent).toBe("ok");
  });
});
