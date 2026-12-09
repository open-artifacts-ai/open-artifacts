const icon = (d: string) => () => (
  <svg
    viewBox="0 0 16 16"
    width="20"
    height="20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={d} />
  </svg>
);

export const SearchIcon = icon(
  "M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5 14 14",
);
export const LibraryIcon = icon("M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z");
export const TrashIcon = icon(
  "M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.5 7v4M9.5 7v4",
);

// Paths and dimensions from the search v2 mock.
const filterIcons = {
  caret: { size: 11, stroke: 2.6, path: "M6 9l6 6 6-6" },
  remove: { size: 11, stroke: 2.8, path: "M6 6l12 12M18 6L6 18" },
  plus: { size: 14, stroke: 2.4, path: "M12 5v14M5 12h14" },
  check: { size: 16, stroke: 2.4, path: "M5 12.5l4.5 4.5L19 7.5" },
  filter: { size: 15, stroke: 2, path: "M4 6h16M7 12h10M10 18h4" },
  sort: {
    size: 14,
    stroke: 2.2,
    path: "M7 4v16M3.5 16.5 7 20l3.5-3.5M17 20V4M13.5 7.5 17 4l3.5 3.5",
  },
};

export function FilterIcon({ name }: { name: keyof typeof filterIcons }) {
  const { size, stroke, path } = filterIcons[name];
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
    >
      <path d={path} />
    </svg>
  );
}
