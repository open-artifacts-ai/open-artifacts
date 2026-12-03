// #1293: in-app links between the bus pages, with their search params.
// #3533 slice 2: the Agents page has no tabs of its own any more (one list and
// its details panel); its old sections live in Settings › Agents.
import { useNavigate } from "@tanstack/react-router";
import type { ComponentProps } from "react";

/** A text link in body copy. */
export const LINK = "underline underline-offset-2";

const href = (
  to: string,
  search: Record<string, string | undefined>,
  hash?: string,
) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(search)) if (v) p.set(k, v);
  const s = p.toString();
  return `${s ? `${to}?${s}` : to}${hash ? `#${hash}` : ""}`;
};

/** A plain link that navigates in-app (modifier clicks open as usual). */
export function BusLink({
  to,
  search = {},
  hash,
  onClick,
  ...rest
}: Omit<ComponentProps<"a">, "href"> & {
  to: string;
  search?: Record<string, string | undefined>;
  /** A section on the target page (`/settings/agents#roles`), #3533. */
  hash?: string;
}) {
  const navigate = useNavigate();
  return (
    <a
      {...rest}
      href={href(to, search, hash)}
      onClick={(e) => {
        onClick?.(e);
        if (
          e.defaultPrevented ||
          e.button !== 0 ||
          e.metaKey ||
          e.ctrlKey ||
          e.shiftKey ||
          e.altKey
        )
          return;
        e.preventDefault();
        void navigate({
          to,
          search,
          ...(hash ? { hash } : {}),
        } as never);
      }}
    />
  );
}
