import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { boot, type Loaders, specifiersOf } from "../src/boot-core";

const loaders = (): Loaders => ({
  core: () => import("../src/core"),
  ui: () => import("../src/ui/index"),
  icons: () => import("../src/icons"),
  charts: () => import("../src/charts"),
  transpile: () => import("../src/transpile"),
  tailwind: async () => undefined,
});

const page = (src: string) => {
  document.documentElement.removeAttribute("data-oa-ready");
  document.documentElement.className = "";
  document.head.innerHTML = "";
  document.body.innerHTML = `<div id="root"></div><script type="text/oa-jsx">${"__SRC__"}</script>`;
  (document.querySelector("script") as HTMLScriptElement).textContent = src;
};

const SAMPLE = `
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Check } from "lucide-react";
import { BarChart, Bar } from "recharts";
import { cn } from "@/lib/utils";

const data = [{ n: "a", v: 3 }, { n: "b", v: 5 }];

export default function App(): JSX.Element {
  const [n, setN] = useState<number>(0);
  return (
    <Card className={cn("p-2", n > 0 && "bumped")}>
      <CardContent>
        <Button data-testid="btn" onClick={() => setN(n + 1)}>
          <Check data-testid="icon" /> clicked {n}
        </Button>
        <BarChart width={200} height={100} data={data}>
          <Bar dataKey="v" />
        </BarChart>
      </CardContent>
    </Card>
  );
}
`;

beforeEach(() => {
  delete (window as { openArtifacts?: unknown }).openArtifacts;
});

describe("react-v1 boot", () => {
  it("mounts a text/oa-jsx component with a shadcn Button, lucide icon and recharts chart, then sets data-oa-ready", async () => {
    page(SAMPLE);
    await boot({ loaders: loaders() });
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe("1");
    const btn = document.querySelector('[data-testid="btn"]');
    expect(btn?.tagName).toBe("BUTTON");
    expect(btn?.className).toContain("bg-primary");
    expect(btn?.textContent).toContain("clicked 0");
    expect(document.querySelector('svg[data-testid="icon"]')).not.toBeNull();
    expect(document.querySelector(".recharts-wrapper")).not.toBeNull();
    expect(
      document.querySelector("style[data-oa-runtime]")?.textContent,
    ).toContain("--background");
  });

  it("reports an unknown bare import in the overlay", async () => {
    page(`import _ from "lodash"; export default () => <p>{_.id}</p>;`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ loaders: loaders() });
    const box = document.querySelector("[data-oa-error]");
    expect(box?.textContent).toContain('Cannot import "lodash"');
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe(
      "error",
    );
    err.mockRestore();
  });

  it("reports an unknown shadcn component", async () => {
    page(
      `import { X } from "@/components/ui/nope"; export default () => <X />;`,
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ loaders: loaders() });
    expect(document.querySelector("[data-oa-error]")?.textContent).toContain(
      "@/components/ui/nope",
    );
    err.mockRestore();
  });

  it("shows a render error in the ErrorBoundary", async () => {
    page(`export default function A() { throw new Error("boom"); }`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ loaders: loaders() });
    expect(document.querySelector("[data-oa-error]")?.textContent).toContain(
      "boom",
    );
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe(
      "error",
    );
    err.mockRestore();
  });

  it("errors when the page has no default export", async () => {
    page(`export const x = 1;`);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await boot({ loaders: loaders() });
    expect(document.querySelector("[data-oa-error]")?.textContent).toContain(
      "export default",
    );
    err.mockRestore();
  });

  it("follows openArtifacts.theme and onTheme", async () => {
    let cb: ((t: "light" | "dark") => void) | undefined;
    (window as unknown as { openArtifacts: unknown }).openArtifacts = {
      theme: "dark",
      onTheme: (f: (t: "light" | "dark") => void) => {
        cb = f;
        return () => {};
      },
    };
    page(`export default () => <p>hi</p>;`);
    await boot({ loaders: loaders() });
    const html = document.documentElement;
    expect(html.classList.contains("dark")).toBe(true);
    expect(html.getAttribute("data-theme")).toBe("dark");
    cb?.("light");
    expect(html.classList.contains("dark")).toBe(false);
    expect(html.getAttribute("data-theme")).toBe("light");
    cb?.("dark");
    expect(html.classList.contains("dark")).toBe(true);
  });

  it("default imports work: clsx is callable, React is the module (sucrase interop)", async () => {
    page(`
import clsx from "clsx";
import React from "react";
import twMerge from "tailwind-merge";
import * as NS from "react";
export default function A() {
  return React.createElement("p", { "data-testid": "d", className: clsx("a", false, "b") }, typeof clsx + typeof NS.useState + typeof React.useState);
}`);
    await boot({ loaders: loaders() });
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe("1");
    const p = document.querySelector('[data-testid="d"]');
    expect(p?.className).toBe("a b");
    expect(p?.textContent).toBe("functionfunctionfunction");
  });

  it("data-oa-ready waits for Tailwind's first build, not just the first commit", async () => {
    page(`export default () => <button data-testid="b">x</button>;`);
    let built: () => void = () => {};
    const tailwind = new Promise<void>((r) => {
      built = r;
    });
    const done = boot({ loaders: { ...loaders(), tailwind: () => tailwind } });
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="b"]')).not.toBeNull(),
    );
    expect(document.documentElement.getAttribute("data-oa-ready")).toBeNull();
    built();
    await done;
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe("1");
  });

  it("the Tailwind wait is bounded: a compiler that never builds still ends ready", async () => {
    page(`export default () => <p>hi</p>;`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await boot({
      loaders: { ...loaders(), tailwind: () => new Promise(() => {}) },
      tailwindWaitMs: 5,
    });
    expect(document.documentElement.getAttribute("data-oa-ready")).toBe("1");
    warn.mockRestore();
  });

  it("v1 output is frozen: unhashed chunk names, v2 for breaking changes", () => {
    const build = readFileSync(
      join(process.cwd(), "scripts/build.mjs"),
      "utf8",
    );
    expect(build).toContain('chunkFileNames: "[name].js"');
    expect(build).not.toMatch(/\[hash\]/);
    expect(build).toContain("react-v2");
    const entry = readFileSync(join(process.cwd(), "src/entry.ts"), "utf8");
    expect(entry).toContain("v1 OUTPUT IS FROZEN");
    expect(entry).toContain("/_oa/react-v2/");
  });

  it("finds the specifiers a transpiled module requires", () => {
    expect(
      specifiersOf(
        `var a=require("react");var b = require('lucide-react');require("react")`,
      ),
    ).toEqual(["react", "lucide-react"]);
  });
});
