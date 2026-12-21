// #2753: headless Chrome has no notch, so computed env() values can't be
// tested; assert the rules exist where fixed or full-bleed things need them.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const css = (p: string) => read(`../src/${p}`);

describe("safe-area insets (viewport-fit=cover)", () => {
  it("the viewport meta asks for cover", () => {
    expect(read("../index.html")).toMatch(/viewport-fit=cover/);
  });
  it("every screen: sides on body, top on App Shell header or standalone main region", () => {
    const s = css("styles.css");
    expect(s).toMatch(/body\s*{[^}]*padding-left:\s*env\(safe-area-inset-left/);
    expect(s).toMatch(
      /body\s*{[^}]*padding-right:\s*env\(safe-area-inset-right/,
    );
    expect(s).toMatch(
      /#oa-main:not\(\.oa-bare\):not\(\[data-shell-main\]\)\s*{[^}]*padding-top:\s*env\(safe-area-inset-top/,
    );
    // #5480: inside AppLayout the opaque header owns safe-area-inset-top and
    // grows by it so controls sit below the status bar / Dynamic Island.
    expect(s).toMatch(
      /\.oa-shell-header\s*{[^}]*height:\s*calc\(3rem \+ env\(safe-area-inset-top[^}]*padding-top:\s*env\(safe-area-inset-top/,
    );
    expect(s).toMatch(
      /\.oa-shell-header\s*{[^}]*top:\s*var\(--oa-shell-vv-top,\s*0px\)/,
    );
    expect(css("inbox/searchable-inbox.css")).toMatch(
      /scroll-margin-top:\s*calc\(3rem \+ env\(safe-area-inset-top,\s*0px\) \+ 8px\)/,
    );
  });
  it("the viewer: top inset and a cap under the status bar", () => {
    const v = css("viewer/viewer.css");
    expect(v).toMatch(
      /\.oa-bare\s*{[^}]*padding-top:\s*env\(safe-area-inset-top/,
    );
    expect(v).toMatch(/\.oa-bare::before/);
    // #3442: on phones the opaque sticky title bar owns safe-area-inset-top
    // from y=0, and ::before only shows when the visual viewport is panned.
    expect(v).toMatch(
      /\.oa-vt\s*{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*padding-top:\s*calc\(8px \+ env\(safe-area-inset-top/,
    );
    expect(v).toMatch(/html:not\(\[data-oa-vv-panned\]\)/);
  });
  it("fixed things keep off the notch: toolbar, sheets, toasts", () => {
    expect(css("viewer/viewer.css")).toMatch(
      /\.oa-doc-toolbar\s*{[^}]*left:\s*env\(safe-area-inset-left[^}]*right:\s*env\(safe-area-inset-right/,
    );
    const sheets = css("viewer/comments/surfaces.tsx");
    expect(sheets).toMatch(/env\(safe-area-inset-left\)/);
    expect(sheets).toMatch(/env\(safe-area-inset-right\)/);
    expect(css("layout/toast.tsx")).toMatch(/safe-area-inset-right/);
  });
});
