import type { CommentAuthor } from "@oa/shared";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@oa/ui/shadcn";
import { BellOff, ChevronDown, Share2 } from "lucide-react";
import { AuthorFace, PartyFace, PresenceDot } from "./AuthorFace";

/** One person or agent the composer will notify, with what the menu shows. */
export type NotifyRecipient = {
  key: string;
  /** The item's name: "@pia" for a person, the agent's own name otherwise. */
  name: string;
  /** The muted reason beside the name. */
  sub: string;
  kind: "person" | "agent";
  /** The face, as a CommentAuthor (people) or the agent's party face. */
  a: CommentAuthor;
  /** The item can be unticked; a "can't see this page" person can't. */
  canTick: boolean;
  away?: boolean;
};

/** Up to three faces, then "+N", on the trigger button. */
const SHOWN = 3;

/**
 * The "who is notified" dropdown (#3939): one outline button in the composer
 * bar. Its menu lists every recipient as a tick item, then a share item for
 * anyone who can't see the page, then the hint. Unticking keeps the row, so
 * nothing is lost.
 */
export function WhoIsNotified({
  recipients,
  disabled,
  excluded,
  onToggle,
  onShare,
}: {
  recipients: readonly NotifyRecipient[];
  disabled?: boolean;
  excluded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  /** Only owners can share: without it the "Share this page with …" item is hidden. */
  onShare?: (r: NotifyRecipient) => void;
}) {
  // A "can't see this page" person is never ticked, so its face never appears
  // in the trigger's stack (#3942).
  const ticked = recipients.filter((r) => r.canTick && !excluded.has(r.key));
  const triggerFace = (r: NotifyRecipient) =>
    r.kind === "agent" ? (
      <PartyFace p={{ ...r.a, key: r.key }} robot />
    ) : (
      <AuthorFace a={r.a} small />
    );
  const menuFace = (r: NotifyRecipient) =>
    r.kind === "agent" ? (
      <span className="relative inline-flex shrink-0">
        <PartyFace p={{ ...r.a, key: r.key }} medium robot />
        {r.away !== undefined && <PresenceDot on={!r.away} />}
      </span>
    ) : (
      <AuthorFace a={r.a} medium />
    );
  const unreadable = recipients.filter((r) => !r.canTick);
  return (
    // modal={false}: unticking keeps the menu open (onSelect preventDefault),
    // and a modal DropdownMenu would aria-hide and pointer-block the rest of
    // the page, so the user (and Playwright) couldn't click straight into the
    // comment textbox. Non-modal still closes on outside click / Escape.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="xs"
          aria-label={
            ticked.length === 0 ? "No one is notified" : "Who is notified"
          }
          disabled={disabled}
          data-notify-trigger=""
          className="h-6 gap-1 rounded-md px-1.5 text-xs font-medium"
        >
          {ticked.length === 0 ? (
            <>
              <BellOff aria-hidden="true" className="size-3.5" />
              <span>No one</span>
            </>
          ) : (
            <span className="flex items-center gap-0.5">
              {ticked.slice(0, SHOWN).map((r) => (
                <span key={r.key} data-notify-face="">
                  {triggerFace(r)}
                </span>
              ))}
              {ticked.length > SHOWN && (
                <span
                  data-notify-more=""
                  className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border bg-muted px-0.5 text-[10.5px] font-semibold text-foreground"
                >
                  +{ticked.length - SHOWN}
                </span>
              )}
            </span>
          )}
          <ChevronDown aria-hidden="true" className="size-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={4}
        className="w-[300px] p-1"
        data-notify-menu=""
      >
        <DropdownMenuLabel className="px-2 py-1.5 text-xs font-semibold text-muted-foreground">
          Notify when you post
        </DropdownMenuLabel>
        {recipients.map((r) => {
          const on = !excluded.has(r.key);
          return (
            <DropdownMenuCheckboxItem
              key={r.key}
              data-notify-item=""
              checked={on && r.canTick}
              disabled={!r.canTick}
              onSelect={(e) => e.preventDefault()}
              onCheckedChange={() => onToggle(r.key)}
              className="min-h-8 rounded px-2 py-1 pl-8 text-[13.5px]"
            >
              {menuFace(r)}
              <span className="min-w-0 font-semibold whitespace-normal [overflow-wrap:anywhere]">
                {r.name}
              </span>
              <span className="min-w-16 flex-1 truncate text-xs text-muted-foreground">
                {r.sub}
              </span>
            </DropdownMenuCheckboxItem>
          );
        })}
        {onShare &&
          unreadable.length > 0 &&
          unreadable.map((r) => (
            <DropdownMenuItem
              key={`share-${r.key}`}
              data-notify-share=""
              onSelect={() => onShare(r)}
              className="gap-2 rounded px-2 py-1.5 text-[13.5px]"
            >
              <Share2
                aria-hidden="true"
                className="size-4 text-muted-foreground"
              />
              <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
                Share this page with {r.name}…
              </span>
            </DropdownMenuItem>
          ))}
        <DropdownMenuSeparator />
        <div className="px-2 py-1 text-xs text-muted-foreground">
          Type @ in your comment to add someone.
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
