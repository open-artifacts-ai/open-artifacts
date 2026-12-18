import type { CommentAuthor } from "@oa/shared";
import { CheckCheck, Clock } from "lucide-react";
import { createContext, useContext } from "react";
import { AppMark, tidyToken } from "../../bus/AgentApp";
import { ProfileContent, type ProfileRef } from "../presence/Profile";
import { useProfilePopover } from "../presence/useProfilePopover";
import { TXT } from "../ui";
import { AuthorFace } from "./AuthorFace";
import { useDetail } from "./detail";

/** The card's own surface: 276 px, matching the v10 design of record (#3939). */
const CARD =
  "absolute left-0 z-20 w-[276px] max-w-[calc(100vw-24px)] rounded-[10px] border border-border bg-popover text-popover-foreground shadow-md";

const MUTED = "text-muted-foreground";
const PL = `text-[12.5px] leading-[1.45] ${MUTED}`;

/** What the delivery line of a mention card says and shows. */
export type PersonCardDelivery = {
  text: string;
  /** A delivered/seen notice (green ticks); anything else gets a clock. */
  state: "ok" | "wait";
};

/** The handlers and open state handed to the trigger. */
export type PersonCardTriggerProps = React.HTMLAttributes<HTMLElement>;

export const CommentProfile = createContext<{
  artifactId: string;
  thread: string;
  comment: string;
  audience: string;
  restricted: boolean;
} | null>(null);

type Props = {
  mention?: string;
  /** The element that opens the card; it gets the open state and the handlers. */
  trigger: (open: boolean, props: PersonCardTriggerProps) => React.ReactNode;
  a: CommentAuthor & { machine?: string };
  /** A person's role on this page ("Owner of this page"), when the caller knows it. */
  role?: string;
  /** An agent's machine, when known (the viewer's own, or a held role). */
  machine?: string;
  /** An agent's live state; a green dot and "Live" prefix the app line. */
  live?: boolean;
  delivery?: PersonCardDelivery;
};

/** One card for a person or agent, opened from a name, face or mention. */
export function PersonCard(props: Props) {
  const context = useContext(CommentProfile);
  if (!context) return <LegacyPersonCard {...props} />;
  const { thread, comment, restricted, ...scope } = context;
  return (
    <ProfileCard
      {...props}
      restricted={restricted}
      reference={{
        ...scope,
        source: {
          thread,
          comment,
          ...(props.mention && { mention: props.mention }),
        },
      }}
    />
  );
}

function ProfileCard({
  a,
  trigger,
  reference,
  restricted,
  delivery,
}: Props & { reference: ProfileRef; restricted: boolean }) {
  const popup = useProfilePopover<boolean>();
  return (
    <>
      {trigger(!!popup.open, popup.trigger(true, true))}
      {popup.render(
        restricted && a.kind === "agent" ? "Agent" : a.name,
        <ProfileContent
          person={a}
          reference={reference}
          restricted={restricted}
          delivery={delivery}
        />,
      )}
    </>
  );
}

function LegacyPersonCard({
  trigger,
  a,
  role,
  machine,
  live,
  delivery,
}: Props) {
  // Keep the card open across the 6px gap and while the pointer is over it.
  const {
    open,
    above,
    maxHeight,
    props: { onMouseLeave, onBlur, ...props },
    float,
  } = useDetail();
  const isAgent = a.kind === "agent";
  const app = isAgent
    ? a.product || (a.appKind ? tidyToken(a.appKind) : "")
    : "";
  const machineName = machine ?? (isAgent ? a.role?.machine : undefined);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the wrapper tracks pointer exit, the trigger handles focus and Escape
    <span
      className={`relative inline-block max-w-full align-middle ${open ? "after:absolute after:inset-x-0 after:h-[6px]" : ""} ${above ? "after:bottom-full" : "after:top-full"}`}
      onMouseLeave={onMouseLeave}
      onBlur={(e) => {
        if (
          !(
            e.relatedTarget instanceof Node &&
            e.currentTarget.contains(e.relatedTarget)
          )
        )
          onBlur();
      }}
    >
      {trigger(open, props)}
      {open && (
        <span
          role="dialog"
          data-person-card=""
          aria-label={a.name}
          className={`${CARD} ${above ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]"} ${maxHeight === undefined ? "" : "overflow-y-auto overscroll-contain"}`}
          ref={float.ref}
          style={{ ...float.style, maxHeight }}
          tabIndex={maxHeight === undefined ? undefined : 0}
        >
          <span className="block p-3">
            <span className="flex items-center gap-3">
              <AuthorFace a={a} large />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <b
                    data-person-card-name=""
                    className="min-w-0 truncate text-[15px] font-bold text-foreground"
                  >
                    {a.name}
                  </b>
                  {isAgent && (
                    <span
                      data-agent-tag=""
                      className="shrink-0 rounded-full border border-primary/30 bg-primary/10 px-1.5 text-[length:var(--oa-text-xs)] text-foreground"
                    >
                      agent
                    </span>
                  )}
                </span>
                {!isAgent && a.handle && (
                  <span
                    className={`block [overflow-wrap:anywhere] ${PL}`}
                    data-person-card-handle=""
                  >
                    @{a.handle}
                  </span>
                )}
                {!isAgent && role && (
                  <span className={`block ${PL}`}>{role}</span>
                )}
                {isAgent && (
                  <>
                    <span className={`flex items-center gap-1 ${PL}`}>
                      {live && (
                        <span className="inline-flex items-center gap-1">
                          <span
                            aria-hidden="true"
                            className="inline-block size-[7px] rounded-full bg-[var(--oa-success)]"
                          />
                          <span>Live</span>
                          <span aria-hidden="true">{"\u00b7"}</span>
                        </span>
                      )}
                      {app ? (
                        <span className="inline-flex min-w-0 items-center gap-1">
                          <AppMark
                            product={a.product}
                            kind={a.appKind}
                            name={app}
                            className="size-[12px] shrink-0 align-[-2px]"
                          />
                          <span className="truncate">{app}</span>
                        </span>
                      ) : (
                        <span>not linked</span>
                      )}
                    </span>
                    {(machineName || a.for) && (
                      <span className={`block ${PL}`}>
                        {[machineName, a.for ? `for ${a.for}` : ""]
                          .filter(Boolean)
                          .join(" \u00b7 ")}
                      </span>
                    )}
                  </>
                )}
              </span>
            </span>
            {delivery && (
              <span
                data-person-card-delivery=""
                className={`mt-2.5 flex items-center gap-1.5 border-t border-border pt-2 text-[12.5px] ${MUTED}`}
              >
                {delivery.state === "ok" ? (
                  <CheckCheck
                    aria-hidden="true"
                    className="size-[15px] shrink-0 text-[var(--oa-success)]"
                  />
                ) : (
                  <Clock
                    aria-hidden="true"
                    className="size-[15px] shrink-0 text-[var(--oa-warning)]"
                  />
                )}
                <span className={TXT}>{delivery.text}</span>
              </span>
            )}
          </span>
        </span>
      )}
    </span>
  );
}
