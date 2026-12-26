// #4513: the DoR's row icons, drawn as in qa4kyjboqSssYV3C v1.
import type { ReactNode } from "react";
import type { IconName } from "./groups";

function Svg({
  children,
  size = 14,
  sw = 1.5,
  fill = "none",
}: {
  children: ReactNode;
  size?: number;
  sw?: number;
  fill?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={fill}
      stroke="currentColor"
      strokeWidth={sw}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function PaletteIcon({ name }: { name: IconName }) {
  switch (name) {
    case "slides":
      return (
        <Svg>
          <rect x="2" y="3" width="12" height="8.5" rx="1.5" />
          <path d="M8 11.5V14M5.5 14h5" />
        </Svg>
      );
    case "html":
      return (
        <Svg>
          <path d="M5.5 5 2.5 8l3 3M10.5 5l3 3-3 3M8.8 3.5l-1.6 9" />
        </Svg>
      );
    case "design":
      return (
        <Svg>
          <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
          <rect x="2.5" y="9" width="11" height="4.5" rx="1" />
        </Svg>
      );
    case "folder":
      return (
        <Svg>
          <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
        </Svg>
      );
    case "nav":
      return (
        <Svg>
          <path d="M3.5 8h9M8.5 4l4 4-4 4" />
        </Svg>
      );
    case "plus":
      return (
        <Svg sw={1.6}>
          <path d="M8 3.5v9M3.5 8h9" />
        </Svg>
      );
    case "share":
      return (
        <Svg>
          <path d="M10.5 4.5 13 7l-2.5 2.5M13 7H6.5a3.5 3.5 0 0 0-3.5 3.5V12" />
        </Svg>
      );
    case "pdf":
      return (
        <Svg>
          <path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10" />
        </Svg>
      );
    case "link":
      return (
        <Svg>
          <path d="M6.5 9.5 9.5 6.5M5.5 7.5 4 9a2.1 2.1 0 0 0 3 3l1.5-1.5M10.5 8.5 12 7a2.1 2.1 0 0 0-3-3L7.5 5.5" />
        </Svg>
      );
    case "comment":
      return (
        <Svg>
          <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.5L3 14v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" />
        </Svg>
      );
    case "history":
      return (
        <Svg>
          <path d="M3 8a5 5 0 1 0 1.4-3.5L3 6" />
          <path d="M3 3.5V6h2.5M8 5.5V8l1.8 1.2" />
        </Svg>
      );
    case "theme":
      return (
        <Svg>
          <circle cx="8" cy="8" r="5" />
          <path d="M8 3v10a5 5 0 0 0 0-10Z" fill="currentColor" />
        </Svg>
      );
    case "tab":
      return (
        <Svg>
          <rect x="2" y="3" width="12" height="10" rx="1.5" />
          <path d="M2 6h12M6 3v3" />
        </Svg>
      );
    case "search":
      return (
        <Svg size={15} sw={1.6}>
          <circle cx="7.25" cy="7.25" r="4.75" />
          <path d="M10.75 10.75 14 14" />
        </Svg>
      );
    case "meeting":
      return (
        <Svg>
          <path d="M5.5 2v2M10.5 2v2" />
          <rect x="2.25" y="3.25" width="11.5" height="10.5" rx="1.5" />
          <path d="M2.25 6.5h11.5" />
        </Svg>
      );
    case "browser-clip":
      return (
        <svg
          width={14}
          height={14}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18M7 6.5h.01M10 6.5h.01M12 12v5M9.5 14.5 12 17l2.5-2.5" />
        </svg>
      );
    default:
      return (
        <Svg>
          <path d="M4 2h5.5L13 5.5V14H4z" />
          <path d="M9.5 2v3.5H13" />
          <path d="M6.2 8.5h4.6M6.2 11h3.2" />
        </Svg>
      );
  }
}
