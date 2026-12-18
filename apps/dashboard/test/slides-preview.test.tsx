import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { frameLoad } from "../src/viewer/frame";
import { PreviewFrame } from "../src/viewer/PresenterConsole";

afterEach(cleanup);

function preview() {
  const onReady = vi.fn();
  const props = {
    url: "https://content.example/deck/index.html",
    target: { index: 1, step: 0 },
    title: "Current slide preview",
    onReady,
  };
  const view = render(<PreviewFrame {...props} />);
  const frame = view.getByTitle(props.title) as HTMLIFrameElement;
  const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
  const nonce = frameLoad(frame)?.nonce;
  const state = (index = 0, token = nonce) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          origin: "null",
          data: {
            oa: 1,
            type: "slides.state",
            protocol: 1,
            nonce: token,
            index,
            count: 3,
            step: 0,
            steps: 0,
          },
        }),
      );
    });
  return { props, view, frame, post, nonce, state, onReady };
}

it("does not retry a stalled deck until the desired target changes", () => {
  const p = preview();
  fireEvent.load(p.frame);
  p.post.mockClear();
  p.state();
  for (let i = 0; i < 20; i++) p.state();
  expect(p.post).toHaveBeenCalledTimes(1);
  expect(p.post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 1, nonce: p.nonce }),
    "*",
  );
  p.view.rerender(<PreviewFrame {...p.props} target={{ index: 2, step: 0 }} />);
  p.state();
  expect(p.post).toHaveBeenCalledTimes(2);
  expect(p.post).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "slides.goto", index: 2 }),
    "*",
  );
});

it("severs a preview on an unexpected load, without disclosing or accepting its nonce", () => {
  const p = preview();
  fireEvent.load(p.frame);
  p.state(1);
  p.post.mockClear();
  p.onReady.mockClear();
  fireEvent.load(p.frame);
  p.state(0);
  p.view.rerender(<PreviewFrame {...p.props} target={{ index: 2, step: 0 }} />);
  expect(p.post).not.toHaveBeenCalled();
  expect(p.onReady).not.toHaveBeenCalled();
  p.view.rerender(
    <PreviewFrame
      {...p.props}
      url="https://content.example/new/index.html"
      target={{ index: 2, step: 0 }}
    />,
  );
  const fresh = frameLoad(p.frame)?.nonce;
  expect(fresh).not.toBe(p.nonce);
  // jsdom replaces contentWindow on src assignment; spy on the new document.
  const freshPost = vi.spyOn(p.frame.contentWindow as Window, "postMessage");
  fireEvent.load(p.frame);
  freshPost.mockClear();
  p.state(0, p.nonce);
  expect(freshPost).not.toHaveBeenCalled();
  p.state(0, fresh);
  expect(freshPost).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "slides.goto", index: 2, nonce: fresh }),
    "*",
  );
});
