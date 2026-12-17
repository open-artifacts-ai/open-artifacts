import { Fragment, type ReactNode, useMemo, useSyncExternalStore } from "react";
import {
  type Block,
  hostAfterLabel,
  type Inline,
  parseInlineOnly,
  parseMarkdown,
} from "./mdparse";

/** Renders the safe subset from markdown.ts as React elements. The only elements
    are div, p, strong, em, code, pre, blockquote, ul, ol, li and a (plus whatever
    `text` returns for plain text, e.g. mention chips). Never HTML. */
type TextFn = (s: string, key: string) => ReactNode;

// Not surfaces.tsx's useCoarsePointer: that module imports asks, which imports this one.
const COARSE = "(pointer: coarse)";
const onCoarse = (cb: () => void) => {
  const m = window.matchMedia?.(COARSE);
  m?.addEventListener?.("change", cb);
  return () => m?.removeEventListener?.("change", cb);
};
const isCoarse = () => window.matchMedia?.(COARSE).matches ?? false;

/** #2348: with no hover (touch), the link's host after its label, muted. */
function LinkHost({ href, label }: { href: string; label: string }) {
  const coarse = useSyncExternalStore(onCoarse, isCoarse, () => false);
  const host = coarse ? hostAfterLabel(href, label) : null;
  return host ? <span className="text-muted-foreground"> ({host})</span> : null;
}

function inline(
  nodes: Inline[],
  text: TextFn,
  key: string,
  links = true,
): ReactNode[] {
  return nodes.map((n, i) => {
    const k = `${key}.${i}`;
    switch (n.t) {
      case "text":
        return <Fragment key={k}>{text(n.s, k)}</Fragment>;
      case "b":
        return <strong key={k}>{inline(n.c, text, k, links)}</strong>;
      case "i":
        return <em key={k}>{inline(n.c, text, k, links)}</em>;
      case "code":
        return (
          <code
            key={k}
            className="rounded bg-muted px-1 font-mono text-[0.9em] [overflow-wrap:anywhere]"
          >
            {n.s}
          </code>
        );
      default:
        // Inside a button: the text only, never an interactive element.
        if (!links) return <Fragment key={k}>{n.label}</Fragment>;
        return (
          <Fragment key={k}>
            <a
              href={n.href}
              target="_blank"
              rel="noopener noreferrer"
              className="underline [overflow-wrap:anywhere]"
            >
              {n.label}
            </a>
            <LinkHost href={n.href} label={n.label} />
          </Fragment>
        );
    }
  });
}

/** Text lines stay readable in a wide pane; code, quotes and cards use the full width. */
const P = "m-0 max-w-[72ch] whitespace-pre-wrap break-words";

function blocks(bs: Block[], text: TextFn, key: string): ReactNode[] {
  return bs.map((b, i) => {
    const k = `${key}.${i}`;
    switch (b.t) {
      case "p":
        return (
          <p key={k} className={P}>
            {inline(b.c, text, k)}
          </p>
        );
      case "h":
        return (
          <p key={k} className={`${P} font-semibold`}>
            <strong>{inline(b.c, text, k)}</strong>
          </p>
        );
      case "pre":
        return (
          <pre
            key={k}
            className="m-0 max-w-full overflow-x-auto rounded bg-muted p-2 font-mono text-[0.9em] leading-snug whitespace-pre"
          >
            <code className="block w-max min-w-full">{b.s}</code>
          </pre>
        );
      case "q":
        return (
          <blockquote
            key={k}
            className="m-0 flex flex-col gap-1 border-0 border-l-[3px] border-l-[color-mix(in_srgb,var(--oa-warning)_60%,transparent)] pl-2.5 text-muted-foreground"
          >
            {blocks(b.c, text, k)}
          </blockquote>
        );
      default: {
        const Tag = b.ordered ? "ol" : "ul";
        return (
          <Tag
            key={k}
            start={b.ordered && b.start !== 1 ? b.start : undefined}
            className={`m-0 max-w-[72ch] pl-5 ${b.ordered ? "list-decimal" : "list-disc"}`}
          >
            {b.items.map((it, j) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static parse output
              <li key={j} className={P}>
                {inline(it, text, `${k}.${j}`)}
              </li>
            ))}
          </Tag>
        );
      }
    }
  });
}

/** A comment body as formatted blocks. `text` renders each plain-text piece. */
export function Markdown({
  body,
  text = (s) => s,
}: {
  body: string;
  text?: TextFn;
}) {
  const parsed = useMemo(() => parseMarkdown(body), [body]);
  return renderMarkdown(parsed, text);
}

/** Render an already parsed comment, walking its plain text in reading order. */
export function renderMarkdown(parsed: Block[], text: TextFn) {
  return (
    <div className="flex flex-col gap-1.5">{blocks(parsed, text, "m")}</div>
  );
}

/** Inline markup only, as spans of phrasing content (safe inside a button). */
export function MarkdownInline({
  body,
  text = (s) => s,
  links = true,
}: {
  body: string;
  text?: TextFn;
  /** False: link text shows as plain text (inside a button). */
  links?: boolean;
}) {
  const parsed = useMemo(() => parseInlineOnly(body), [body]);
  return <>{inline(parsed, text, "m", links)}</>;
}
