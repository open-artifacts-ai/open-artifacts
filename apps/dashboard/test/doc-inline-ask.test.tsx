import { docToYXmlFragment, markdownToDoc } from "@oa/doc-schema";
import type { CommentThread } from "@oa/shared";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { EditorView } from "@tiptap/pm/view";
import { expect, it, vi } from "vitest";
import { DocEditor } from "../src/viewer/doc/DocEditor";
import { fakeProviders } from "./doc-fake-provider";

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

it("#6174: clicking an inline Ask highlight or chip opens the Comments sidebar thread and never renders a floating popover", async () => {
  const providers = fakeProviders();
  const onSelectThread = vi.fn();
  const ask = {
    question: "Ship?",
    withdrawn: undefined,
    replacedBy: undefined,
    closed: false,
  };
  const askThread = {
    id: "t1",
    status: "open",
    anchor: {
      kind: "text",
      version: 1,
      exact: "target",
      prefix: "",
      suffix: "",
    },
    comments: [{ id: "c1", body: "Need a call here.", ask }],
  } as unknown as CommentThread;
  const regularThread = {
    id: "t2",
    status: "open",
    anchor: {
      kind: "text",
      version: 1,
      exact: "second",
      prefix: "",
      suffix: "",
    },
    comments: [{ id: "c2", body: "Regular comment." }],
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
  const view = render(
    <DocEditor {...base} commentThreads={[askThread, regularThread]} />,
  );
  act(() => providers.made.last!.connect(false));
  await screen.findByRole("toolbar");
  const provider = providers.made.last!;
  act(() => {
    provider.doc.transact(() => {
      docToYXmlFragment(
        markdownToDoc("target text and second paragraph").doc,
        provider.doc.getXmlFragment("default"),
      );
    }, provider);
  });

  await waitFor(() =>
    expect(document.querySelector(".oa-doc-anchor-ask")).not.toBeNull(),
  );
  const askHighlight = document.querySelector<HTMLElement>(
    '.oa-doc-anchor-ask[data-thread-id="t1"]',
  )!;
  const askChip =
    document.querySelector<HTMLButtonElement>(".oa-doc-ask-chip")!;
  expect(askChip).toBeInTheDocument();

  // Click the inline Ask highlight itself (jsdom has no coords for PM lookup).
  const prose = document.querySelector(".ProseMirror") as unknown as {
    editor: { view: EditorView };
  };
  const editorView = prose.editor.view;
  const clickHighlight = (el: HTMLElement, pos: number) => {
    const event = new MouseEvent("click", { bubbles: true });
    Object.defineProperty(event, "target", { value: el });
    act(() => {
      editorView.someProp("handleClick", (handler) =>
        handler(editorView, pos, event),
      );
    });
  };

  clickHighlight(askHighlight, 1);
  expect(onSelectThread).toHaveBeenCalledTimes(1);
  expect(onSelectThread).toHaveBeenLastCalledWith("t1");
  expect(document.querySelector(".oa-doc-ask-popover")).toBeNull();
  expect(
    screen.queryByRole("dialog", { name: "Inline ask" }),
  ).not.toBeInTheDocument();

  // Click the amber Ask chip above the highlight.
  fireEvent.click(askChip);
  expect(onSelectThread).toHaveBeenCalledTimes(2);
  expect(onSelectThread).toHaveBeenLastCalledWith("t1");
  expect(document.querySelector(".oa-doc-ask-popover")).toBeNull();
  expect(
    screen.queryByRole("dialog", { name: "Inline ask" }),
  ).not.toBeInTheDocument();

  // Regular anchored comment highlight keeps opening via onSelectThread too.
  const regularHighlight = document.querySelector<HTMLElement>(
    '.oa-doc-anchor[data-thread-id="t2"]',
  )!;
  expect(regularHighlight).toBeInTheDocument();
  clickHighlight(regularHighlight, 18);
  expect(onSelectThread).toHaveBeenCalledTimes(3);
  expect(onSelectThread).toHaveBeenLastCalledWith("t2");

  // Resolving or replacing the Ask removes the Ask chip decoration.
  view.rerender(
    <DocEditor
      {...base}
      commentThreads={[{ ...askThread, status: "resolved" }, regularThread]}
    />,
  );
  await waitFor(() =>
    expect(document.querySelector(".oa-doc-ask-chip")).toBeNull(),
  );
  view.rerender(
    <DocEditor
      {...base}
      commentThreads={[
        {
          ...askThread,
          comments: [
            {
              ...askThread.comments[0],
              ask: { ...askThread.comments[0].ask!, replacedBy: "replacement" },
            },
          ],
        },
        regularThread,
      ]}
    />,
  );
  await waitFor(() =>
    expect(document.querySelector(".oa-doc-ask-chip")).toBeNull(),
  );
});
