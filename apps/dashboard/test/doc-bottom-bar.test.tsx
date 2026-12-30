import { docFragment } from "@oa/doc-schema";
import {
  ANCHOR_LIMITS,
  type ArtifactAgent,
  COMMENT_BODY_MAX,
  type CommentThread,
} from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ApiClientError, api as apiClient } from "../src/api/client";
import { BUS_POLL_MS } from "../src/api/queries";
import {
  askSubmitNotice,
  buildAskAgentBody,
  extractAskAnchor,
  liveAgentsOf,
  maxAskPromptLength,
  pickDefaultAgent,
  starterPromptsFor,
} from "../src/viewer/doc/DocBottomBar";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import { contentExtensions } from "../src/viewer/doc/extensions";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const noRects = () => Object.assign([], { item: () => null });
Range.prototype.getClientRects ??= noRects as never;
Range.prototype.getBoundingClientRect ??= (() =>
  new DOMRect(0, 0, 0, 0)) as never;

const LIVE_AGENTS: ArtifactAgent[] = [
  {
    key: "agent:product",
    name: "Product",
    online: true,
    state: "online",
    product: "Antigravity",
    machine: "MacBook Pro",
    askState: "listening",
  },
  {
    key: "agent:design",
    name: "Design",
    online: true,
    state: "online",
    product: "Claude Code",
    machine: "MacBook Pro",
    askState: "listening",
  },
  {
    key: "agent:away-codex",
    name: "Codex Away",
    online: false,
    state: "away",
    product: "Codex",
  },
  {
    key: "agent:off-bot",
    name: "Off Bot",
    online: true,
    state: "online",
    askState: "off",
  },
];

function seedParagraph(ydoc: Y.Doc, text: string, origin?: unknown) {
  ydoc.transact(() => {
    const frag = docFragment(ydoc);
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    frag.insert(0, [p]);
  }, origin);
}

function makeThreadResponse(
  id: string,
  body: string,
  extra?: Partial<CommentThread["comments"][number]>,
): CommentThread {
  return {
    id,
    version: 1,
    anchor: { kind: "note" },
    status: "open",
    resolvedBy: null,
    resolvedAt: null,
    createdAt: "2026-12-09T09:00:00.000Z",
    comments: [
      {
        id: `c-${id}`,
        body,
        author: { kind: "user", id: "user-1", name: "Leo", me: true },
        createdAt: "2026-12-09T09:00:00.000Z",
        editedAt: null,
        typed: true,
        can: { edit: true, delete: true },
        ...extra,
      },
    ],
  };
}

function renderDoc(opts: {
  suggestingEnabled: boolean;
  docMode?: "editing" | "suggesting" | "viewing";
  canEdit?: boolean;
  canComment?: boolean;
  canMention?: boolean;
  role?: "edit" | "suggest" | "read";
  title?: string;
  initialText?: string;
  synced?: boolean;
  onAskPosted?: (id: string) => void;
}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { make, made } = fakeProviders();
  const buildTree = (overrides?: Partial<typeof opts>) => {
    const o = { ...opts, ...overrides };
    return (
      <QueryClientProvider client={qc}>
        <DocEditor
          artifactId="doc-4142"
          title={o.title ?? "Q3 Launch Plan"}
          version={2}
          canEdit={o.canEdit ?? true}
          canComment={o.canComment ?? true}
          canMention={o.canMention ?? true}
          viewerId="user-1"
          viewer={{ name: "Leo" }}
          outsider={false}
          suggestingEnabled={o.suggestingEnabled}
          docMode={o.docMode}
          onAskPosted={o.onAskPosted}
          makeProvider={make}
        />
      </QueryClientProvider>
    );
  };
  const res = render(buildTree());
  act(() => {
    made.last?.connect(opts.synced ?? true);
    made.last?.frame(
      JSON.stringify({
        type: "hello",
        role: opts.role ?? "edit",
        bytes: 120,
        cap: 2097152,
        version: 2,
      }),
    );
    if (opts.initialText && made.last?.doc) {
      seedParagraph(made.last.doc, opts.initialText, made.last);
    }
  });
  return {
    ...res,
    qc,
    made,
    rerenderDoc: (overrides: Partial<typeof opts>) =>
      res.rerender(buildTree(overrides)),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DocBottomBar pure helpers", () => {
  it("frames Ask Agent comments per Q1 (suggesting on existing prose, direct on empty doc)", () => {
    expect(
      buildAskAgentBody({
        prompt: "Tighten the rollout timeline",
        targetName: "Product",
        isEmptyDoc: false,
      }),
    ).toBe(
      "@Product Tighten the rollout timeline\n\n_(Please make edits as tracked suggestions.)_",
    );

    expect(
      buildAskAgentBody({
        prompt: "Write a first draft",
        targetName: "Product",
        isEmptyDoc: true,
      }),
    ).toBe(
      "@Product Write a first draft\n\n_(Doc is empty — draft directly.)_",
    );

    // Does not duplicate @Name if user already typed it.
    expect(
      buildAskAgentBody({
        prompt: "@Product polish intro",
        targetName: "Product",
        isEmptyDoc: false,
      }),
    ).toContain(
      "@Product polish intro\n\n_(Please make edits as tracked suggestions.)_",
    );

    // Empty-bus mode posts plain teammate comment without agent framing.
    expect(
      buildAskAgentBody({
        prompt: "Can someone review this?",
        targetName: null,
        isEmptyDoc: false,
      }),
    ).toBe("Can someone review this?");
  });

  it("filters live reachable oa-bus agents and prefers listening pageAgent", () => {
    const live = liveAgentsOf(LIVE_AGENTS);
    expect(live.map((a) => a.key)).toEqual(["agent:product", "agent:design"]);
    expect(pickDefaultAgent(live, "agent:design")?.key).toBe("agent:design");
    expect(pickDefaultAgent(live, "agent:missing")?.key).toBe("agent:product");
    expect(pickDefaultAgent([], "agent:product")).toBeNull();
  });

  it("builds empty-doc starter chips with named vs untitled doc copy", () => {
    expect(starterPromptsFor("Q3 Launch Plan")[0]?.prompt).toBe(
      "Write a first draft for Q3 Launch Plan",
    );
    expect(starterPromptsFor("Untitled")[0]?.prompt).toBe(
      "Write a first draft for this doc",
    );
  });
});

