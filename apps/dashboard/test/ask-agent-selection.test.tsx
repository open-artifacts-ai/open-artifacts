import { type ArtifactAgent, HOSTED_AI_AGENT_KEY } from "@oa/shared";
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  liveAgentsOf,
  pickDefaultAgent,
  resolveAskTarget,
  useAskAgentChoice,
} from "../src/viewer/askAgentSelection";

const viewer = vi.hoisted(() => ({
  user: { id: "alice" },
  instance: { appUrl: "https://team.example" },
}));
vi.mock("../src/api/useFlag", () => ({
  useMePassiveQuery: () => ({ data: viewer }),
}));

const first = { key: "agent:cyber", name: "Cyber Essentials", online: true };
const publisher = {
  key: "role:owner:product",
  name: "Product",
  session: "Writer",
  online: true,
};
const design = { key: "agent:design", name: "Design", online: true };
const assistant: ArtifactAgent = {
  key: HOSTED_AI_AGENT_KEY,
  name: "Assistant",
  online: true,
  hosted: true,
};
const roster = [first, assistant, design, publisher];

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  viewer.user.id = "alice";
});

function setup() {
  const hook = renderHook((id: string) => useAskAgentChoice(id, true), {
    initialProps: "one",
  });
  const pick = () =>
    act(() =>
      hook.result.current.setChoice({
        kind: "agent",
        key: design.key,
        name: design.name,
      }),
    );
  const target = (pageKey?: string, live: ArtifactAgent[] = roster) =>
    resolveAskTarget(hook.result.current, live, pageKey, true, false);
  return { ...hook, pick, target };
}

it("keeps a page pick through polling, prefers a live publisher on the next page and never saves defaults", () => {
  const write = vi.spyOn(Storage.prototype, "setItem");
  const { pick, target, rerender } = setup();
  expect(target().targetAgent).toBe(assistant);
  expect(target(publisher.key).targetAgent).toBe(publisher);
  expect(write).not.toHaveBeenCalled();
  pick();
  expect(target(publisher.key, [...roster]).targetAgent).toBe(design);
  expect(target(publisher.key, [publisher, assistant])).toEqual({
    targetAgent: null,
    pickedOffline: true,
  });
  rerender("two");
  expect(target(publisher.key).targetAgent).toBe(publisher);
  expect(
    target(
      publisher.key,
      liveAgentsOf([...roster.slice(0, 3), { ...publisher, online: false }]),
    ).targetAgent,
  ).toBe(design);
  expect(target().targetAgent).toBe(design);
  expect(target(undefined, [first, assistant]).targetAgent).toBe(assistant);
  rerender("three");
  expect(target().targetAgent).toBe(design);
  expect(write).toHaveBeenCalledTimes(1);
});

it("keeps teammates on the page without replacing the last agent or leaking picks between users", () => {
  const { pick, target, result, rerender } = setup();
  pick();
  act(() => result.current.setChoice({ kind: "teammates" }));
  expect(target(publisher.key)).toEqual({
    targetAgent: null,
    pickedOffline: false,
  });
  rerender("two");
  expect(target().targetAgent).toBe(design);
  viewer.user.id = "bob";
  rerender("two");
  expect(target().targetAgent).toBe(assistant);
});

it("uses the first eligible agent or none with Assistant off, even for a saved Assistant", () => {
  const eligible = liveAgentsOf(
    [
      { ...publisher, vacant: true },
      { ...design, state: "away" },
      { ...design, askState: "off" },
      assistant,
      first,
    ],
    false,
  );
  expect(pickDefaultAgent(eligible, publisher.key, assistant.key)).toBe(first);
  expect(pickDefaultAgent(liveAgentsOf([assistant], false))).toBeNull();
  expect(
    pickDefaultAgent(
      [{ ...publisher, key: "another-owner" }, assistant],
      publisher.key,
    ),
  ).toBe(assistant);
});

it("still supports explicit page picks when browser storage is blocked", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  const { target, pick } = setup();
  expect(target().targetAgent).toBe(assistant);
  pick();
  expect(target(publisher.key).targetAgent).toBe(design);
});
