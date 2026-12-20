import {
  AGENT_ACTIONS_FLAG,
  AgentActionRequestSchema,
  type AgentReceipt,
  type AgentStatus,
  type ArtifactSummary,
  commentHref,
  HOSTED_AI_AGENT_KEY,
  R,
  viewerPath,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import {
  AgentActionHost,
  type AgentController,
  agentBridge,
  mergeAgentRuns,
} from "../src/viewer/agent-actions/AgentActionHost";
import {
  AgentActionSheet,
  linkedRecipient,
} from "../src/viewer/agent-actions/AgentActionSheet";
import {
  AgentRunPill,
  type CancelReview,
} from "../src/viewer/agent-actions/AgentRunPill";
import type { BridgeOptions, createBridge } from "../src/viewer/bridge";
import {
  arts,
  calls,
  installHarness,
  lastClient,
  mount,
  server,
  wrapper,
} from "./harness";

let frame: BridgeOptions | undefined;
vi.mock("../src/viewer/bridge", () => ({
  createBridge: (opts: BridgeOptions) => {
    frame = opts;
    return {
      dispose: vi.fn(),
      requestThumbnail: vi.fn(),
      setTheme: vi.fn(),
      setArtifact: vi.fn(),
      setAgentRun: vi.fn(),
      setAgentStatus: vi.fn(),
    };
  },
}));
installHarness();
const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  frame = undefined;
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.scrollIntoView ??= () => {};
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function () {
  this.open = false;
};

const base = arts.find((a) => a.title === "Landing page");
if (!base) throw new Error("Missing Landing page fixture");
const linked = {
  name: "Codex",
  key: "agent:11111111111111111111111111111111",
  for: "Ada",
  me: true,
  linked: true,
};
const art: ArtifactSummary = {
  ...base,
  currentVersion: 1,
  capabilities: { ...base.capabilities, agent: true },
  linkedAgent: linked,
  pageAgent: {
    ...linked,
    name: "Publisher",
    key: "agent:22222222222222222222222222222222",
  },
};
const time = "2026-12-11T12:00:00.000Z";
const run: AgentReceipt = {
  runId: "123456789ABCDEFG",
  state: "delivered",
  version: 1,
  createdAt: time,
  updatedAt: time,
};
const ready: AgentStatus = { available: true, state: "ready" };
const proposal = AgentActionRequestSchema.parse({
  label: "Add annual savings",
  prompt: "Keep\u202e both\u200b sliders.",
  data: { teamSize: 25, hoursPerMonth: 6, hourlyRate: 75 },
});
const sheet = (
  status: AgentStatus = ready,
  artifact = art,
  viewerId = art.owner.id,
) => {
  const close = vi.fn();
  const sent = vi.fn();
  const controller = new AbortController();
  lastClient.setQueryData(qk.artifact(art.id), artifact);
  const design = {
    ...linked,
    key: "agent:33333333333333333333333333333333",
    name: "Design",
    online: true,
    owner: null,
    startedAt: time,
  };
  server.use(
    http.get(`*${R.artifactAgents(art.id)}`, () =>
      HttpResponse.json([
        design,
        {
          ...design,
          key: "agent:44444444444444444444444444444444",
          name: "Stranger",
          owner: "Alex",
        },
        {
          ...design,
          key: "agent:55555555555555555555555555555555",
          name: "No link",
          linked: false,
        },
      ]),
    ),
  );
  render(
    <AgentActionSheet
      artifact={artifact}
      version={1}
      viewerId={viewerId}
      author={artifact.owner}
      proposal={proposal}
      status={status}
      signal={controller.signal}
      onClose={close}
      onSent={sent}
    />,
    { wrapper },
  );
  return { close, sent };
};

describe("trusted agent review", () => {
  it("uses the reviewed link, sanitizes edits, discloses JSON and rejects a synthetic Send", async () => {
    const posts = calls("POST");
    const { close, sent } = sheet();
    const modal = screen.getByRole("dialog", { name: "Review request" });
    expect(modal).toHaveTextContent("@Codex");
    expect(modal).toHaveTextContent("the three values to Codex.");
    expect(screen.queryByText(/published this version/)).toBeNull();
    const field = screen.getByRole("textbox", { name: "Prompt" });
    expect(field).toHaveValue("Keep both sliders.");
    const send = screen.getByRole("button", { name: "Send" });
    fireEvent.change(field, { target: { value: "  \u202e" } });
    expect(send).toBeDisabled();
    fireEvent.change(field, {
      target: { value: "Add\u200d annual\u2066 savings" },
    });
    expect(field).toHaveValue("Add annual savings");
    fireEvent.click(screen.getByText("Data from this page"));
    expect(modal.querySelector("details")).toHaveAttribute("open");
    expect(modal.querySelector("pre")?.textContent).toBe(
      JSON.stringify(proposal.data, null, 2),
    );
    fireEvent.click(send);
    expect(sent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(close).toHaveBeenCalledOnce();
    expect(posts.filter((p) => p.path === R.agentActions(art.id))).toHaveLength(
      0,
    );
  });
  it("offers only the owner’s own live verified alternatives, without changing the page link", async () => {
    const puts = calls("PUT");
    sheet();
    const select = screen.getByRole("combobox", { name: "Choose agent" });
    const option = await within(select).findByRole("option", {
      name: "@Design",
    });
    expect(within(select).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(select, {
      target: { value: (option as HTMLOptionElement).value },
    });
    expect(screen.getByRole("status")).toHaveTextContent("to Design.");
    expect(puts).toHaveLength(0);
  });
  it("warns about the version author, independent of the selected recipient", () => {
    sheet(ready, {
      ...art,
      owner: { ...art.owner, id: "other", name: "Jamie" },
    });
    expect(screen.getByText(/published this version/)).toHaveTextContent(
      "Jamie published this version.",
    );
    expect(screen.getByText(/Check the instructions and data/)).toBeVisible();
  });
  it("treats hosted @Assistant pageAgent/linkedAgent as unlinked for bus agent actions (#5424)", async () => {
    const hostedPageAgent = {
      key: HOSTED_AI_AGENT_KEY,
      name: "Assistant",
      me: true,
      for: "Ada",
      hosted: true as const,
      linked: true,
    };
    expect(
      linkedRecipient({
        ...art,
        linkedAgent: undefined,
        pageAgent: hostedPageAgent,
      }),
    ).toBeUndefined();
    expect(
      linkedRecipient({
        ...art,
        linkedAgent: hostedPageAgent,
        pageAgent: undefined,
      }),
    ).toBeUndefined();
    expect(
      linkedRecipient({
        ...art,
        linkedAgent: { ...hostedPageAgent, hosted: undefined },
        pageAgent: undefined,
      }),
    ).toBeUndefined();

    const posted: unknown[] = [];
    server.use(
      http.post(`*${R.agentActions(art.id)}`, async ({ request }) => {
        posted.push(await request.json());
        return HttpResponse.json(run, { status: 201 });
      }),
    );
    const { sent } = sheet(
      {
        state: "unlinked",
        available: false,
      },
      { ...art, linkedAgent: hostedPageAgent, pageAgent: hostedPageAgent },
    );
    const select = screen.getByRole("combobox", { name: "Choose agent" });
    expect(select).toHaveValue("");
    const option = (await within(select).findByRole("option", {
      name: "@Design",
    })) as HTMLOptionElement;
    fireEvent.change(select, {
      target: { value: option.value },
    });
    expect(screen.getByRole("status")).toHaveTextContent("to Design.");
    const sendBtn = screen.getByRole("button", { name: "Send" });
    const reactPropsKey = Object.keys(sendBtn).find((k) =>
      k.startsWith("__reactProps$"),
    );
    if (!reactPropsKey) throw new Error("Missing React props on Send button");
    const onClick = (
      sendBtn as unknown as Record<string, { onClick: (e: unknown) => void }>
    )[reactPropsKey]?.onClick;
    act(() => {
      onClick?.({ nativeEvent: { isTrusted: true }, currentTarget: sendBtn });
    });
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(posted[0]).toMatchObject({
      selectedAgent: { key: option.value },
    });
    expect(posted[0]).not.toHaveProperty("agentKey", HOSTED_AI_AGENT_KEY);
  });
  it("prefers the verified publisher if there is no override and warns if the author is unknown", () => {
    const { linkedAgent: _, ...natural } = art;
    render(
      <AgentActionSheet
        artifact={natural}
        version={1}
        viewerId={art.owner.id}
        proposal={{
          label: "Amount saved",
          action: "compute",
          expect: "version",
        }}
        status={ready}
        signal={new AbortController().signal}
        onClose={vi.fn()}
        onSent={vi.fn()}
      />,
      { wrapper },
    );
    expect(screen.getByText("@Publisher", { selector: "bdi" })).toBeVisible();
    expect(
      screen.getByText(/publisher of this version is unknown/),
    ).toBeVisible();
    expect(screen.getByLabelText("Prompt")).toHaveValue("Amount saved");
    fireEvent.click(screen.getByText("Data from this page"));
    expect(screen.getByText(/"action": "compute"/)).toBeVisible();
  });
  it.each(["away", "unlinked"] as const)(
    "copies only the editable prompt for %s",
    async (state) => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });
      const { sent } = sheet(
        { state, available: false },
        { ...art, linkedAgent: state === "unlinked" ? null : linked },
      );
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.getByRole("combobox")).toHaveValue(
        state === "unlinked" ? "" : linked.key,
      );
      fireEvent.change(screen.getByLabelText("Prompt"), {
        target: { value: "Only this" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
      await screen.findByRole("button", { name: "Copied" });
      expect(writeText).toHaveBeenCalledExactlyOnceWith("Only this");
      expect(sent).not.toHaveBeenCalled();
    },
  );
  it("falls back to selecting the editable text if clipboard access is blocked", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error()) },
      configurable: true,
    });
    sheet({ state: "away", available: false });
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    await screen.findByText(/Clipboard blocked/);
    const field = screen.getByLabelText("Prompt") as HTMLTextAreaElement;
    expect(field.selectionEnd - field.selectionStart).toBe(field.value.length);
  });
});