describe("Floating bottom bar flag gate & roles", () => {
  it("flag OFF: preserves top Toolbar, hides floating bottom bar and ignores Cmd/Ctrl+J", () => {
    const { container } = renderDoc({
      suggestingEnabled: false,
      initialText: "Hello world",
    });
    expect(
      screen.getByRole("toolbar", { name: "Formatting" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("toolbar", { name: "Floating bottom bar" }),
    ).toBeNull();
    expect(container.querySelector("[data-ask-trigger]")).toBeNull();

    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
  });

  it("flag ON (Editing): replaces top Toolbar with floating bottom bar and applies formatting", () => {
    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Ship the launch plan",
    });
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    const bottomBar = screen.getByRole("toolbar", {
      name: "Floating bottom bar",
    });
    expect(bottomBar).toBeInTheDocument();
    expect(bottomBar).toHaveAttribute("data-bar-mode", "editing");
    expect(container.querySelector("[data-tool='headings']")).not.toBeNull();
    expect(container.querySelector("[data-tool='bold']")).not.toBeNull();
    expect(container.querySelector("[data-tool='task']")).not.toBeNull();
    expect(container.querySelector("[data-tool='table']")).not.toBeDisabled();
    expect(container.querySelector("[data-tool='image']")).toBeDisabled();
    const mentionBtn = container.querySelector(
      "[data-tool='mention']",
    ) as HTMLButtonElement;
    expect(mentionBtn).not.toBeNull();
    fireEvent.click(mentionBtn);
    expect(container.querySelector(".ProseMirror")?.textContent).toContain("@");
    expect(container.querySelector("[data-ask-trigger]")).not.toBeNull();
  });

  it("flag ON (Commenter in Suggesting): hides direct formatting controls while keeping Ask Agent", () => {
    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "suggesting",
      canEdit: false,
      canComment: true,
      role: "suggest",
      initialText: "Existing prose",
    });
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    const bottomBar = screen.getByRole("toolbar", {
      name: "Floating bottom bar",
    });
    expect(bottomBar).toHaveAttribute("data-bar-mode", "suggesting");
    expect(container.querySelector("[data-tool='bold']")).toBeNull();
    expect(container.querySelector("[data-tool='headings']")).toBeNull();
    expect(container.querySelector("[data-tool='undo']")).not.toBeNull();
    expect(container.querySelector("[data-ask-trigger]")).not.toBeNull();
  });

  it("flag ON (Read-only Viewer / Viewing mode): hides bottom bar and Ask Agent completely", () => {
    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "viewing",
      canEdit: false,
      canComment: false,
      canMention: false,
      role: "read",
      initialText: "Read only text",
    });
    expect(container.querySelector("[data-doc-bottom-dock]")).toBeNull();
    expect(container.querySelector("[data-ask-trigger]")).toBeNull();
    fireEvent.keyDown(window, { key: "j", metaKey: true });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
  });
});

