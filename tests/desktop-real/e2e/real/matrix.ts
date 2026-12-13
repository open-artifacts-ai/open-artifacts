/// <reference types="node" />
// The surface matrix (#4270 P02): one cell per surface, window size and
// theme, each recorded as pass, known_fail (tied to an audit gap id), fixed (a
// known gap that now passes) or fail. Written as JSON for tools and Markdown
// for people.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Variant {
  readonly key: string;
  readonly viewport: "desktop" | "390";
  readonly theme: "light" | "dark";
  /** Window content size. The workspace view gets the width in full. */
  readonly width: number;
  readonly height: number;
}

/** Desktop is the app's own default window; 390 is its minimum width. */
export const VARIANTS: readonly Variant[] = [
  {
    key: "desktop-light",
    viewport: "desktop",
    theme: "light",
    width: 1200,
    height: 820,
  },
  {
    key: "desktop-dark",
    viewport: "desktop",
    theme: "dark",
    width: 1200,
    height: 820,
  },
  {
    key: "390-light",
    viewport: "390",
    theme: "light",
    width: 390,
    height: 844,
  },
  { key: "390-dark", viewport: "390", theme: "dark", width: 390, height: 844 },
];

export type CellState = "pass" | "known_fail" | "fixed" | "fail";

export interface Cell {
  readonly surface: string;
  readonly variant: string;
  readonly state: CellState;
  /** The audit gap a known_fail or fixed cell is tied to. */
  readonly gap?: string;
  /** Why it failed, or what a passing cell could not exercise. */
  readonly detail?: string;
  /** Screenshot of the workspace view, relative to the matrix folder. */
  readonly shot?: string;
  readonly ms: number;
}

export interface MatrixMeta {
  readonly target: string;
  readonly origin: string;
  readonly startedAt: string;
  readonly notes: string[];
}

const MARK: Record<CellState, string> = {
  pass: "pass",
  known_fail: "known fail",
  fixed: "FIXED, update known-gaps.ts",
  fail: "FAIL",
};

export class Matrix {
  readonly cells: Cell[] = [];
  constructor(
    readonly dir: string,
    readonly meta: MatrixMeta,
    readonly surfaces: readonly { id: string; label: string }[],
  ) {
    mkdirSync(dir, { recursive: true });
  }

  record(cell: Cell): void {
    this.cells.push(cell);
    // After every cell, so a run that dies midway still leaves what it saw.
    this.write();
  }

  cell(surface: string, variant: string): Cell | undefined {
    return this.cells.find(
      (c) => c.surface === surface && c.variant === variant,
    );
  }

  /** Cells that were never recorded: a surface the walk did not reach. */
  missing(): string[] {
    const out: string[] = [];
    for (const s of this.surfaces)
      for (const v of VARIANTS)
        if (!this.cell(s.id, v.key)) out.push(`${s.id} @ ${v.key}`);
    return out;
  }

  write(): void {
    writeFileSync(
      join(this.dir, "matrix.json"),
      `${JSON.stringify(
        {
          ...this.meta,
          variants: VARIANTS,
          surfaces: this.surfaces,
          cells: this.cells,
        },
        null,
        2,
      )}\n`,
    );
    const head = `| Surface | ${VARIANTS.map((v) => v.key).join(" | ")} |`;
    const rule = `| --- | ${VARIANTS.map(() => "---").join(" | ")} |`;
    const rows = this.surfaces.map((s) => {
      const cols = VARIANTS.map((v) => {
        const c = this.cell(s.id, v.key);
        if (!c) return "not run";
        return c.gap ? `${MARK[c.state]} (${c.gap})` : MARK[c.state];
      });
      return `| ${s.label} | ${cols.join(" | ")} |`;
    });
    const details = this.cells
      .filter((c) => c.detail)
      .map((c) => `- ${c.surface} @ ${c.variant} (${c.state}): ${c.detail}`);
    writeFileSync(
      join(this.dir, "matrix.md"),
      [
        "# Desktop real-workspace matrix",
        "",
        `Target: ${this.meta.target} (${this.meta.origin}). Started ${this.meta.startedAt}.`,
        "",
        ...this.meta.notes.map((n) => `- ${n}`),
        "",
        head,
        rule,
        ...rows,
        "",
        "## Details",
        "",
        ...(details.length ? details : ["None."]),
        "",
      ].join("\n"),
    );
  }
}
