// Paths from knxfctpi8hf1gaWU v1.
const icons = {
  "oa-mark": (
    <>
      <path
        fill="currentColor"
        d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
      />
      <path
        fill="var(--oa-accent)"
        d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
      />
    </>
  ),
  launch: (
    <>
      <path
        d="M8 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V8M7 9l7-7m-5 0h5v5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </>
  ),
  folder: (
    <>
      <g fill="none" stroke="currentColor" strokeWidth="1.7">
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path>
      </g>
    </>
  ),
  "ic-bell": (
    <>
      <path
        d="M8 2a4 4 0 0 0-4 4v2.6L2.8 11h10.4L12 8.6V6a4 4 0 0 0-4-4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path
        d="M6.4 13a1.7 1.7 0 0 0 3.2 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </>
  ),
  "ic-doc": (
    <>
      <path
        d="M4 2h5.5L13 5.5V14H4V2z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M9.5 2v3.5H13"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </>
  ),
  "ic-info": (
    <>
      <circle
        cx="8"
        cy="8"
        r="5.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M8 7.2v3.6M8 5.2h.01"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </>
  ),
};
export function HandoffIcon({
  name,
  size = 16,
}: {
  name: keyof typeof icons;
  size?: number;
}) {
  const units = name === "folder" ? 24 : name === "oa-mark" ? 32 : 16;
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox={["0", "0", units, units].join(" ")}
    >
      {icons[name]}
    </svg>
  );
}
