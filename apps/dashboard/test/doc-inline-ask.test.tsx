import { docToYXmlFragment, markdownToDoc } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { EditorView } from "@tiptap/pm/view";
import { expect, it, vi } from "vitest";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import { fakeProviders } from "./doc-fake-provider";

// Exercise the editor's popover lifecycle separately from AskBlock's own
// mutation/query tests. The editor must never mount a stale or duplicate card.
vi.mock("../src/viewer/comments/asks", () => ({
  AskBlock: () => <div>Active ask card</div>,
}));
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

it("removes inline asks when resolved, replaced or already visible in comments", async () => {
  const providers = fakeProviders();
  const onSelectThread = vi.fn();
  const ask = {
    question: "Ship?",
    withdrawn: undefined,
    replacedBy: undefined,
    closed: false,
  };
  const thread = {
    id: "t1",
    status: "open",
    anchor: {
      kind: "text",
      version: 1,
      exact: "target",
      prefix: "",
      suffix: "",
    },
    comments: [{ id: "c1", ask }],
  } as unknown as CommentThread;
  const base = {
    artifactId: "A1",
    title: "Plan",
    viewer: { name: "Leo" },
    outsider: false,
    enhancements: true,
    canEdit: true,
    makeProvider: providers.make,
    onSelectThread,
  };
  const view = render(<DocEditor {...base} commentThreads={[thread]} />);
  act(() => providers.made.last!.connect(false));
  await screen.findByRole("toolbar");
  const provider = providers.made.last!;
  act(() => {
    provider.doc.transact(() => {
      docToYXmlFragment(
        markdownToDoc("target text").doc,
        provider.doc.getXmlFragment("default"),
      );
    }, provider);
  });
  const click = async () => {
    await waitFor(() =>
      expect(document.querySelector(".oa-doc-anchor")).not.toBeNull(),
    );
    const hit = document.querySelector(".oa-doc-anchor")!;
    // jsdom has no coordinates for ProseMirror's pointer-to-position lookup.
    // Invoke its installed click handler with the real decorated DOM target.
    const prose = document.querySelector(".ProseMirror") as unknown as {
      editor: { view: EditorView };
    };
    const editorView = prose.editor.view;
    const event = new MouseEvent("click", { bubbles: true });
    Object.defineProperty(event, "target", { value: hit });
    act(() => {
      editorView.someProp("handleClick", (handler) =>
        handler(editorView, 1, event),
      );
    });
  };
  await click();
  expect(
    await screen.findByRole("dialog", { name: "Inline ask" }),
  ).toBeInTheDocument();
  expect(onSelectThread).toHaveBeenCalledWith("t1");
  view.rerender(
    <DocEditor
      {...base}
      commentThreads={[{ ...thread, status: "resolved" }]}
    />,
  );
  expect(
    screen.queryByRole("dialog", { name: "Inline ask" }),
  ).not.toBeInTheDocument();
  view.rerender(<DocEditor {...base} commentThreads={[thread]} />);
  await click();
  expect(
    await screen.findByRole("dialog", { name: "Inline ask" }),
  ).toBeInTheDocument();
  view.rerender(
    <DocEditor
      {...base}
      commentThreads={[
        {
          ...thread,
          comments: [
            {
              ...thread.comments[0],
              ask: { ...thread.comments[0].ask!, replacedBy: "replacement" },
            },
          ],
        },
      ]}
    />,
  );
  expect(
    screen.queryByRole("dialog", { name: "Inline ask" }),
  ).not.toBeInTheDocument();
  view.rerender(
    <DocEditor {...base} commentThreads={[thread]} commentsVisible />,
  );
  await click();
  expect(
    screen.queryByRole("dialog", { name: "Inline ask" }),
  ).not.toBeInTheDocument();
  expect(document.querySelector(".ProseMirror")).toBeInTheDocument();
});
