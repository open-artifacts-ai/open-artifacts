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
  | "lock"
  | "cloud-off"
  | "alert"
  | "key"
  | "refresh";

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
          viewBox="0 0 24 24"
          aria-hidden="true"
          style={baseStyle}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
          <circle cx="12" cy="12" r="3" />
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
    case "cloud-off":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M2.5 2.5l15 15"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M16.2 13.7A3.4 3.4 0 0 0 15.1 7.2h-.6a5.1 5.1 0 0 0-7.7-3.4M5.4 6.1A4.8 4.8 0 0 0 4.8 8a3.5 3.5 0 0 0 .3 7h8.2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "alert":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M8.7 3.4L2.3 14.5a1.5 1.5 0 0 0 1.3 2.25h12.8a1.5 1.5 0 0 0 1.3-2.25L11.3 3.4a1.5 1.5 0 0 0-2.6 0z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path
            d="M10 7.6v3.7M10 14h.01"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      );
    case "key":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 20 20"
          aria-hidden="true"
          style={baseStyle}
        >
          <circle
            cx="6.8"
            cy="11.2"
            r="3.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="M9.6 8.8l7.2-5.4M14.3 5.3l1.7 2.2M12.2 6.9l1.4 1.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "refresh":
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 16 16"
          aria-hidden="true"
          style={baseStyle}
        >
          <path
            d="M13.2 8a5.2 5.2 0 1 1-1.4-3.5M13.2 2.8v2.7h-2.7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
