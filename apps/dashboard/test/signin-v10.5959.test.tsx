// #5959: the v10 sign-in look: the picture's pause button, the stop pages, and
// that the second Access state failure lands on words the page has.
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { resetLayersClock } from "../src/pages/auth/Layers";
import { installHarness, mountHosted } from "./harness";

installHarness();

beforeEach(() => resetLayersClock());

const reduceMotion = (matches: boolean) =>
  vi.spyOn(window, "matchMedia").mockImplementation(
    (media) =>
      ({
        matches: matches && media.includes("reduced-motion"),
        media,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }) as unknown as MediaQueryList,
  );

const scene = () => document.querySelector(".oa-auth .scene");

it("the picture plays, pauses and plays again", async () => {
  reduceMotion(false);
  mountHosted("/sign-in");
  const pause = await screen.findByRole("button", { name: "Pause animation" });
  expect(scene()).not.toHaveClass("held");
  fireEvent.click(pause);
  expect(scene()).toHaveClass("held");
  fireEvent.click(screen.getByRole("button", { name: "Play animation" }));
  expect(scene()).not.toHaveClass("held");
});

it("reduced motion: still and fully apart, with a labelled button that plays it", async () => {
  reduceMotion(true);
  mountHosted("/sign-in");
  const play = await screen.findByRole("button", { name: "Play animation" });
  expect(play).toHaveTextContent("Play animation");
  expect(scene()).toHaveClass("held");
  expect(scene()).toHaveAttribute("style", "--o: -2.950s;");
  fireEvent.click(play);
  expect(scene()).not.toHaveClass("held");
});

it("Access mode, a second state failure: says so and keeps next", async () => {
  mountHosted("/sign-in?error=expired&next=%2Fa%2Fq", { mode: "access" });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Login took too long. Try again.",
  );
  expect(
    screen.getByRole("link", { name: "Continue with single sign-on" }),
  ).toHaveAttribute("href", "/auth/login?next=%2Fa%2Fq");
});
