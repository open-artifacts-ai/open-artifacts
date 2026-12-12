import type { CSSProperties } from "react";

export function OaMark({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      aria-hidden="true"
      className={className}
      style={{ flex: "none", display: "block" }}
    >
      <path
        fill="currentColor"
        d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
      />
      <path
        fill="var(--oa-brand-accent, var(--oa-accent, #2350D0))"
        d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
      />
    </svg>
  );
}

export type UiIconName =
  | "lib"
  | "inbox"
  | "check"
  | "folder"
  | "search"
  | "bell"
  | "gear"
  | "dots"
  | "radio"
  | "doc"
  | "share"
  | "lock";

export function UiIcon({
  name,
  size = 14,
  style,
}: {
  name: UiIconName;
  size?: number;
  style?: CSSProperties;
}) {
  const baseStyle: CSSProperties = {
    flex: "none",
    display: "block",
    ...style,
  };
  switch (name) {
    case "lib":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <rect
            x="2"
            y="2"
            width="5"
            height="5"
            rx="1.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <rect
            x="9"
            y="2"
            width="5"
            height="5"
            rx="1.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <rect
            x="2"
            y="9"
            width="5"
            height="5"
            rx="1.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <rect
            x="9"
            y="9"
            width="5"
            height="5"
            rx="1.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
        </svg>
      );
    case "inbox":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M2.5 9.5L4.2 3.5h7.6l1.7 6v3.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3.5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M2.5 9.5h3.2l1 1.6h2.6l1-1.6h3.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
        </svg>
      );
    case "check":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M5.4 8.2l1.8 1.8 3.5-3.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "folder":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
        </svg>
      );
    case "search":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle
            cx="7"
            cy="7"
            r="4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M10.5 10.5L14 14"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "bell":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M4.2 6.8a3.8 3.8 0 0 1 7.6 0c0 2.7 1 3.7 1.4 4.2H2.8c.4-.5 1.4-1.5 1.4-4.2z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M6.6 12.8a1.6 1.6 0 0 0 2.8 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );
    case "gear":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle
            cx="8"
            cy="8"
            r="2.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );
    case "dots":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle cx="4" cy="8" r="1.25" fill="currentColor" />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" />
          <circle cx="12" cy="8" r="1.25" fill="currentColor" />
        </svg>
      );
    case "radio":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle cx="8" cy="8" r="1.4" fill="currentColor" />
          <path
            d="M4.8 11.2a4.5 4.5 0 0 1 0-6.4M11.2 4.8a4.5 4.5 0 0 1 0 6.4M2.7 13.3a7.5 7.5 0 0 1 0-10.6M13.3 2.7a7.5 7.5 0 0 1 0 10.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );
    case "doc":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M5.5 8h5M5.5 10.5h3.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
    case "share":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M8 2.5v7M5.5 5L8 2.5 10.5 5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M3 9.5v3a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case "lock":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <rect
            x="3.2"
            y="7"
            width="9.6"
            height="6.8"
            rx="1.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M5.2 7V5.2a2.8 2.8 0 0 1 5.6 0V7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}
