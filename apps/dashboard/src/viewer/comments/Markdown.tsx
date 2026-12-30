import { Fragment, type ReactNode, useMemo, useSyncExternalStore } from "react";
import {
  type AlertKind,
  type Block,
  hostAfterLabel,
  type Inline,
  type ListBlock,
  parseInlineOnly,
  parseMarkdown,
  type TableAlign,
} from "./mdparse";
import "./markdown.css";

/** Renders the safe GFM subset from mdparse.ts as React elements. Never HTML. */
type TextFn = (s: string, key: string) => ReactNode;

const ALERT_LABELS: Record<AlertKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const ALIGN_CLASS: Record<Exclude<TableAlign, null>, string> = {
  left: "oa-cm-align-left",
  center: "oa-cm-align-center",
  right: "oa-cm-align-right",
};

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
      case "s":
        return (
          <del key={k} className="line-through opacity-80">
            {inline(n.c, text, k, links)}
          </del>
        );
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

/** Text lines stay readable in a wide pane; code, quotes, tables and cards use the full width. */
const P = "m-0 max-w-[72ch] whitespace-pre-wrap break-words";

function renderList(b: ListBlock, text: TextFn, key: string): ReactNode {
  const Tag = b.ordered ? "ol" : "ul";
  const allTasks =
    b.items.length > 0 && b.items.every((it) => it.checked !== undefined);
  const listClass = allTasks
    ? "m-0 max-w-[72ch] oa-cm-list oa-cm-task-list"
    : `m-0 max-w-[72ch] pl-5 oa-cm-list ${b.ordered ? "list-decimal" : "list-disc"}`;
  return (
    <Tag
      key={key}
      start={b.ordered && b.start !== 1 ? b.start : undefined}
      className={listClass}
    >
      {b.items.map((it, j) => {
        const isTask = it.checked !== undefined;
        const itemClass = isTask
          ? `${P} oa-cm-task-item${it.checked ? " oa-cm-task-item-done" : ""}`
          : P;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: static parse output
          <li key={j} className={itemClass}>
            {isTask && (
              <input
                type="checkbox"
                checked={it.checked}
                disabled
                readOnly
                className="oa-cm-task-box"
              />
            )}
            {inline(it.c, text, `${key}.${j}`)}
            {it.children?.map((child, cIdx) =>
              renderList(child, text, `${key}.${j}.c${cIdx}`),
            )}
          </li>
        );
      })}
    </Tag>
  );
}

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
      case "hr":
        return <hr key={k} className="oa-cm-hr" />;
      case "q":
        if (b.alert) {
          return (
            <blockquote
              key={k}
              className={`oa-cm-alert oa-cm-alert-${b.alert}`}
              data-alert={b.alert}
            >
              <p className="oa-cm-alert-title">{ALERT_LABELS[b.alert]}</p>
              {blocks(b.c, text, k)}
            </blockquote>
          );
        }
        return (
          <blockquote
            key={k}
            className="m-0 flex flex-col gap-1 border-0 border-l-[3px] border-l-[color-mix(in_srgb,var(--oa-warning)_60%,transparent)] pl-2.5 text-muted-foreground"
          >
            {blocks(b.c, text, k)}
          </blockquote>
        );
      case "table":
        return (
          <div key={k} className="oa-cm-table-wrap">
            <table className="oa-cm-table">
              <thead>
                <tr>
                  {b.header.map((cell, cIdx) => {
                    const al = b.align[cIdx];
                    return (
                      <th
                        // biome-ignore lint/suspicious/noArrayIndexKey: static parse output
                        key={cIdx}
                        className={al ? ALIGN_CLASS[al] : undefined}
                      >
                        {inline(cell, text, `${k}.h${cIdx}`)}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((row, rIdx) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: static parse output
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => {
                      const al = b.align[cIdx];
                      return (
                        <td
                          // biome-ignore lint/suspicious/noArrayIndexKey: static parse output
                          key={cIdx}
                          className={al ? ALIGN_CLASS[al] : undefined}
                        >
                          {inline(cell, text, `${k}.r${rIdx}.${cIdx}`)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return renderList(b, text, k);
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
