import {
  type AgentProfile,
  AgentProfileSchema,
  type AgentProfileSource,
  type AnimalId,
  type CommentAuthor,
  type PresenceEntry,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, CheckCheck, Clock } from "lucide-react";
import { api } from "../../api/client";
import { agoText } from "../../foryou/model";
import { AppLink } from "../../library/AppLink";
import { AgentTile, AuthorFace, initials } from "../comments/AuthorFace";
import type { PersonCardDelivery } from "../comments/PersonCard";
import { AnimalIcon } from "./animals";
import "./presence.css";

export type ProfileRef = {
  artifactId: string;
  source: AgentProfileSource;
  audience: string;
};

/** The response may contain private status. Never reuse it across accounts or
 * access tiers, or show a previous success after permission was withdrawn. */
export function useAgentProfile(
  ref?:
    | ProfileRef
    | {
        audience: string;
        source: { session: string } | { role: string };
        artifactId?: undefined;
      },
  detail = false,
) {
  const query = useQuery({
    queryKey: [
      "agent-profile",
      ref?.audience,
      ref?.artifactId,
      ref?.source,
      detail,
    ],
    queryFn: ({ signal }) => {
      if (!ref) throw new Error("Missing agent reference");
      const params = new URLSearchParams(ref.source);
      if (detail) params.set("detail", "1");
      return api.get(
        `${ref.artifactId ? R.agentProfile(ref.artifactId) : R.busAgentProfile}?${params}`,
        AgentProfileSchema,
        signal,
      );
    },
    enabled: !!ref,
    retry: false,
    gcTime: 0,
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.status === "error" ? false : 30_000),
  });
  return {
    profile: query.isSuccess ? query.data : undefined,
    pending: query.isLoading,
    error: query.error,
  };
}

export function ViewerFace({
  viewer,
  size = 28,
}: {
  viewer: PresenceEntry;
  size?: 24 | 28 | 48;
}) {
  if (viewer.kind === "agent")
    return (
      <AgentTile
        animal={viewer.agent?.linked ? (viewer.agent.animal ?? null) : null}
        size={size}
      />
    );
  return (
    <span
      aria-hidden="true"
      className="vp-face vp-round"
      style={{
        width: size,
        height: size,
        fontSize: Math.min(size * 0.42, 16),
        backgroundColor: `var(--oa-presence-${viewer.color})`,
      }}
    >
      {viewer.kind === "anon" && viewer.animal ? (
        <AnimalIcon id={viewer.animal as AnimalId} />
      ) : (
        initials(viewer.name)
      )}
    </span>
  );
}

export function Connection({ profile }: { profile: AgentProfile }) {
  if (profile.mine?.connection) return <>{profile.mine.connection}</>;
  if (!profile.state) return null;
  const away = profile.state === "away";
  return (
    <>
      <span
        className={away ? "vp-state vp-away" : "vp-state"}
        aria-hidden="true"
      />
      {away ? "Away" : "Live"}
      {away &&
        profile.mine?.lastActiveAt &&
        ` · last seen ${agoText(profile.mine.lastActiveAt)}`}
    </>
  );
}

export function Report({
  text,
  footer = false,
}: {
  text?: string;
  footer?: boolean;
}) {
  return text ? (
    <div
      className={footer ? "vp-foot vp-clip" : "vp-small vp-clip"}
      title={text}
    >
      {text}
    </div>
  ) : null;
}

/** Shared by the face hover, roster selection, comment byline and mentions. */
export function ProfileContent({
  person,
  reference,
  restricted = false,
  delivery,
}: {
  person: PresenceEntry | CommentAuthor;
  reference?: ProfileRef;
  restricted?: boolean;
  delivery?: PersonCardDelivery;
}) {
  const viewer = "key" in person;
  const agent = person.kind === "agent";
  const redacted = agent && (restricted || (viewer && !person.agent));
  const linked =
    agent && !redacted && (viewer ? person.agent?.linked : person.linked);
  const { profile, error } = useAgentProfile(linked ? reference : undefined);
  const mine = profile?.mine;
  const owner = profile?.owner ?? (viewer ? person.agent?.owner : person.for);
  const name = redacted ? "Agent" : (profile?.name ?? person.name);
  return (
    <div data-person-card="">
      <div className="vp-flex" style={{ gap: 12 }}>
        {!redacted &&
          (profile ? (
            <AgentTile animal={profile.animal} size={48} />
          ) : viewer ? (
            <ViewerFace viewer={person} size={48} />
          ) : (
            <AuthorFace a={person} large />
          ))}
        <div className="vp-grow">
          <div className="vp-flex vp-name-line">
            <strong className="vp-name">{name}</strong>
            {agent && <span className="vp-badge">agent</span>}
          </div>
          {!agent && !viewer && person.handle && (
            <div className="vp-small">@{person.handle}</div>
          )}
          {agent && !redacted && (
            <>
              <div className="vp-small">
                {!linked
                  ? "Not linked"
                  : profile && <Connection profile={profile} />}
                {mine?.app && `${profile?.state ? " · " : ""}${mine.app}`}
              </div>
              <div className="vp-small">
                {[mine?.machine, owner && `for ${owner}`]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </>
          )}
        </div>
      </div>
      <Report text={mine?.status} footer />
      {delivery && !redacted && (
        <div className="vp-small vp-foot vp-flex" data-delivery-line="">
          {delivery.state === "ok" ? (
            <CheckCheck size={15} color="var(--vp-ok)" />
          ) : (
            <Clock size={15} />
          )}{" "}
          {delivery.text}
        </div>
      )}
      {error && <div className="vp-foot vp-small">Profile unavailable.</div>}
      {profile && reference && (
        <AppLink
          href={`/agents/profile/${reference.artifactId}?${new URLSearchParams(reference.source)}`}
          className="vp-foot vp-link vp-open"
        >
          Open agent page <ArrowUpRight size={15} />
        </AppLink>
      )}
    </div>
  );
}
