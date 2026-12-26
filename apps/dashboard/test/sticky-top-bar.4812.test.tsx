// #4812 Slice 1 (DoR A5ZTAxjtCUSB6zHg v5, "One bar that changes on scroll").
// Behind dashboard.sticky_top_bar; off, the Library and folder chrome is
// today's.
import { R } from "@oa/shared";
import { createHandlers } from "@oa/shared/mocks";
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { getResponse, HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installHarness, mount, server } from "./harness";

installHarness();

const FOLDER = "FldQ4Launch00001";

function setup({ on = true, hosted = false } = {}) {
  const base = createHandlers({
    hosted,
    seedFolders: true,
    flags: { "dashboard.sticky_top_bar": on },
  });
  server.use(
    http.get(`*${R.folder(FOLDER)}`, async ({ request }) => {
      const res = await getResponse(base, request);
      if (!res) return undefined;
      return HttpResponse.json({
        ...((await res.json()) as object),
        name: "Customer research",
        breadcrumb: [
          { id: "FldDesignSpecs02", name: "Launch", parentId: null },
          {
            id: "FldResearch00003",
            name: "Q4 rollout",
            parentId: "FldDesignSpecs02",
          },
          {
            id: FOLDER,
            name: "Customer research",
            parentId: "FldResearch00003",
          },
        ],
      });
    }),
    ...base,
  );
}

const header = () => {
  const el = document.querySelector<HTMLElement>(".oa-shell-header");
  if (!el) throw new Error("no shell header");
  return el;
};
const bar = () => document.querySelector<HTMLElement>(".oa-sticky-slot");
const inBar = () => {
  const el = bar();
  if (!el) throw new Error("no sticky slot");
  return within(el);
};
/** The desktop scroller is #oa-main; the phone page scrolls the window. */
const scrollTo = (y: number) => {
  const main = document.getElementById("oa-main") as HTMLElement;
  act(() => {
    main.scrollTop = y;
    fireEvent.scroll(main);
  });
};
const viewport = (width: number) => {
  vi.stubGlobal("matchMedia", (query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    return {
      matches: max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    };
  });
};
const ready = () =>
  waitFor(() =>
    expect(
      document.querySelector("[data-library-select-trigger]"),
    ).not.toBeNull(),
  );

const folderReady = () =>
  screen.findByRole("heading", { name: "Customer research" });

afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { oaDesktop?: unknown }).oaDesktop;
});

describe.each([false, true])("flag off · hosted=%s", (hosted) => {
  it.each(["/", `/f/${FOLDER}`])("leaves %s chrome alone", async (path) => {
    setup({ on: false, hosted });
    mount(path);
    await screen.findByRole("searchbox");
    scrollTo(600);
    expect(bar()).toBeNull();
    expect(document.querySelector(".oa-sticky-search")).toBeNull();
    expect(header().hasAttribute("data-sticky")).toBe(false);
    // The search box is still the header's own child, as today.
    expect(
      header().querySelector("[data-library-search]")?.parentElement
        ?.parentElement,
    ).toBe(header());
  });
});

