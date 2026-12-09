import { docFragment } from "@oa/doc-schema";
import type { ArtifactAgent, CommentThread } from "@oa/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ApiClientError, api as apiClient } from "../src/api/client";
import {
  buildAskAgentBody,
  liveAgentsOf,
  pickDefaultAgent,
  starterPromptsFor,
} from "../src/viewer/doc/DocBottomBar";
import { DocEditor } from "../src/viewer/doc/DocEditor";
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

function seedParagraph(ydoc: Y.Doc, text: string) {
  ydoc.transact(() => {
    const frag = docFragment(ydoc);
    const p = new Y.XmlElement("paragraph");
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    frag.insert(0, [p]);
  });
}

function makeThreadResponse(id: string, body: string): CommentThread {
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
  onAskPosted?: (id: string) => void;
}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const { make, made } = fakeProviders();
  const res = render(
    <QueryClientProvider client={qc}>
      <DocEditor
        artifactId="doc-4142"
        title={opts.title ?? "Q3 Launch Plan"}
        version={2}
        canEdit={opts.canEdit ?? true}
        canComment={opts.canComment ?? true}
        canMention={opts.canMention ?? true}
        viewerId="user-1"
        viewer={{ name: "Leo" }}
        outsider={false}
        suggestingEnabled={opts.suggestingEnabled}
        docMode={opts.docMode}
        onAskPosted={opts.onAskPosted}
        makeProvider={make}
      />
    </QueryClientProvider>,
  );
  act(() => {
    made.last?.connect();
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
      seedParagraph(made.last.doc, opts.initialText);
    }
  });
  return { ...res, qc, made };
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
});
