// @vitest-environment jsdom
// #4332: what counts as an external file drag, and the app-wide guard that
// keeps Chrome from opening a dropped file in the tab.
import { afterEach, describe, expect, it } from "vitest";
import {
  dragHasFiles,
  dragHasType,
  installFileDropGuard,
  isExternalFileDrag,
  OA_ARTIFACTS_MIME,
} from "../src/upload/fileDrag";

type Dt = Partial<Record<"types" | "items" | "files", unknown>>;
const dt = (d: Dt) => d as unknown as DataTransfer;

/** A legacy DOMStringList: indexable, `contains`, no `includes`. */
const domStringList = (...types: string[]) => {
  const list: Record<number, string> & {
    length: number;
    contains: (t: string) => boolean;
  } = { length: types.length, contains: (t) => types.includes(t) };
  types.forEach((t, i) => {
    list[i] = t;
  });
  return list;
};

/** jsdom has no DragEvent: a cancelable Event carrying a DataTransfer. */
const fire = (target: EventTarget, type: string, transfer: Dt) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: dt(transfer) });
  target.dispatchEvent(e);
  return e;
};

const FILES: Dt = { types: ["Files"], files: [], items: [] };

describe("dragHasType / dragHasFiles", () => {
  it("reads types as an array or a legacy DOMStringList", () => {
    expect(dragHasType(dt({ types: ["text/plain", "Files"] }), "Files")).toBe(
      true,
    );
    expect(dragHasType(dt({ types: domStringList("Files") }), "Files")).toBe(
      true,
    );
    expect(
      dragHasType(dt({ types: domStringList("text/plain") }), "Files"),
    ).toBe(false);
    expect(dragHasFiles(dt({ types: domStringList("Files") }))).toBe(true);
  });

  it("never throws on missing or hostile transfers", () => {
    const hostile = {} as DataTransfer;
    Object.defineProperty(hostile, "types", {
      get() {
        throw new Error("protected");
      },
    });
    Object.defineProperty(hostile, "items", {
      get() {
        throw new Error("protected");
      },
    });
    expect(dragHasType(hostile, "Files")).toBe(false);
    expect(dragHasFiles(hostile)).toBe(false);
    expect(dragHasFiles(null)).toBe(false);
    expect(dragHasFiles(undefined)).toBe(false);
    expect(dragHasFiles(dt({}))).toBe(false);
  });

  it("finds files by Gecko's type, by a file item (screenshot thumbnail) or by files on drop", () => {
    expect(dragHasFiles(dt({ types: ["application/x-moz-file"] }))).toBe(true);
    expect(dragHasFiles(dt({ types: [], items: [{ kind: "file" }] }))).toBe(
      true,
    );
    expect(
      dragHasFiles(
        dt({ types: [], files: [new File(["x"], "Screenshot.png")] }),
      ),
    ).toBe(true);
    expect(
      dragHasFiles(dt({ types: ["text/plain"], items: [{ kind: "string" }] })),
    ).toBe(false);
  });

  it("an artifact drag started on a thumbnail carries Files but is not external", () => {
    expect(isExternalFileDrag({ dataTransfer: dt(FILES) })).toBe(true);
    expect(
      isExternalFileDrag({
        dataTransfer: dt({ types: ["Files", OA_ARTIFACTS_MIME] }),
      }),
    ).toBe(false);
    expect(isExternalFileDrag({ dataTransfer: null })).toBe(false);
  });
});

describe("installFileDropGuard", () => {
  let uninstall: (() => void) | undefined;
  afterEach(() => {
    uninstall?.();
    uninstall = undefined;
    document.body.innerHTML = "";
  });

  it("cancels dragenter, dragover and drop of a file even when a child stops propagation", () => {
    uninstall = installFileDropGuard(window);
    const swallow = document.createElement("div");
    for (const t of ["dragenter", "dragover", "drop"])
      swallow.addEventListener(t, (e) => e.stopPropagation());
    document.body.append(swallow);
    for (const t of ["dragenter", "dragover", "drop"])
      expect(fire(swallow, t, FILES).defaultPrevented).toBe(true);
  });

  it("covers the moments no drop target is mounted", () => {
    uninstall = installFileDropGuard(window);
    expect(fire(document.body, "dragover", FILES).defaultPrevented).toBe(true);
    expect(fire(document.body, "drop", FILES).defaultPrevented).toBe(true);
  });

  it("leaves text drags, artifact drags and native file inputs alone", () => {
    uninstall = installFileDropGuard(window);
    const text = { types: ["text/plain"] };
    expect(fire(document.body, "dragover", text).defaultPrevented).toBe(false);
    expect(fire(document.body, "drop", text).defaultPrevented).toBe(false);
    const art = { types: [OA_ARTIFACTS_MIME, "text/plain"] };
    expect(fire(document.body, "dragover", art).defaultPrevented).toBe(false);
    expect(fire(document.body, "drop", art).defaultPrevented).toBe(false);
    const input = document.createElement("input");
    input.type = "file";
    document.body.append(input);
    expect(fire(input, "dragover", FILES).defaultPrevented).toBe(false);
    expect(fire(input, "drop", FILES).defaultPrevented).toBe(false);
  });

  it("lets an editor see the drop un-prevented first, then prevents it if the editor did not", () => {
    uninstall = installFileDropGuard(window);
    const editor = document.createElement("div");
    editor.setAttribute("contenteditable", "true");
    const p = document.createElement("p");
    editor.append(p);
    document.body.append(editor);
    let seenPrevented: boolean | undefined;
    editor.addEventListener("drop", (e) => {
      seenPrevented = e.defaultPrevented;
    });
    expect(fire(p, "drop", FILES).defaultPrevented).toBe(true);
    expect(seenPrevented).toBe(false);
    // dragover is still cancelled there, so the drop is dispatched at all.
    expect(fire(p, "dragover", FILES).defaultPrevented).toBe(true);
  });

  it("installs once per window and uninstalls cleanly", () => {
    uninstall = installFileDropGuard(window);
    expect(installFileDropGuard(window)).toBe(uninstall);
    uninstall();
    uninstall = undefined;
    expect(fire(document.body, "dragover", FILES).defaultPrevented).toBe(false);
    expect(fire(document.body, "drop", FILES).defaultPrevented).toBe(false);
  });
});