describe("Comment-backed Ask Agent composer", () => {
  it.each([
    "Open-artifacts stargazers artifacts",
    "Open-artifacts stargazers artifact community research specialist",
  ])(
    "keeps the full accessible agent name in the block header for @%s",
    async (name) => {
      vi.spyOn(apiClient, "get").mockImplementation(async (url) =>
        url.includes("/agents")
          ? ([{ ...LIVE_AGENTS[0], name }] as never)
          : ({ id: "doc-4142", pageAgent: null } as never),
      );
      const { container } = renderDoc({
        suggestingEnabled: true,
        initialText:
          "Every frontier lab wants to keep track of these projects.",
      });
      fireEvent.keyDown(window, { key: "j", ctrlKey: true });

      const target = await screen.findByRole("button", {
        name: `Target agent: ${name}`,
      });
      expect(target.querySelector(".oa-ask-target-name")?.textContent).toBe(
        `@${name}`,
      );
      expect(container.querySelector("[data-ask-anchor]")).toHaveTextContent(
        /^Block: "Every frontier lab.*…"$/,
      );
      expect(container.querySelector("[data-ask-q1]")).toHaveTextContent(
        "Suggests edits",
      );
    },
  );

  it("opens on Cmd/Ctrl+J, closes on Escape, and submits anchored comment with @agent mention & Q1 suggesting framing", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return {
        id: "doc-4142",
        pageAgent: { key: "agent:design", name: "Design", me: true },
      } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-ask-1", (body as { body: string }).body),
      );
    const onAskPosted = vi.fn();

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Ship the legacy PDF flow next quarter.",
      onAskPosted,
    });

    // Open with Ctrl+J.
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    const input = await screen.findByLabelText("Ask Agent prompt");
    expect(input).toBeInTheDocument();

    // Defaults to listening pageAgent (@Design) and Q1 "Suggests edits".
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });
    expect(container.querySelector("[data-ask-q1]")).toHaveTextContent(
      "Suggests edits",
    );
    expect(container.querySelector("[data-ask-starters]")).toBeNull();

    // Submit prompt -> posts real comment anchored to caret block with mention & Q1 framing.
    fireEvent.change(input, {
      target: { value: "Tighten the rollout milestones" },
    });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const [method, url, payload] = sendSpy.mock.calls[0] ?? [];
    expect(method).toBe("POST");
    expect(url).toContain("/api/v1/artifacts/doc-4142/comments");
    expect(payload).toMatchObject({
      anchor: {
        kind: "text",
        exact: "Ship the legacy PDF flow next quarter.",
        version: 2,
      },
      mentions: [{ key: "agent:design" }],
    });
    expect((payload as { body: string }).body).toContain(
      "@Design Tighten the rollout milestones",
    );
    expect((payload as { body: string }).body).toContain("tracked suggestions");

    await vi.waitFor(() => {
      expect(onAskPosted).toHaveBeenCalledWith("t-ask-1");
    });
    expect(container.querySelector("[data-ask-status]")).toHaveTextContent(
      "Posted to Comments · routed to @Design",
    );
    expect((input as HTMLInputElement).value).toBe("");

    // Escape dismisses composer cleanly.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
  });

  it("shows empty-doc starter chips, fills prompt on click, and submits Whole doc direct-draft comment", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-empty-1", (body as { body: string }).body),
      );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      title: "Q3 Launch Plan",
      initialText: "",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
    });
    expect(container.querySelector("[data-ask-anchor]")).toHaveTextContent(
      "Whole doc",
    );
    expect(container.querySelector("[data-ask-q1]")).toHaveTextContent(
      "Drafts directly",
    );

    const chips = container.querySelectorAll("[data-starter-chip]");
    expect(chips).toHaveLength(3);
    fireEvent.click(chips[0] as HTMLButtonElement);

    const input = screen.getByLabelText("Ask Agent prompt") as HTMLInputElement;
    expect(input.value).toBe("Write a first draft for Q3 Launch Plan");
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const payload = sendSpy.mock.calls[0]?.[2] as {
      anchor: { kind: string };
      body: string;
      mentions?: { key: string }[];
    };
    expect(payload.anchor).toEqual({ kind: "note" });
    expect(payload.mentions).toEqual([{ key: "agent:product" }]);
    expect(payload.body).toContain("draft directly");
  });

  it("renders empty-bus state cleanly when no live oa-bus agent is available and still posts teammate comment", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) {
        // Only offline/away agents -> zero live agents.
        return [LIVE_AGENTS[2]] as never;
      }
      return { id: "doc-4142", pageAgent: null } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-noagent", (body as { body: string }).body),
      );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Draft section",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    const bar = await screen.findByText(/No live agent connected on/i);
    expect(bar).toBeInTheDocument();
    expect(container.querySelector("[data-ask-target]")).toBeNull();
    expect(
      container.querySelector("a[href='/settings/connections']"),
    ).not.toBeNull();

    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, {
      target: { value: "Please review this section" },
    });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const payload = sendSpy.mock.calls[0]?.[2] as {
      body: string;
      mentions?: unknown;
    };
    expect(payload.body).toBe("Please review this section");
    expect(payload.mentions).toBeUndefined();
  });

  it("shows error banner and preserves typed prompt when posting fails", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });
    vi.spyOn(apiClient, "send").mockRejectedValue(
      new ApiClientError("internal", "Server busy", 500),
    );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Launch notes",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    const input = (await screen.findByLabelText(
      "Ask Agent prompt",
    )) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Keep this draft safe" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    const err = await screen.findByRole("alert");
    expect(err).toBeInTheDocument();
    expect(input.value).toBe("Keep this draft safe");
  });

  it("clears exposed/selectable cached agents immediately when canMention toggles from true to false", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return {
        id: "doc-4142",
        pageAgent: { key: "agent:design", name: "Design", me: true },
      } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-revoked", (body as { body: string }).body),
      );

    const { container, rerenderDoc } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      canMention: true,
      initialText: "Sensitive roadmap",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });

    // Revoke canMention on the same QueryClient — cached agents must vanish immediately.
    rerenderDoc({ canMention: false });
    expect(container.querySelector("[data-ask-target]")).toBeNull();
    expect(container.querySelector("[data-ask-no-target]")).toHaveTextContent(
      "No live agent",
    );

    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "Post without mentions" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const payload = sendSpy.mock.calls[0]?.[2] as {
      body: string;
      mentions?: unknown;
    };
    expect(payload.body).toBe("Post without mentions");
    expect(payload.mentions).toBeUndefined();
  });

  it("keeps an explicit pick over the publisher after closing and reopening Ask Agent", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(
      async (url) =>
        (url.includes("/agents")
          ? LIVE_AGENTS
          : { id: "doc-4142", pageAgent: { key: "agent:product" } }) as never,
    );
    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Review",
    });
    const toggle = () =>
      fireEvent.click(
        container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
      );
    toggle();
    fireEvent.pointerDown(
      await screen.findByLabelText("Target agent: Product"),
    );
    fireEvent.click(await screen.findByText("@Design"));
    await screen.findByLabelText("Target agent: Design");
    toggle();
    expect(screen.queryByLabelText("Ask Agent prompt")).toBeNull();
    toggle();
    expect(await screen.findByLabelText("Target agent: Design")).toBeVisible();
  });

  it("never silently redirects to another agent when an explicitly selected agent goes offline", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-teammates", (body as { body: string }).body),
      );

    const { container, qc } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Architecture review",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
    });

    // Explicitly choose @Design via the dropdown menu.
    fireEvent.pointerDown(
      container.querySelector("[data-ask-target]") as HTMLButtonElement,
    );
    const designOpt = await screen.findByText("@Design");
    fireEvent.click(designOpt);
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });

    // @Design goes offline while @Product remains live.
    act(() => {
      qc.setQueryData(["comment-agents", "doc-4142"], [LIVE_AGENTS[0]]);
    });

    const warn = await screen.findByRole("alert");
    expect(warn).toHaveTextContent(/Selected agent @Design went offline/i);

    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "Review color tokens" } });
    const sendBtn = container.querySelector(
      "[data-ask-send]",
    ) as HTMLButtonElement;
    expect(sendBtn).toBeDisabled();

    // Even forcing a form submit must NEVER silently redirect to @Product.
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(sendSpy).not.toHaveBeenCalled();

    // Explicitly switching to teammates re-enables Send and posts without mentions.
    fireEvent.click(
      container.querySelector("[data-ask-send-teammates]") as HTMLButtonElement,
    );
    expect(sendBtn).not.toBeDisabled();
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const payload = sendSpy.mock.calls[0]?.[2] as {
      body: string;
      mentions?: unknown;
    };
    expect(payload.body).toBe("Review color tokens");
    expect(payload.mentions).toBeUndefined();
  });

  it("reports Waiting for owner approval instead of routed when a mention is held", async () => {
    const heldAgent: ArtifactAgent = {
      key: "agent:other-design",
      name: "Other Design",
      online: true,
      state: "online",
      owner: "Sam",
      askState: "held",
    };
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return [heldAgent] as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });
    vi.spyOn(apiClient, "send").mockImplementation(async (_m, _url, body) =>
      makeThreadResponse("t-held-1", (body as { body: string }).body, {
        requestFacts: [
          {
            key: heldAgent.key,
            status: "waiting_owner",
            lapsesAt: "2026-12-16T09:00:00.000Z",
          },
        ],
      }),
    );

    // Pure helper also honors waiting_owner even when askState wasn't pre-marked held.
    expect(
      askSubmitNotice(
        makeThreadResponse("t-h", "hi", {
          requestFacts: [{ key: "agent:product", status: "waiting_owner" }],
        }),
        LIVE_AGENTS[0] ?? null,
      ),
    ).toBe("Posted to Comments · Waiting for owner approval");

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Shared proposal",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Other Design",
      );
    });

    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "Polish section 2" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-status]")).toHaveTextContent(
        "Waiting for owner approval",
      );
    });
    expect(
      container.querySelector("[data-ask-status]")?.textContent,
    ).not.toMatch(/routed/i);
  });

  it("gates Ask Agent trigger and Cmd/Ctrl+J on room sync so existing docs are never misclassified as empty", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });

    const { container, made } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      synced: false,
    });

    const trigger = container.querySelector(
      "[data-ask-trigger]",
    ) as HTMLButtonElement;
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute("title", "Syncing document…");

    // Clicking the button or pressing Ctrl+J before sync must NOT open Ask Agent.
    fireEvent.click(trigger);
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();

    // Server sync delivers existing document prose -> trigger unlocks and classifies as existing doc.
    act(() => {
      if (made.last?.doc) {
        seedParagraph(
          made.last.doc,
          "Synced existing prose from room.",
          made.last,
        );
      }
      made.last?.completeSync();
    });

    expect(trigger).not.toBeDisabled();
    fireEvent.click(trigger);
    expect(container.querySelector("[data-ask-composer]")).not.toBeNull();
    expect(container.querySelector("[data-ask-q1]")).toHaveTextContent(
      "Suggests edits",
    );
    expect(container.querySelector("[data-ask-starters]")).toBeNull();
  });

  it("computes contiguous exact + suffix on repeated long passages so truncated selections remain unambiguous", () => {
    const sharedPrefix = "A".repeat(ANCHOR_LIMITS.exact);
    const sharedTail = " shared trailing text that matches identically.";
    const p1 = `${sharedPrefix}ALPHA_SECTION_ONE${sharedTail}`;
    const p2 = `${sharedPrefix}BETA_SECTION_TWO${sharedTail}`;
    const editor = new Editor({
      extensions: contentExtensions(),
      content: `<p>${p1}</p><p>${p2}</p>`,
    });
    try {
      // Select entire first long paragraph (from 1 to 1 + p1.length).
      editor.commands.setTextSelection({ from: 1, to: 1 + p1.length });
      const a1 = extractAskAnchor(editor, false);
      expect(a1.kind).toBe("selection");
      if (a1.kind !== "whole") {
        expect(a1.exact).toBe(sharedPrefix);
        expect(a1.suffix.startsWith("ALPHA_SECTION_ONE")).toBe(true);
        expect(p1.includes(`${a1.exact}${a1.suffix}`)).toBe(true);
      }

      // Select entire second long paragraph.
      const p2Start = 1 + p1.length + 2;
      editor.commands.setTextSelection({
        from: p2Start,
        to: p2Start + p2.length,
      });
      const a2 = extractAskAnchor(editor, false);
      expect(a2.kind).toBe("selection");
      if (a2.kind !== "whole") {
        expect(a2.exact).toBe(sharedPrefix);
        expect(a2.suffix.startsWith("BETA_SECTION_TWO")).toBe(true);
        expect(p2.includes(`${a2.exact}${a2.suffix}`)).toBe(true);
        expect(a1.kind !== "whole" && a1.suffix !== a2.suffix).toBe(true);
      }
    } finally {
      editor.destroy();
    }
  });

  it("enforces dynamic max prompt length with validation error and never silently truncates near-max prompts", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return {
        id: "doc-4142",
        pageAgent: { key: "agent:design", name: "Design", me: true },
      } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-max", (body as { body: string }).body),
      );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Existing doc prose",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });

    const maxLen = maxAskPromptLength({
      prompt: "",
      targetName: "Design",
      isEmptyDoc: false,
    });
    expect(maxLen).toBeLessThan(COMMENT_BODY_MAX);

    const input = screen.getByLabelText("Ask Agent prompt") as HTMLInputElement;
    // Catch 5: no native maxLength attribute so oversized pastes are never silently clipped.
    expect(input).not.toHaveAttribute("maxlength");
    expect(input.maxLength).toBe(-1);

    const tooLong = `${"x".repeat(maxLen)}END_KEEP`;
    fireEvent.change(input, { target: { value: tooLong } });

    expect(container.querySelector("[data-ask-char-count]")).toHaveTextContent(
      `${tooLong.length.toLocaleString("en")}/${maxLen.toLocaleString("en")}`,
    );
    expect(
      container.querySelector("[data-ask-length-error]"),
    ).toHaveTextContent(/Prompt exceeds maximum length by 8 characters/i);
    const sendBtn = container.querySelector(
      "[data-ask-send]",
    ) as HTMLButtonElement;
    expect(sendBtn).toBeDisabled();

    // Attempting to submit over-limit prompt must not truncate or post.
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(input.value).toBe(tooLong);

    // Exact maxLen prompt sends intact with zero truncation and fits COMMENT_BODY_MAX.
    const exactMax = `${"y".repeat(maxLen - 8)}END_KEEP`;
    fireEvent.change(input, { target: { value: exactMax } });
    expect(container.querySelector("[data-ask-length-error]")).toBeNull();
    expect(sendBtn).not.toBeDisabled();
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const postedBody =
      (sendSpy.mock.calls[0]?.[2] as { body: string } | undefined)?.body ?? "";
    expect(postedBody.length).toBe(COMMENT_BODY_MAX);
    expect(postedBody).toContain("END_KEEP");
  });

  it("restores focus to Ask Agent button when opened via button, and to editor when opened via Cmd/Ctrl+J", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Focus restoration test",
    });

    const trigger = container.querySelector(
      "[data-ask-trigger]",
    ) as HTMLButtonElement;
    const prose = container.querySelector(".ProseMirror") as HTMLElement;

    // Path 1: opened via toolbar button -> Escape returns focus to Ask Agent trigger button.
    trigger.focus();
    fireEvent.click(trigger);
    const input1 = await screen.findByLabelText("Ask Agent prompt");
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(input1);
    });
    fireEvent.keyDown(input1, { key: "Escape" });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });

    // Path 2: opened via Ctrl+J -> Escape returns focus to the editor.
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    const input2 = await screen.findByLabelText("Ask Agent prompt");
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(input2);
    });
    fireEvent.keyDown(input2, { key: "Escape" });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(prose);
    });
  });

  it("clears already-shown @agent notice and omits @agent when an in-flight POST settles after canMention revocation", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return {
        id: "doc-4142",
        pageAgent: { key: "agent:design", name: "Design", me: true },
      } as never;
    });

    let resolveInFlight: ((value: CommentThread) => void) | null = null;
    let callCount = 0;
    vi.spyOn(apiClient, "send").mockImplementation((_m, _url, body) => {
      callCount++;
      const text = (body as { body: string }).body;
      if (callCount === 1) {
        return Promise.resolve(makeThreadResponse("t-acl-1", text));
      }
      return new Promise<CommentThread>((resolve) => {
        resolveInFlight = resolve;
      });
    });

    const { container, rerenderDoc } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      canMention: true,
      initialText: "ACL notice check",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });

    // Part A: Already-shown @agent notice must disappear immediately on revocation.
    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "First ask" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-status]")).toHaveTextContent(
        "Posted to Comments · routed to @Design",
      );
    });

    rerenderDoc({ canMention: false });
    expect(container.querySelector("[data-ask-status]")).toBeNull();
    expect(container.textContent).not.toContain("@Design");

    // Part B: Re-enable canMention, start an in-flight POST, revoke canMention before it resolves.
    rerenderDoc({ canMention: true });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });
    fireEvent.change(input, { target: { value: "In-flight ask" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(resolveInFlight).not.toBeNull();
    });

    rerenderDoc({ canMention: false });
    await act(async () => {
      resolveInFlight?.(makeThreadResponse("t-acl-2", "@Design In-flight ask"));
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-status]")).toHaveTextContent(
        "Posted to Comments",
      );
    });
    expect(
      container.querySelector("[data-ask-status]")?.textContent,
    ).not.toContain("@Design");
  });

  it("polls live agent roster while composer is open and detects selected agent going offline without cache pokes", async () => {
    vi.useFakeTimers();
    try {
      let agentFetchCount = 0;
      let currentAgents: ArtifactAgent[] = LIVE_AGENTS;
      vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
        if (url.includes("/agents")) {
          agentFetchCount++;
          return currentAgents as never;
        }
        return { id: "doc-4142", pageAgent: null } as never;
      });

      const { container, qc } = renderDoc({
        suggestingEnabled: true,
        docMode: "editing",
        initialText: "Freshness poll test",
      });

      fireEvent.click(
        container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
      );
      // Flush TanStack Query's 0ms notification batch & initial async fetch under fake timers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
      expect(agentFetchCount).toBe(1);

      // Explicitly pick @Design so going offline triggers the offline target warning & disables Send.
      fireEvent.pointerDown(
        container.querySelector("[data-ask-target]") as HTMLButtonElement,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const designOpt = container.ownerDocument.querySelector(
        "[data-ask-agent-opt='agent:design']",
      ) as HTMLElement;
      expect(designOpt).not.toBeNull();
      fireEvent.click(designOpt);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );

      const input = screen.getByLabelText("Ask Agent prompt");
      fireEvent.change(input, { target: { value: "Check spacing" } });
      const sendBtn = container.querySelector(
        "[data-ask-send]",
      ) as HTMLButtonElement;
      expect(sendBtn).not.toBeDisabled();

      // @Design disconnects on the server; advance one live poll interval (no manual cache poke).
      expect(agentFetchCount).toBe(1);
      currentAgents = [LIVE_AGENTS[0] as ArtifactAgent];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUS_POLL_MS);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(agentFetchCount).toBeGreaterThanOrEqual(2);
      expect(qc.getQueryData(["comment-agents", "doc-4142"])).toEqual([
        LIVE_AGENTS[0],
      ]);
      expect(
        container.querySelector("[data-ask-target-offline]"),
      ).toHaveTextContent(/Selected agent @Design went offline/i);
      expect(sendBtn).toBeDisabled();

      // Closing composer stops polling cleanly on unmount.
      fireEvent.keyDown(input, { key: "Escape" });
      expect(container.querySelector("[data-ask-composer]")).toBeNull();
      const countAtClose = agentFetchCount;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUS_POLL_MS * 2);
      });
      expect(agentFetchCount).toBe(countAtClose);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prioritizes server delivery/requestFacts (lapsed, offline, gone, waiting_owner) over cached askState === held", () => {
    const heldAgent: ArtifactAgent = {
      key: "agent:held-1",
      name: "HeldBot",
      online: true,
      state: "online",
      askState: "held",
    };

    // Lapsed request must NOT show "Waiting for owner approval".
    expect(
      askSubmitNotice(
        makeThreadResponse("t-lapsed", "hi", {
          requestFacts: [{ key: heldAgent.key, status: "lapsed" }],
        }),
        heldAgent,
      ),
    ).toBe("Posted to Comments · Request lapsed");

    // Server-reported offline overrides cached askState === "held".
    expect(
      askSubmitNotice(
        makeThreadResponse("t-offline", "hi", {
          requestFacts: [{ key: heldAgent.key, status: "offline" }],
        }),
        heldAgent,
      ),
    ).toBe("Posted to Comments · Agent is offline");

    // Server-reported gone delivery overrides cached askState === "held".
    expect(
      askSubmitNotice(
        makeThreadResponse("t-gone", "hi", {
          mentions: [
            { key: heldAgent.key, name: heldAgent.name, delivery: "gone" },
          ],
        }),
        heldAgent,
      ),
    ).toBe("Posted to Comments · Agent is offline");

    // Server-reported waiting_owner displays waiting copy.
    expect(
      askSubmitNotice(
        makeThreadResponse("t-wait", "hi", {
          requestFacts: [{ key: "agent:product", status: "waiting_owner" }],
        }),
        LIVE_AGENTS[0] ?? null,
      ),
    ).toBe("Posted to Comments · Waiting for owner approval");

    // Fallback to cached askState === "held" only when server reports no explicit status/delivery.
    expect(
      askSubmitNotice(makeThreadResponse("t-fallback", "hi"), heldAgent),
    ).toBe("Posted to Comments · Waiting for owner approval");

    // Explicit server delivery ("delivered") overrides cached askState === "held".
    expect(
      askSubmitNotice(
        makeThreadResponse("t-delivered", "hi", {
          mentions: [
            {
              key: heldAgent.key,
              name: heldAgent.name,
              delivery: "delivered",
            },
          ],
        }),
        heldAgent,
      ),
    ).toBe("Posted to Comments · routed to @HeldBot");
  });

  it("preserves unsent prompt across a temporary synced true -> false -> true disconnect/reconnect cycle", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-reconn", (body as { body: string }).body),
      );

    const { container, made } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Reconnect draft safety test",
      synced: true,
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    const input = (await screen.findByLabelText(
      "Ask Agent prompt",
    )) as HTMLInputElement;
    fireEvent.change(input, {
      target: { value: "Keep this unsent draft intact" },
    });
    const sendBtn = container.querySelector(
      "[data-ask-send]",
    ) as HTMLButtonElement;
    expect(sendBtn).not.toBeDisabled();

    // Temporary disconnect flips synced -> false: composer MUST stay mounted with draft intact.
    act(() => {
      made.last?.disconnect();
    });
    expect(container.querySelector("[data-ask-composer]")).not.toBeNull();
    expect(input.value).toBe("Keep this unsent draft intact");
    expect(
      container.querySelector("[data-ask-reconnecting]"),
    ).toHaveTextContent("Reconnecting document…");
    expect(sendBtn).toBeDisabled();

    // Submitting while disconnected is blocked.
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(sendSpy).not.toHaveBeenCalled();

    // Room reconnects (synced -> true): reconnecting notice clears, draft survives, Send re-enables.
    act(() => {
      made.last?.connect(true);
    });
    expect(container.querySelector("[data-ask-reconnecting]")).toBeNull();
    expect(input.value).toBe("Keep this unsent draft intact");
    expect(sendBtn).not.toBeDisabled();

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    expect(
      (sendSpy.mock.calls[0]?.[2] as { body: string } | undefined)?.body,
    ).toContain("Keep this unsent draft intact");
  });

  it("cancels and guards deferred Escape focus restoration on unmount so destroyed editor throws zero errors", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return { id: "doc-4142", pageAgent: null } as never;
    });

    const queued = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        const id = nextId++;
        queued.set(id, cb);
        return id;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id) => {
        queued.delete(id);
      });

    const { container, unmount } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Unmount after Escape test",
    });

    // Open via Ctrl+J (so Escape targets editor.commands.focus()).
    fireEvent.keyDown(window, { key: "j", ctrlKey: true });
    const input = await screen.findByLabelText("Ask Agent prompt");
    // Flush the open focus RAF.
    for (const [id, cb] of [...queued]) {
      queued.delete(id);
      cb(0);
    }

    // Press Escape -> schedules deferred editor focus restoration.
    fireEvent.keyDown(input, { key: "Escape" });
    expect(container.querySelector("[data-ask-composer]")).toBeNull();
    const pendingCallbacks = [...queued.values()];
    expect(pendingCallbacks.length).toBe(1);

    // Unmount immediately before RAF fires -> must cancel RAF cleanly.
    unmount();
    expect(cancelSpy).toHaveBeenCalled();
    expect(queued.size).toBe(0);

    // Even if the captured RAF callback fires after editor destruction, it must not throw.
    expect(() => {
      for (const cb of pendingCallbacks) cb(0);
    }).not.toThrow();

    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it("clears existing submitError on canMention revocation and sanitizes in-flight rejected POST error", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) return LIVE_AGENTS as never;
      return {
        id: "doc-4142",
        pageAgent: { key: "agent:design", name: "Design", me: true },
      } as never;
    });

    let rejectInFlight: ((err: unknown) => void) | null = null;
    let callCount = 0;
    vi.spyOn(apiClient, "send").mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.reject(
          new ApiClientError("forbidden", "Only answers Sam", 403),
        );
      }
      return new Promise<CommentThread>((_resolve, reject) => {
        rejectInFlight = reject;
      });
    });

    const { container, rerenderDoc } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      canMention: true,
      initialText: "Rejected POST revocation check",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });

    // Part A: Existing submitError containing owner info disappears immediately when canMention is revoked.
    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "Ask private agent" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-error]")).toHaveTextContent(
        "Only answers Sam",
      );
    });

    rerenderDoc({ canMention: false });
    expect(container.querySelector("[data-ask-error]")).toBeNull();
    expect(container.textContent).not.toContain("Only answers Sam");

    // Part B: Re-enable canMention, start an in-flight POST, revoke canMention before it rejects.
    rerenderDoc({ canMention: true });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Design",
      );
    });
    fireEvent.change(input, {
      target: { value: "In-flight ask to private agent" },
    });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(rejectInFlight).not.toBeNull();
    });

    rerenderDoc({ canMention: false });
    await act(async () => {
      rejectInFlight?.(
        new ApiClientError("forbidden", "Only answers Sam", 403),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-error]")).toHaveTextContent(
        "Could not post comment",
      );
    });
    expect(container.textContent).not.toContain("Only answers");
    expect(container.textContent).not.toContain("Sam");
  });

  it("invalidates stale cached agents on failed background poll, keeps polling, and re-enables agent Send after recovery", async () => {
    vi.useFakeTimers();
    try {
      let agentFetchCount = 0;
      let shouldFail = false;
      vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
        if (url.includes("/agents")) {
          agentFetchCount++;
          if (shouldFail) {
            throw new ApiClientError("internal", "Temporary outage", 503);
          }
          return LIVE_AGENTS as never;
        }
        return { id: "doc-4142", pageAgent: null } as never;
      });
      const sendSpy = vi
        .spyOn(apiClient, "send")
        .mockImplementation(async (_m, _url, body) =>
          makeThreadResponse("t-poll-err", (body as { body: string }).body),
        );

      const { container } = renderDoc({
        suggestingEnabled: true,
        docMode: "editing",
        initialText: "Roster poll outage test",
      });

      fireEvent.click(
        container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
      expect(agentFetchCount).toBe(1);

      const input = screen.getByLabelText("Ask Agent prompt");
      fireEvent.change(input, { target: { value: "Draft intro" } });
      const sendBtn = container.querySelector(
        "[data-ask-send]",
      ) as HTMLButtonElement;
      expect(sendBtn).not.toBeDisabled();

      // Next background poll fails -> stale cached agent must NOT stay online and Send must disable.
      shouldFail = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUS_POLL_MS);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(agentFetchCount).toBe(2);
      expect(container.querySelector("[data-ask-target]")).toBeNull();
      expect(
        container.querySelector("[data-ask-agents-error]"),
      ).toHaveTextContent(
        /Could not refresh live agents — retry or send to teammates/i,
      );
      expect(sendBtn).toBeDisabled();
      fireEvent.submit(input.closest("form") as HTMLFormElement);
      expect(sendSpy).not.toHaveBeenCalled();

      // Background polling continues after a transient error and recovers once a subsequent fetch succeeds.
      shouldFail = false;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUS_POLL_MS);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });

      expect(agentFetchCount).toBeGreaterThanOrEqual(3);
      expect(container.querySelector("[data-ask-agents-error]")).toBeNull();
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
      expect(sendBtn).not.toBeDisabled();

      // Trigger another failure and verify user can explicitly choose "send to teammates" to post without mentions.
      shouldFail = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BUS_POLL_MS);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(container.querySelector("[data-ask-agents-error]")).not.toBeNull();
      expect(sendBtn).toBeDisabled();

      fireEvent.click(
        container.querySelector(
          "[data-ask-send-teammates]",
        ) as HTMLButtonElement,
      );
      expect(sendBtn).not.toBeDisabled();
      fireEvent.submit(input.closest("form") as HTMLFormElement);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const payload = sendSpy.mock.calls[0]?.[2] as {
        body: string;
        mentions?: unknown;
        notifyPageAgent?: boolean;
      };
      expect(payload.body).toBe("Draft intro");
      expect(payload.mentions).toBeUndefined();
      expect(payload.notifyPageAgent).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Send disabled and shows Checking live agents… while retrying after an initial roster failure until recovery completes", async () => {
    let agentFetchCount = 0;
    let resolveRetry: ((agents: ArtifactAgent[]) => void) | null = null;
    vi.spyOn(apiClient, "get").mockImplementation((url) => {
      if (url.includes("/agents")) {
        agentFetchCount++;
        if (agentFetchCount === 1) {
          return Promise.reject(
            new ApiClientError("internal", "Initial roster outage", 503),
          );
        }
        return new Promise<ArtifactAgent[]>((resolve) => {
          resolveRetry = resolve;
        }) as never;
      }
      return Promise.resolve({ id: "doc-4142", pageAgent: null }) as never;
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-retry-ok", (body as { body: string }).body),
      );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Initial failure retry safety",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    const input = await screen.findByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "Review release notes" } });

    // Initial fetch fails with no cached data -> Send disabled.
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-agents-error]")).not.toBeNull();
    });
    const sendBtn = container.querySelector(
      "[data-ask-send]",
    ) as HTMLButtonElement;
    expect(sendBtn).toBeDisabled();

    // Click Retry -> query becomes pending with no cached data; Send MUST stay disabled.
    fireEvent.click(
      container.querySelector("[data-ask-retry-agents]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(resolveRetry).not.toBeNull();
      expect(
        container.querySelector("[data-ask-agents-loading]"),
      ).toHaveTextContent("Checking live agents…");
    });
    expect(sendBtn).toBeDisabled();

    // Forcing form submit while retry is pending must not post without the agent.
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(sendSpy).not.toHaveBeenCalled();

    // Once retry resolves with live agents, target appears and Send re-enables.
    await act(async () => {
      resolveRetry?.(LIVE_AGENTS);
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-ask-target]")).toHaveTextContent(
        "@Product",
      );
    });
    expect(container.querySelector("[data-ask-agents-loading]")).toBeNull();
    expect(sendBtn).not.toBeDisabled();

    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    expect(sendSpy.mock.calls[0]?.[2]).toMatchObject({
      mentions: [{ key: "agent:product" }],
    });
  });

  it("unconditionally sends notifyPageAgent: false for explicit teammates choice even when pageAgent metadata is null or unavailable", async () => {
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      if (url.includes("/agents")) {
        throw new ApiClientError("internal", "Roster unavailable", 503);
      }
      // Artifact metadata unavailable (pageAgent absent/null).
      throw new ApiClientError("internal", "Metadata unavailable", 503);
    });
    const sendSpy = vi
      .spyOn(apiClient, "send")
      .mockImplementation(async (_m, _url, body) =>
        makeThreadResponse("t-teammates-nopa", (body as { body: string }).body),
      );

    const { container } = renderDoc({
      suggestingEnabled: true,
      docMode: "editing",
      initialText: "Teammates fallback test",
    });

    fireEvent.click(
      container.querySelector("[data-ask-trigger]") as HTMLButtonElement,
    );
    await vi.waitFor(() => {
      expect(
        container.querySelector("[data-ask-send-teammates]"),
      ).not.toBeNull();
    });

    fireEvent.click(
      container.querySelector("[data-ask-send-teammates]") as HTMLButtonElement,
    );

    const input = screen.getByLabelText("Ask Agent prompt");
    fireEvent.change(input, { target: { value: "For teammates only" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);

    await vi.waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const payload = sendSpy.mock.calls[0]?.[2] as {
      body: string;
      mentions?: unknown;
      notifyPageAgent?: boolean;
    };
    expect(payload.body).toBe("For teammates only");
    expect(payload.mentions).toBeUndefined();
    expect(payload.notifyPageAgent).toBe(false);
  });
});
