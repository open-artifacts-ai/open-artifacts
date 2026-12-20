import { PRESENCE_LIST_MAX, type PresenceEntry } from "@oa/shared";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ProfileContent,
  type ProfileRef,
  Report,
  useAgentProfile,
  ViewerFace,
} from "./Profile";
import type { ViewerPresenceStore, ViewerRoster } from "./roster";
import { useProfilePopover } from "./useProfilePopover";

type Scope = Pick<ProfileRef, "artifactId" | "audience">;
type Props = Scope & { store: ViewerPresenceStore };

export function ViewerPresence({ store, ...scope }: Props) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return snapshot ? <FaceGroup {...snapshot} {...scope} /> : null;
}

// The count occupies the final slot. Preserve the title and essential actions
// if a constrained header (e.g. split view) can't fit all of the usual slots.
function useSlots(total: number) {
  const ref = useRef<HTMLFieldSetElement>(null);
  const [cap, setCap] = useState(2);
  useLayoutEffect(() => {
    const group = ref.current;
    if (!group) return;
    const bar = group.closest<HTMLElement>(
      "[data-topnav-bar1],.mob-row,.oa-vt",
    );
    const title = bar?.querySelector<HTMLElement>(
      "nav,.mob-title-wrap,.oa-vt > div:first-child",
    );
    const actions = bar?.matches(".oa-vt") ? group.parentElement : null;
    const media = window.matchMedia("(min-width: 768px)");
    const touchMedia = window.matchMedia(
      "(max-width: 600px), (pointer: coarse)",
    );
    const measure = () => {
      const slots = media.matches ? 4 : 2;
      const slotWidth = touchMedia.matches ? 48 : 32;
      const desired =
        Math.min(total, slots) * slotWidth - 4 + (total > slots ? 7 : 0);
      // Classic puts its right-aligned actions on a second row on phones.
      // Its contents can overflow on the left without increasing scrollWidth.
      const phoneRow = actions && window.innerWidth <= 600;
      const first = actions?.firstElementChild;
      const room =
        phoneRow && first
          ? first.getBoundingClientRect().left -
            actions.getBoundingClientRect().left
          : (title?.offsetWidth ?? 0) - 64;
      const tight =
        bar &&
        bar.clientWidth > 0 &&
        (phoneRow || title) &&
        room + group.offsetWidth - (bar.scrollWidth - bar.clientWidth) <
          desired;
      setCap(tight ? 1 : slots);
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    if (bar) observer?.observe(bar);
    if (title) observer?.observe(title);
    if (actions)
      for (const element of actions.children) observer?.observe(element);
    media.addEventListener("change", measure);
    touchMedia.addEventListener("change", measure);
    return () => {
      observer?.disconnect();
      media.removeEventListener("change", measure);
      touchMedia.removeEventListener("change", measure);
    };
  }, [total]);
  return { ref, cap };
}

type View = { kind: "roster" } | { kind: "card"; key: string; back?: boolean };
const roster = { kind: "roster" } as const;

function FaceGroup({ viewers, total, ...scope }: ViewerRoster & Scope) {
  const { ref, cap } = useSlots(total);
  const shown = viewers.slice(0, total > cap ? cap - 1 : cap);
  const extra = total - shown.length;
  const popup = useProfilePopover<View>();
  const view = popup.open?.value;
  const selected =
    view?.kind === "card" ? viewers.find((v) => v.key === view.key) : undefined;
  const { open, close } = popup;
  useLayoutEffect(() => {
    // Close rather than silently switching identities when an anchor leaves.
    if (
      open &&
      (!open.anchor.isConnected || (view?.kind === "card" && !selected))
    )
      close();
  });

  const allViewers = (
    <button
      type="button"
      className="vp-link vp-back"
      onClick={(event) => popup.select(roster, event)}
    >
      <ArrowLeft size={15} /> All viewers
    </button>
  );
  const expanded = (key: string) => open?.anchor.dataset.viewer === key;
  return (
    <fieldset
      ref={ref}
      className="oa-presence vp-group"
      aria-label={`${total} ${total === 1 ? "other" : "others"} viewing this artifact`}
    >
      {shown.map((v) => {
        const edit = v.agent?.state === "editing";
        return (
          <button
            key={v.key}
            type="button"
            data-viewer={v.key}
            data-editing={edit || undefined}
            aria-label={`${v.name}${edit ? ", editing" : ""}, show viewers`}
            aria-expanded={expanded(v.key)}
            {...popup.trigger(roster, { kind: "card", key: v.key })}
          >
            <ViewerFace viewer={v} />
          </button>
        );
      })}
      {extra > 0 && (
        <button
          type="button"
          data-viewer="more"
          className="vp-plus"
          aria-label={`${extra} more here`}
          aria-expanded={expanded("more")}
          {...popup.trigger(roster)}
        >
          +{extra}
        </button>
      )}
      {popup.render(
        selected?.name ?? "Others here",
        selected ? (
          <>
            {view?.kind === "card" && view.back && allViewers}
            <ProfileContent
              person={selected}
              reference={{ ...scope, source: { viewer: selected.key } }}
            />
          </>
        ) : (
          <>
            <div className="vp-heading">
              <strong>
                {total} {total === 1 ? "other" : "others"} here
              </strong>
            </div>
            {viewers.map((viewer) => (
              <ViewerRow
                key={viewer.key}
                {...scope}
                viewer={viewer}
                onSelect={(event) =>
                  popup.select(
                    { kind: "card", key: viewer.key, back: true },
                    event,
                  )
                }
              />
            ))}
            {total > viewers.length && (
              <div className="vp-foot vp-small">
                Showing the first {Math.min(viewers.length, PRESENCE_LIST_MAX)}
              </div>
            )}
          </>
        ),
      )}
    </fieldset>
  );
}

function ViewerRow({
  viewer,
  onSelect,
  ...scope
}: Scope & {
  viewer: PresenceEntry;
  onSelect: React.MouseEventHandler<HTMLButtonElement>;
}) {
  const agent = viewer.agent;
  // Only an owner's own rows need a status lookup (bounded by the server's
  // per-owner cap). Selecting another face loads its public card on demand.
  const action = agent?.state === "editing" ? "Editing" : "Viewing";
  return (
    <button type="button" className="vp-row" onClick={onSelect}>
      <ViewerFace viewer={viewer} />
      <div className="vp-grow">
        <strong>{viewer.name}</strong>
        {agent?.mine && agent.linked ? (
          <OwnStatus
            reference={{ ...scope, source: { viewer: viewer.key } }}
            action={action}
            owner={agent.owner}
          />
        ) : (
          agent && (
            <div className="vp-small">
              {agent.linked ? action : "Not linked"} · for {agent.owner}
            </div>
          )
        )}
      </div>
      <ChevronRight size={15} />
    </button>
  );
}

function OwnStatus({
  reference,
  action,
  owner,
}: {
  reference: ProfileRef;
  action: string;
  owner: string;
}) {
  const { profile } = useAgentProfile(reference);
  return (
    <>
      <div className="vp-small">
        {[action, profile?.mine?.app, `for ${owner}`]
          .filter(Boolean)
          .join(" · ")}
      </div>
      <Report text={profile?.mine?.status} />
    </>
  );
}