describe("actor-scoped run receipts", () => {
  it.each([
    ["queued", "Queued", true],
    ["held", "Held", true],
    ["delivered", "Delivered", true],
    ["working", "Working", true],
    ["completed", "Completed", false],
    ["failed", "Failed", false],
    ["cancelled", "Cancelled", false],
    ["gone", "Unavailable", false],
  ] as const)("shows %s with the right controls", (state, label, active) => {
    const dismiss = vi.fn();
    render(
      <AgentRunPill
        artifactId={art.id}
        run={{ ...run, state }}
        name="Codex"
        onView={vi.fn()}
        onUpdate={vi.fn()}
        onDismiss={dismiss}
        cancelRef={createRef()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(label);
    expect(!!screen.queryByRole("button", { name: "Cancel" })).toBe(active);
    expect(screen.queryByRole("link")).toBeNull();
    if (state === "held") {
      fireEvent.click(screen.getByRole("button", { name: "Why?" }));
      expect(screen.getByRole("dialog")).toHaveTextContent("requires approval");
    }
    if (!active) {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(dismiss).toHaveBeenCalledOnce();
    }
  });
  it("opens a trusted confirmation for frame cancellation and never auto-posts", async () => {
    const cancelRef = createRef<CancelReview>();
    const posts = calls("POST");
    render(
      <AgentRunPill
        artifactId={art.id}
        run={run}
        name="Codex"
        onView={vi.fn()}
        onUpdate={vi.fn()}
        onDismiss={vi.fn()}
        cancelRef={cancelRef}
      />,
    );
    let result: Promise<unknown> | undefined;
    act(() => {
      result = cancelRef.current?.(run.runId).catch((e) => e.code);
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("already received");
    fireEvent.click(screen.getByRole("button", { name: "Keep running" }));
    await expect(result).resolves.toBe("capability_denied");
    expect(posts).toHaveLength(0);
  });
  it("links only an explicit reply and offers the exact new version", () => {
    const view = vi.fn();
    const props = {
      artifactId: art.id,
      onView: view,
      onUpdate: vi.fn(),
      onDismiss: vi.fn(),
      cancelRef: createRef<CancelReview>(),
    };
    const completed = { ...run, state: "completed" as const };
    const { rerender } = render(
      <AgentRunPill {...props} run={{ ...completed, newVersion: 2 }} />,
    );
    expect(screen.getByText("Published v2")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "View v2" }));
    expect(view).toHaveBeenCalledExactlyOnceWith(2);
    rerender(
      <AgentRunPill {...props} run={{ ...completed, threadId: art.id }} />,
    );
    expect(screen.getByRole("link", { name: "View reply" })).toHaveAttribute(
      "href",
      commentHref(viewerPath(art.id), art.id),
    );
  });
  it("cannot regress a newer socket update with an older GET or POST response", () => {
    const completed = { ...run, state: "completed" as const, newVersion: 2 };
    const working = { ...run, state: "working" as const };
    expect(mergeAgentRuns([working], [run])).toEqual([working]);
    expect(mergeAgentRuns([completed], [run, working])).toEqual([completed]);
  });
  function openReview() {
    const controller = createRef<AgentController>();
    const setAgentRun = vi.fn();
    const bridge = {
      current: {
        setAgentRun,
        setAgentStatus: vi.fn(),
      } as unknown as ReturnType<typeof createBridge>,
    };
    const abort = new AbortController();
    const callbacks = agentBridge(controller, 1);
    server.use(
      http.get(`*${R.agentActions(art.id)}`, () =>
        HttpResponse.json({ status: ready, runs: [] }),
      ),
    );
    const { unmount } = render(
      <AgentActionHost
        controller={controller}
        bridge={bridge}
        artifact={art}
        viewerId={art.owner.id}
        version={1}
        onView={vi.fn()}
        onReview={vi.fn()}
      />,
      { wrapper },
    );
    expect(callbacks.agentActionsEnabled()).toBe(true);
    const result = callbacks
      .onAgentRequest(proposal, abort.signal)
      .catch((e) => e.code);
    return { abort, callbacks, controller, result, setAgentRun, unmount };
  }
  it("blocks review during Share but accepts it during the exit animation", async () => {
    const posts = calls("POST");
    const share = (state: string) => (
      <div
        role="dialog"
        aria-label="Share artifact"
        data-slot="popover-content"
        data-state={state}
      />
    );
    const popover = render(share("open"));
    const { abort, callbacks, result } = openReview();
    await expect(result).resolves.toBe("capability_denied");
    popover.rerender(share("closed"));
    const retry = callbacks
      .onAgentRequest(proposal, abort.signal)
      .catch((e) => e.code);
    await screen.findByRole("dialog", { name: "Review request" });
    act(() => abort.abort());
    await expect(retry).resolves.toBe("capability_denied");
    expect(posts).toHaveLength(0);
  });
  it("keeps edits on a network failure but ends review when access is revoked", async () => {
    const { controller, callbacks, result } = openReview();
    const field = await screen.findByLabelText("Prompt");
    fireEvent.change(field, { target: { value: "Only this edit" } });
    const refresh = (status: number) => {
      server.use(
        http.get(`*${R.agentActions(art.id)}`, () =>
          status === 200
            ? HttpResponse.json({ status: ready, runs: [] })
            : new HttpResponse(null, { status }),
        ),
      );
      act(() => controller.current?.sync());
    };
    refresh(503);
    await screen.findByRole("button", { name: "Copy prompt" });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(field).toHaveValue("Only this edit");
    refresh(200);
    await screen.findByRole("button", { name: "Send" });
    expect(field).toHaveValue("Only this edit");
    refresh(403);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(result).resolves.toBe("capability_denied");
    await expect(callbacks.onAgentStatus()).resolves.toEqual({
      available: false,
      state: "unavailable",
    });
    await expect(callbacks.onAgentRecent()).resolves.toEqual([]);
    await expect(
      callbacks.onAgentRequest(proposal, new AbortController().signal),
    ).rejects.toMatchObject({ code: "capability_denied" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("aborts a pending review on bridge disposal and hides host-only thread data", async () => {
    const { abort, callbacks, controller, result, setAgentRun, unmount } =
      openReview();
    await screen.findByRole("dialog");
    act(() => abort.abort());
    await expect(result).resolves.toBe("capability_denied");
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => controller.current?.receive({ ...run, threadId: art.id }));
    await waitFor(() => expect(setAgentRun).toHaveBeenCalledWith(run));
    expect(await callbacks.onAgentRecent()).toEqual([run]);
    unmount();
    expect(callbacks.agentActionsEnabled()).toBe(false);
  });
});

describe.each([false, true])(
  "Agent actions Share and host, hosted=%s",
  (hosted) => {
    it.each([false, true])(
      "shows the default-off owner opt-in and persists only agent, Share V2=%s",
      async (v2) => {
        const patch = calls("PATCH");
        const saved = {
          ...art,
          capabilities: { ...art.capabilities, agent: false },
        };
        server.use(
          http.get(`*${R.me}`, () =>
            HttpResponse.json({
              ...fixtures.me,
              instance: { ...fixtures.me.instance, hosted },
              flags: {
                ...fixtures.me.flags,
                [AGENT_ACTIONS_FLAG]: true,
                "share.panel_v2": v2,
              },
            }),
          ),
          http.get(`*${R.artifact(art.id)}`, () => HttpResponse.json(saved)),
          http.patch(`*${R.artifact(art.id)}`, () => HttpResponse.json(art)),
          http.get(`*${R.agentActions(art.id)}`, () =>
            HttpResponse.json({ status: ready, runs: [] }),
          ),
        );
        mount(`${viewerPath(art.id)}?panel=open&tab=share`);
        if (v2)
          fireEvent.click(
            await screen.findByRole("button", {
              name: /Interactive page permissions/,
            }),
          );
        const toggle = await screen.findByRole(v2 ? "switch" : "checkbox", {
          name: "Agent actions",
        });
        expect(toggle).not.toBeChecked();
        expect(
          screen.getByText(/You review each request before you send it/),
        ).toBeVisible();
        await waitFor(() => expect(frame?.agentActionsEnabled?.()).toBe(false));
        fireEvent.click(toggle);
        await waitFor(() =>
          expect(patch[0]?.body).toEqual({ capabilities: { agent: true } }),
        );
        expect(toggle).toBeChecked();
        await waitFor(() => expect(frame?.agentActionsEnabled?.()).toBe(true));
      },
    );
    it.each([false, true])(
      "withholds the host and permission even for opted-in HTML with the flag off, Share V2=%s",
      async (v2) => {
        const reads = calls("GET");
        server.use(
          http.get(`*${R.me}`, () =>
            HttpResponse.json({
              ...fixtures.me,
              instance: { ...fixtures.me.instance, hosted },
              flags: {
                ...fixtures.me.flags,
                [AGENT_ACTIONS_FLAG]: false,
                "share.panel_v2": v2,
              },
            }),
          ),
          http.get(`*${R.artifact(art.id)}`, () => HttpResponse.json(art)),
        );
        mount(`${viewerPath(art.id)}?panel=open&tab=share`);
        if (v2)
          fireEvent.click(
            await screen.findByRole("button", {
              name: /Interactive page permissions/,
            }),
          );
        await screen.findByText(v2 ? "Shared page data" : "Database");
        expect(screen.queryByText("Agent actions")).toBeNull();
        await waitFor(() => expect(frame?.agentActionsEnabled?.()).toBe(false));
        expect(await frame?.onAgentStatus?.()).toEqual({
          available: false,
          state: "unavailable",
        });
        expect(await frame?.onAgentRecent?.()).toEqual([]);
        await expect(
          frame?.onAgentRequest?.(proposal, new AbortController().signal),
        ).rejects.toMatchObject({ code: "capability_denied" });
        expect(
          document.querySelector(".oa-action-sheet,.oa-action-pill"),
        ).toBeNull();
        expect(reads.some((r) => r.path === R.agentActions(art.id))).toBe(
          false,
        );
      },
    );
  },
);
