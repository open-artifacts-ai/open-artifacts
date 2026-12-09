import type { Format, Page } from "@oa/shared";

export const typeLabels = {
  html: "Page",
  slides: "Slides",
  doc: "Doc",
  design: "Design",
  pdf: "PDF",
  image: "Image",
  code: "Code",
} as const;
export type FilterType = keyof typeof typeLabels;
export const filterTypes = Object.keys(typeLabels) as FilterType[];

export function selectedTypes(format?: Format, formats?: string) {
  const values = formats?.split(",") ?? [format];
  return filterTypes.filter(
    (t) => values.includes(t) || (t === "doc" && values.includes("markdown")),
  );
}

// Keep the server's sort and cursor order across types. The existing endpoints
// can narrow a single format themselves. For a union, read through empty pages.
export async function readTypePage<T extends { format: Format }>(
  types: FilterType[],
  cursor: string | undefined,
  read: (cursor?: string, format?: Format) => Promise<Page<T>>,
): Promise<Page<T>> {
  if (!types.length || (types.length === 1 && types[0] !== "doc"))
    return read(cursor, types[0]);
  for (;;) {
    const page = await read(cursor);
    const items = page.items.filter((row) =>
      types.some((t) => t === (row.format === "markdown" ? "doc" : row.format)),
    );
    if (items.length || !page.nextCursor)
      return { items, nextCursor: page.nextCursor };
    cursor = page.nextCursor;
  }
}
