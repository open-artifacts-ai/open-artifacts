// Shared shadcn layout for the settings cards (Design: cards pad 20px,
// 16px at <= 600px; 12px from header to body; 16px between cards).

import { SETTINGS_REDESIGN_FLAG } from "@oa/shared";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Button as ShButton,
} from "@oa/ui/shadcn";
import type { ReactNode } from "react";
import { READ_ONLY_NOTICE } from "../api/errorCopy";
import { useFlag } from "../api/useFlag";
import { useFrozen } from "../auth/permissions";
import { toast } from "../layout/toast";

/** The settings pages' 880px measure, centered in the shell gutter. */
export const MEASURE = "mx-auto max-w-[880px]";
/** The card: its vertical padding and the header-to-body gap. */
export const CARD =
  "gap-[var(--oa-space-3)] rounded-[var(--oa-radius-lg)] py-[var(--oa-space-5)] shadow-none max-[600px]:py-[var(--oa-space-4)]";
/** The card's horizontal padding, on its header, content and footer. */
export const INSET =
  "px-[var(--oa-space-5)] max-[600px]:px-[var(--oa-space-4)]";
/** One vertical rhythm inside a card. */
export const GAP = "gap-[var(--oa-space-3)]";
/** Cards stack 16px apart. */
export const STACK = "grid min-w-0 grid-cols-1 gap-[var(--oa-space-4)]";

export const muted = "text-[length:var(--oa-text-xs)] text-muted-foreground";
export const errorText = "text-[length:var(--oa-text-sm)] text-destructive";

export function SettingsCard({
  id,
  title,
  subtitle,
  action,
  focusable = false,
  flat = false,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  /** The heading can take focus from code (not a tab stop). */
  focusable?: boolean;
  /**
   * A plain section on the page: no card, no border, no padding. Its title is
   * an h3 under the page's own section heading (Settings › Agents, #3533),
   * so a panel never sits inside a panel.
   */
  flat?: boolean;
  children: ReactNode;
}) {
  if (flat)
    return (
      <section
        aria-labelledby={id}
        className="grid min-w-0 gap-[var(--oa-space-3)]"
      >
        <div
          className={`flex min-h-[30px] items-center justify-between ${GAP}`}
        >
          <div className="grid min-w-0 gap-[2px]">
            <h3
              id={id}
              tabIndex={focusable ? -1 : undefined}
              className="text-[length:var(--oa-text-md)] font-semibold outline-none"
            >
              {title}
            </h3>
            {subtitle && <p className={`m-0 ${muted}`}>{subtitle}</p>}
          </div>
          {action}
        </div>
        <div className={`grid min-w-0 ${GAP}`}>{children}</div>
      </section>
    );
  return (
    <section aria-labelledby={id} className="min-w-0">
      <Card className={CARD}>
        <CardHeader
          className={`flex min-h-[30px] items-center justify-between ${GAP} ${INSET}`}
        >
          <div className="grid min-w-0 gap-[2px]">
            <CardTitle>
              <h2
                id={id}
                tabIndex={focusable ? -1 : undefined}
                className="text-[length:var(--oa-text-md)] font-semibold outline-none"
              >
                {title}
              </h2>
            </CardTitle>
            {subtitle && <p className={`m-0 ${muted}`}>{subtitle}</p>}
          </div>
          {action}
        </CardHeader>
        <CardContent className={`grid min-w-0 ${GAP} ${INSET}`}>
          {children}
        </CardContent>
      </Card>
    </section>
  );
}

export const copyText = async (
  text: string,
  ok: string,
  onCopied?: () => void,
  feedback?: { id: string; current: () => boolean },
) => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (feedback && !feedback.current()) return;
    toast({
      id: feedback?.id,
      title: "Couldn't copy",
      description: "Select it and copy it yourself.",
      tone: "danger",
    });
    return;
  }
  if (!feedback || feedback.current())
    toast({ id: feedback?.id, title: ok, tone: "success" });
  onCopied?.();
};

/** Code with its Copy button beside it (never over it); no outer padding, so
    it fits a card or a dialog. */
export function CodeBlock({
  children,
  copy,
  label,
  disabled = false,
}: {
  children: ReactNode;
  copy: string;
  label: string;
  /** The button only: the code stays readable and selectable. */
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-start gap-[var(--oa-space-1)] rounded-md bg-secondary">
      {children}
      <ShButton
        variant="ghost"
        size="sm"
        className="m-[var(--oa-space-1)] flex-none text-[length:var(--oa-text-sm)]"
        aria-label={label}
        disabled={disabled}
        onClick={() => copyText(copy, "Copied")}
      >
        Copy
      </ShButton>
    </div>
  );
}

/** Wrapped lines break at spaces first; a word breaks only when it outruns the
    box alone (the same rule as the admin card's snippets). */
const Words = ({ code }: { code: string }) => {
  // Keys are each word's offset in the code: unique and stable, where an array
  // index is neither.
  let at = 0;
  return code.split(/(\s+)/).map((part) => {
    const key = at;
    at += part.length;
    return /^\s*$/.test(part) ? (
      part
    ) : (
      <span
        key={key}
        className="inline-block max-w-full [overflow-wrap:anywhere]"
      >
        {part}
      </span>
    );
  });
};

/** `wrap` breaks long lines (at words, then anywhere) instead of scrolling. */
export function Code({
  code,
  label,
  wrap = false,
  disabled = false,
}: {
  code: string;
  label: string;
  wrap?: boolean;
  disabled?: boolean;
}) {
  return (
    <CodeBlock copy={code} label={label} disabled={disabled}>
      <pre
        // Focusable so keyboard users can scroll a long line (wrapped ones
        // don't scroll).
        tabIndex={wrap ? undefined : 0}
        className={`min-w-0 flex-1 p-[var(--oa-space-3)] font-mono text-[length:var(--oa-text-xs)] ${
          wrap
            ? "[overflow-wrap:anywhere] whitespace-pre-wrap"
            : "overflow-x-auto"
        }`}
      >
        <code>{wrap ? <Words code={code} /> : code}</code>
      </pre>
    </CodeBlock>
  );
}

/**
 * Write controls only. Under the plan cap the fieldset turns the controls
 * inside off (it adds no box); reads, lists, pagers and Retry stay outside.
 * Goes inside a card part, never around one: card parts stay direct children
 * of the card or its form.
 */
export function WriteLock({ children }: { children: ReactNode }) {
  return (
    <fieldset disabled={useFrozen()} className="contents">
      {children}
    </fieldset>
  );
}

/** The one muted line a locked page shows, for the disabled controls. */
export function ReadOnlyNote() {
  if (!useFrozen()) return null;
  return (
    <p role="status" className={`m-0 ${muted}`}>
      {READ_ONLY_NOTICE}
    </p>
  );
}

/**
 * #6175: Page heading (`<h1>` + subtitle) shown at the top of every settings
 * page when `settings.redesign` is ON (DoR v8 `.page-head`). Renders nothing
 * when `settings.redesign` is OFF so existing pages stay unchanged.
 */
export function SettingsPageHead({
  title,
  subtitle,
}: {
  title: string;
  subtitle: string;
}) {
  const redesign = useFlag(SETTINGS_REDESIGN_FLAG);
  if (!redesign) return null;
  return (
    <header className="oa-settings-page-head">
      <h1>{title}</h1>
      <p>{subtitle}</p>
    </header>
  );
}