describe.each([false, true])("flag on · hosted=%s", (hosted) => {
  it("is today's header at the top, and morphs once scrolled", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    expect(header().getAttribute("data-sticky")).toBe("top");
    expect(bar()?.childElementCount).toBe(0);
    scrollTo(400);
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByText("Library")).toBeVisible();
    for (const name of ["Search", "Select", /^Sort:/, "Grid view", /^New/])
      expect(inBar().getByRole("button", { name })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
    scrollTo(0);
    expect(header().getAttribute("data-sticky")).toBe("top");
    expect(bar()?.childElementCount).toBe(0);
  });

  it("holds its state through jitter inside the 24px deadband", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    const at = (y: number, mode: string) => {
      scrollTo(y);
      expect(header().getAttribute("data-sticky"), `at ${y}`).toBe(mode);
    };
    at(150, "top");
    at(151, "bar");
    at(149, "bar");
    at(127, "bar");
    at(126, "top");
    at(149, "top");
    at(151, "bar");
  });

  it("opens search from the button and closes it on Escape", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Search" }));
    const box = screen.getByRole("searchbox");
    expect(header().getAttribute("data-sticky")).toBe("search");
    expect(box).toHaveFocus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(header().getAttribute("data-sticky")).toBe("bar");
    expect(inBar().getByRole("button", { name: "Search" })).toHaveFocus();
  });

  it("leaves no copy behind when there is no button to close onto", async () => {
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: () => ({ finished: Promise.resolve() }),
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 100, 30),
    );
    try {
      setup({ hosted });
      mount("/");
      await ready();
      scrollTo(400);
      await act(async () => {});
      fireEvent.click(inBar().getByRole("button", { name: "Search" }));
      const real = Element.prototype.querySelector;
      vi.spyOn(header(), "querySelector").mockImplementation(function (
        this: Element,
        selector: string,
      ) {
        return selector === ".oa-sticky-search-btn"
          ? null
          : real.call(this, selector);
      });
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
      });
      expect(document.querySelector(".oa-sticky-ghost")).toBeNull();
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate;
    }
  });

  it("closes search when focus leaves it", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Search" }));
    act(() => screen.getByRole("searchbox").blur());
    expect(header().getAttribute("data-sticky")).toBe("bar");
  });

  it('opens search with "/" while scrolled', async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.keyDown(document.body, { key: "/" });
    expect(header().getAttribute("data-sticky")).toBe("search");
    expect(screen.getByRole("searchbox")).toHaveFocus();
  });

  it("switches view from the bar", async () => {
    setup({ hosted });
    const router = mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "List view" }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ view: "list" }),
    );
  });

  it("moves the selection bar into the top bar", async () => {
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    fireEvent.click(inBar().getByRole("button", { name: "Select" }));
    const pick = await screen.findAllByRole("checkbox");
    fireEvent.click(pick[0] as HTMLElement);
    const actions = await within(header()).findByRole("group", {
      name: "Selection actions",
    });
    expect(header().getAttribute("data-sticky")).toBe("selecting");
    expect(
      document.querySelectorAll("[data-library-selection-bar]"),
    ).toHaveLength(1);
    fireEvent.click(within(actions).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(header().getAttribute("data-sticky")).toBe("bar"),
    );
  });

  it("truncates a deep folder to the parent and the folder", async () => {
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    const nav = inBar().getByRole("navigation", { name: "Folder path" });
    const root = within(nav).getByRole("link", { name: "My Artifacts" });
    expect(root).toHaveTextContent("…");
    expect(root).toHaveAttribute("title", "My Artifacts");
    expect(root).toHaveAttribute("href", "/");
    expect(within(nav).getByText("Q4 rollout")).toBeInTheDocument();
    expect(within(nav).getByText("Customer research")).toBeInTheDocument();
    expect(within(nav).queryByText("Launch")).toBeNull();
    expect(inBar().getByRole("button", { name: /^New/ })).toBeInTheDocument();
  });

  it("drops the parent with its arrow when the path does not fit", async () => {
    // jsdom lays nothing out: the folder name reads as cut while the parent shows.
    const cut = () =>
      document.querySelector(".oa-sticky-path")?.textContent?.includes("Q4")
        ? 200
        : 100;
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(
      cut,
    );
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    const nav = inBar().getByRole("navigation", { name: "Folder path" });
    expect(nav).toHaveTextContent(/^…Customer research$/);
    expect(nav.querySelectorAll("svg")).toHaveLength(1);
  });

  it("uses the phone set up to 1100px", async () => {
    viewport(1100);
    setup({ hosted });
    mount("/");
    await ready();
    scrollTo(400);
    expect(inBar().queryByRole("button", { name: "Select" })).toBeNull();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
  });

  it("shows the phone set: folder name, search, filter and New", async () => {
    viewport(390);
    setup({ hosted });
    mount(`/f/${FOLDER}`);
    await folderReady();
    scrollTo(400);
    expect(inBar().getByText("Customer research")).toBeVisible();
    expect(inBar().queryByRole("navigation")).toBeNull();
    expect(inBar().getByRole("button", { name: "Search" })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /Filter/ })).toBeInTheDocument();
    expect(inBar().getByRole("button", { name: /^New/ })).toBeInTheDocument();
    for (const name of ["Select", /^Sort:/, "List view"])
      expect(inBar().queryByRole("button", { name })).toBeNull();
  });
});

it("keeps today's header inside the desktop app", async () => {
  (window as { oaDesktop?: unknown }).oaDesktop = { isDesktop: true };
  setup();
  mount("/");
  await screen.findByRole("searchbox");
  scrollTo(600);
  expect(bar()).toBeNull();
});

it.each(["/archived", "/trash", "/inbox"])(
  "keeps today's header on %s",
  async (path) => {
    setup();
    mount(path);
    await screen.findByRole("searchbox");
    scrollTo(600);
    await waitFor(() =>
      expect(header().getAttribute("data-sticky")).toBe("top"),
    );
    expect(bar()?.childElementCount).toBe(0);
  },
);
