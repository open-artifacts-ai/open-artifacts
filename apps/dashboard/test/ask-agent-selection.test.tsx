import { createHash } from "node:crypto";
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

function sessionKey(artifactId: string, name: string) {
  const hash = createHash("sha256")
    .update([artifactId, "alice", "team", name].join("\n"))
    .digest("hex");
  return `agent:${hash.slice(0, 32)}`;
}
function roleKey(artifactId: string) {
  const id = "Abcdefgh12345678";
  return `role:${id}:${sessionKey(artifactId, id).slice(6)}`;
}

const first = {
  key: sessionKey("one", "Cyber Essentials"),
  name: "Cyber Essentials",
  online: true,
};
const publisher = {
  key: roleKey("one"),
  owner: "Sam",
  name: "Product",
  session: "Writer",
  online: true,
};
const design = {
  key: sessionKey("one", "Design"),
  folder: "team",
  machine: "laptop",
  name: "Design",
  online: true,
};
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
  const pick = (agent: ArtifactAgent = design) =>
    act(() =>
      hook.result.current.setChoice({
        kind: "agent",
        agent,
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
  const { pick, rerender, target } = setup();
  pick(assistant);
  rerender("two");
  expect(target(publisher.key, eligible).targetAgent).toBe(first);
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

it("matches only a unique session across artifacts and prefers an exact key on return", () => {
  const { pick, rerender, target } = setup();
  pick();
  rerender("two");
  const other = { ...design, key: sessionKey("two", "Design") };
  const duplicate = { ...other, key: sessionKey("two", "another session") };
  expect(
    target(undefined, [
      assistant,
      { ...duplicate, owner: "Sam" },
      { ...duplicate, machine: "desktop" },
      { ...duplicate, folder: "other" },
      other,
    ]).targetAgent,
  ).toBe(other);
  expect(target(undefined, [other, duplicate, assistant]).targetAgent).toBe(
    assistant,
  );
  rerender("one");
  expect(target(undefined, [duplicate, assistant, design]).targetAgent).toBe(
    design,
  );
});

it("follows a role across artifacts and holder changes only for the same owner", () => {
  const { pick, rerender, target } = setup();
  pick(publisher);
  rerender("two");
  const role = { ...publisher, key: roleKey("two"), session: "Editor" };
  expect(
    target(undefined, [{ ...role, owner: "Pat" }, assistant]).targetAgent,
  ).toBe(assistant);
  expect(target(undefined, [assistant, role]).targetAgent).toBe(role);
});

it.each([
  "{",
  "null",
  design.key,
  JSON.stringify({ version: 1, key: design.key }),
  JSON.stringify({ ...design, owner: null, version: 2 }),
])("ignores invalid saved selection %s", (raw) => {
  localStorage.setItem("oa:ask-agent:https://team.example:alice", raw);
  const { result, target } = setup();
  expect(result.current.last).toBeNull();
  expect(target().targetAgent).toBe(assistant);
});

it("prefers listening over held without hosted AI", () => {
  const live = liveAgentsOf(
    [
      { ...first, askState: "held" },
      { ...design, askState: "listening" },
      assistant,
    ],
    false,
  );
  expect(pickDefaultAgent(live)).toBe(live[1]);
  expect(pickDefaultAgent(live.slice(0, 1))).toBe(live[0]);
});

it("keeps a pick during viewer hydration and clears it on revocation", () => {
  viewer.user.id = "";
  const { result, rerender } = renderHook(
    (allowed: boolean) => useAskAgentChoice("one", allowed),
    { initialProps: true },
  );
  act(() => result.current.setChoice({ kind: "agent", agent: design }));
  viewer.user.id = "alice";
  rerender(true);
  expect(
    resolveAskTarget(result.current, roster, publisher.key, true, false)
      .targetAgent,
  ).toBe(design);
  rerender(false);
  expect(result.current.choice.kind).toBe("default");
});
