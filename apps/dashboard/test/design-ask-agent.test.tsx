import { initialDesign } from "@oa/render/design";
import {
  DEFAULT_RUNTIME_FLAGS,
  DESIGN_HTML_ARTBOARDS_FLAG,
  type DesignSource,
  type Me,
  R,
} from "@oa/shared";
import { fixtures } from "@oa/shared/mocks";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { qk } from "../src/api/queries";
import { DesignCanvas } from "../src/viewer/DesignCanvas";
import { installHarness, lastClient, server, wrapper } from "./harness";

installHarness();

Object.defineProperty(document, "fonts", {
  configurable: true,
  value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
});

const field = <T,>(value: T) => ({ value, revision: "r1" });
const BOARD = "11111111-1111-4111-8111-111111111111";
const base = initialDesign("blank");
const native = {
  ...base.native,
  layout: field([
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Page 1",
      boards: [
        {
          id: BOARD,
          name: "Hero",
          device: "desktop" as const,
          kind: "html" as const,
          src: "artboards/hero.html",
          size: { width: 320, height: 200 },
          position: { x: 0, y: 0 },
          elements: [],
        },
      ],
    },
  ]),
  elements: {},
  html: field({ "artboards/hero.html": "<p>x</p>" }),
} as unknown as NonNullable<DesignSource["native"]>;

const mount = (flags: Record<string, boolean>) => {
  lastClient.setQueryData<Me>(qk.me, {
    ...fixtures.me,
    flags: { ...DEFAULT_RUNTIME_FLAGS, ...flags },
  });
  return render(
    <DesignCanvas
      artifactId="a1"
      commit={
        {
          status: "idle",
          mode: "current",
          canSubmit: true,
          clearError: vi.fn(),
          undo: vi.fn(),
          submit: vi.fn(),
        } as never
      }
      source={{ ...base, native }}
      native={native}
      selection={{ page: native.layout.value[0]?.id, artboard: BOARD }}
      onSelect={vi.fn()}
      cameras={[{}, vi.fn()] as never}
      shown
      compact={false}
      commentsOpen={false}
      comments={
        {
          enabled: true,
          canComment: true,
          canMention: false,
          guest: false,
          threads: [],
          onPositions: vi.fn(),
        } as never
      }
      version={1}
    />,
    { wrapper },
  );
};

const on = { "design.enabled": true, [DESIGN_HTML_ARTBOARDS_FLAG]: true };

it("Cmd+J opens the composer and posts a note anchored by an artboard prefix", async () => {
  const posts: Record<string, unknown>[] = [];
  server.use(
    http.post(`*${R.comments("a1")}`, async ({ request }) => {
      posts.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ id: "t1", comments: [] });
    }),
  );
  const { container } = mount(on);
  expect(container.querySelector("[data-design-ask-trigger]")).not.toBeNull();
  expect(container.querySelector("[data-design-ask-composer]")).toBeNull();
  fireEvent.keyDown(window, { key: "j", metaKey: true });
  const composer = await waitFor(() => {
    const el = container.querySelector("[data-design-ask-composer]");
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(composer).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/Ask about/), {
    target: { value: "tighten the hero" },
  });
  fireEvent.click(container.querySelector("[data-design-ask-send]") as Element);
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]?.anchor).toEqual({ kind: "note" });
  expect(String(posts[0]?.body)).toMatch(
    new RegExp(`^\\[artboard:${BOARD} · Hero\\] tighten the hero`),
  );
});

it("flag off: no trigger and Cmd+J does nothing", () => {
  const { container } = mount({ "design.enabled": true });
  expect(container.querySelector("[data-design-ask-trigger]")).toBeNull();
  fireEvent.keyDown(window, { key: "j", metaKey: true });
  expect(container.querySelector("[data-design-ask-composer]")).toBeNull();
});
