import type { CommentThread, ThreadAgent } from "@oa/shared";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAgentRemoval } from "../src/viewer/comments/threadAgents";

// The notification menu and the participants list use the same removal flow.
// thread-participants.test.tsx covers its controls, permission, focus and Undo.
const mutate = vi.fn();
vi.mock("../src/api/comments", () => ({
  useThreadAgent: () => ({ mutate, isPending: false }),
  useCommentErrorCtx: () => ({}),
}));

const agent: ThreadAgent = {
  key: "agent:billing",
  name: "OA Billing",
  canRemove: true,
};
const thread = (removed = false, replies = 1) =>
  ({
    id: "t1",
    agents: [{ ...agent, removed }],
    comments: Array.from({ length: replies }, (_, i) => ({ id: `c${i}` })),
  }) as unknown as CommentThread;
const api = { artifactId: "a1", guest: false, capped: false } as never;

afterEach(() => {
  mutate.mockReset();
});

describe("thread notification removal", () => {
  const remove = () => {
    const view = renderHook((t) => useAgentRemoval(t, api), {
      initialProps: thread(),
    });
    act(() => view.result.current.run(agent, true));
    expect(view.result.current.gone).toBe(agent);
    expect(mutate.mock.calls[0]?.[0]).toEqual({
      thread: "t1",
      key: agent.key,
      removed: true,
    });
    return view;
  };

  it("can undo a removal before refetch", () => {
    const { result } = remove();
    act(() => result.current.run(agent, false));
    expect(result.current.gone).toBeNull();
    expect(mutate.mock.calls[1]?.[0]).toEqual({
      thread: "t1",
      key: agent.key,
      removed: false,
    });
  });

  it("rolls back a refused removal and keeps the error", () => {
    const { result } = remove();
    const error = new Error("refused");
    act(() => mutate.mock.calls[0]?.[1].onError(error));
    expect(result.current.gone).toBeNull();
    expect(result.current.err).toBe(error);
  });

  it("clears the notice once an agent is mentioned again", () => {
    const { result, rerender } = remove();
    rerender(thread(true));
    expect(result.current.gone).toBe(agent);
    rerender(thread(false));
    expect(result.current.gone).toBeNull();
  });

  it("clears the notice after a reply (#3263)", () => {
    const { result, rerender } = remove();
    rerender(thread(true, 2));
    expect(result.current.gone).toBeNull();
  });
});
