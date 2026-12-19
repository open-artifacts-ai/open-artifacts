import { parseArtifactMessage } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime } from "../src/index.js";
import * as schemas from "../src/schemas.js";

const N = "AbCdEfGhIjKlMnOpQrSt_-";
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

let parent: { postMessage: ReturnType<typeof vi.fn> };
let ctl: AbortController;
const realParent = window.parent;
const interacted = () =>
  parent.postMessage.mock.calls
    .map((c) => c[0] as { type: string })
    .filter((m) => m.type === "interacted");
const start = () =>
  createRuntime({ loadSchemas: async () => schemas, signal: ctl.signal });
const scrollTo = (y: number) => {
  Object.defineProperty(window, "scrollY", { value: y, configurable: true });
  window.dispatchEvent(new Event("scroll"));
};

beforeEach(() => {
  ctl = new AbortController();
  parent = { postMessage: vi.fn() };
  Object.defineProperty(window, "parent", {
    value: parent,
    configurable: true,
  });
  document.body.innerHTML = "";
});
afterEach(() => {
  ctl.abort();
  document.body.innerHTML = "";
  Object.defineProperty(window, "parent", {
    value: realParent,
    configurable: true,
  });
  Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  delete (window as unknown as Record<string, unknown>).__oaShellNonce;
  history.replaceState(null, "", "/");
});

describe("oa:interacted (dirty form/input safety)", () => {
  it("ignores generic pointerdown, click, and keydown so reading/clicking never blocks auto-swap (#5214)", async () => {
    delete (window as unknown as Record<string, unknown>).__oaShellNonce;
    history.replaceState(null, "", `/p#oa=${N}`);
    document.body.innerHTML =
      '<h1>Doc</h1><a href="#top">Link</a><button type="button">Pick</button>';
    start();
    await flush();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    document
      .querySelector("button")
      ?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    document
      .querySelector("button")
      ?.dispatchEvent(new Event("click", { bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    await flush();
    expect(interacted()).toEqual([]);
  });

  it("posts once on the first input/change on a form field, with the nonce and no payload", async () => {
    delete (window as unknown as Record<string, unknown>).__oaShellNonce;
    history.replaceState(null, "", `/p#oa=${N}`);
    const input = document.createElement("input");
    document.body.append(input);
    start();
    await flush();
    expect(interacted()).toEqual([]);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(interacted()).toEqual([{ oa: 1, type: "interacted", nonce: N }]);
    expect(parseArtifactMessage(interacted()[0])).not.toBeNull();
    input.dispatchEvent(new Event("change", { bubbles: true }));
    scrollTo(500);
    await flush();
    expect(interacted()).toHaveLength(1);
  });

  it.each([
    ["input", "input"],
    ["input", "change"],
    ["textarea", "input"],
    ["select", "change"],
  ] as const)("posts on <%s> %s", async (tag, type) => {
    const el = document.createElement(tag);
    document.body.append(el);
    start();
    el.dispatchEvent(new Event(type, { bubbles: true }));
    await flush();
    expect(interacted()).toHaveLength(1);
  });

  it("posts on non-inline-edit contenteditable input, but ignores OA inline-edit leaves", async () => {
    const inlineLeaf = document.createElement("p");
    inlineLeaf.setAttribute("data-oa-inline-leaf", "leaf-1");
    inlineLeaf.setAttribute("contenteditable", "plaintext-only");
    const userEditable = document.createElement("div");
    userEditable.setAttribute("contenteditable", "true");
    document.body.append(inlineLeaf, userEditable);
    start();

    inlineLeaf.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(interacted()).toHaveLength(0);

    userEditable.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(interacted()).toHaveLength(1);
  });

  it("scrolling never counts: live versions keep swapping while you read", async () => {
    start();
    scrollTo(10);
    scrollTo(500);
    const el = document.createElement("div");
    document.body.append(el);
    Object.defineProperty(el, "scrollTop", { value: 400, configurable: true });
    el.dispatchEvent(new Event("scroll"));
    await flush();
    expect(interacted()).toHaveLength(0);
    el.remove();
  });

  it("no-ops without a shell", async () => {
    Object.defineProperty(window, "parent", {
      value: window,
      configurable: true,
    });
    const post = vi.spyOn(window, "postMessage");
    const input = document.createElement("input");
    document.body.append(input);
    start();
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(post).not.toHaveBeenCalled();
    post.mockRestore();
  });
});
