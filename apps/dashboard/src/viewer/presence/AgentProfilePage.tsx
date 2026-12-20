import {
  type AgentProfile,
  AgentProfileSourceSchema,
  commentHref,
  isId,
  VIEWER_PRESENCE_FLAG,
  viewerPath,
} from "@oa/shared";
import { useLocation, useParams, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ChevronRight, ClipboardList, FileText } from "lucide-react";
import { useEffect } from "react";
import { useFlag } from "../../api/useFlag";
import { useMe } from "../../auth/useMe";
import { canUseBus } from "../../bus/access";
import { shortName } from "../../bus/namespaces";
import { agoText } from "../../foryou/model";
import { useDocumentTitle } from "../../layout/useDocumentTitle";
import { AppLink } from "../../library/AppLink";
import { AgentTile } from "../comments/AuthorFace";
import { Connection, useAgentProfile } from "./Profile";
import "./agentProfilePage.css";

// Keep the ref stable so polling the profile never steals focus.
function focusBack(link: HTMLAnchorElement | null) {
  link?.focus({ preventScroll: true });
}

export function AgentProfilePage() {
  const {
    artifactId = "",
    sessionId,
    roleId,
  } = useParams({ strict: false }) as {
    artifactId?: string;
    sessionId?: string;
    roleId?: string;
  };
  const {
    searchStr: query,
    state: { fromAgentList },
  } = useLocation();
  const router = useRouter();
  const source = AgentProfileSourceSchema.safeParse(
    Object.fromEntries(new URLSearchParams(query)),
  );
  const viewer = useFlag(VIEWER_PRESENCE_FLAG);
  const consolidated = useFlag("agents.consolidated_view");
  const standalone = !!(sessionId || roleId);
  const enabled = standalone ? consolidated : viewer;
  const state = useMe();
  const me = state.status === "authed" ? state.me : undefined;
  const allowed =
    enabled &&
    me &&
    me.user.role !== "guest" &&
    me.auth?.cap !== "guest" &&
    me.auth?.cap !== "restricted";
  const ref =
    allowed && standalone && canUseBus(me)
      ? {
          audience: me.user.id,
          source: roleId ? { role: roleId } : { session: sessionId ?? "" },
        }
      : allowed && source.success && isId(artifactId)
        ? { artifactId, source: source.data, audience: me.user.id }
        : undefined;
  const { profile, pending } = useAgentProfile(ref, true);
  useDocumentTitle(profile?.name ?? null);
  const params = new URLSearchParams(query);
  const tab =
    ["roles", "projects"].find((t) => t === params.get("from")) ?? "sessions";
  params.delete("from");
  const listHref = `/agents/${tab}?${params}`;
  const canLeave = standalone && !!ref;
  useEffect(() => {
    if (!canLeave) return;
    function leaveProfile(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing)
        return;
      event.preventDefault();
      if (fromAgentList) router.history.back();
      else void router.navigate({ href: listHref });
    }
    document.addEventListener("keydown", leaveProfile);
    return () => document.removeEventListener("keydown", leaveProfile);
  }, [canLeave, fromAgentList, router, listHref]);
  if (pending || state.status === "loading") return null;
  if (!ref || !profile)
    return (
      <div className="oa-presence vp-page">
        <div className="vp-detail">
          <AppLink href="/" className="vp-link">
            <ArrowLeft size={15} /> Back
          </AppLink>
          <h1 className="mt-8">Page not found</h1>
        </div>
      </div>
    );
  const target = ref.source;
  const back =
    "role" in target || "session" in target
      ? listHref
      : "viewer" in target
        ? viewerPath(artifactId)
        : commentHref(viewerPath(artifactId), target.thread, target.comment);
  const bus = canUseBus(me);
  const mine = profile.mine;
  return (
    <div
      className="oa-presence vp-page"
      data-agent-profile={standalone || undefined}
    >
      <nav className="vp-nav" aria-label="Agent profile">
        <AppLink
          ref={standalone ? focusBack : undefined}
          href={back}
          onClick={(event) => {
            if (
              !standalone ||
              !fromAgentList ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            router.history.back();
          }}
        >
          <ArrowLeft size={15} /> Back to {standalone ? tab : "artifact"}
        </AppLink>
        <span className="vp-grow" />
        {bus && (
          <>
            <AppLink href="/agents">Agents</AppLink>
            <ChevronRight size={15} />
            <AppLink href="/agents/sessions">Sessions</AppLink>
          </>
        )}
      </nav>
      <div className="vp-detail">
        <div className={standalone ? "vp-flex vp-card" : "vp-flex"}>
          <AgentTile animal={profile.animal} size={standalone ? 36 : 48} />
          <div className="vp-grow">
            <h1>
              {profile.name}{" "}
              {!standalone && <span className="vp-badge">agent</span>}
            </h1>
            {standalone ? (
              <small>{["Agent", mine?.app].filter(Boolean).join(" · ")}</small>
            ) : (
              <p className="vp-small">for {profile.owner}</p>
            )}
          </div>
          <strong className="vp-connection">
            <Connection profile={profile} />
          </strong>
        </div>
        {mine && (
          <section className={standalone ? undefined : "vp-card"}>
            <div className={standalone ? "vp-card" : undefined}>
              <h2>
                {standalone && profile.state === "away" ? "Last report" : "Now"}
              </h2>
              {mine.status && <p className="vp-report">{mine.status}</p>}
              <small>
                {[
                  mine.status && `Reported by ${profile.name}`,
                  mine.lastActiveAt &&
                    `Last active ${agoText(mine.lastActiveAt)}`,
                ]
                  .filter(Boolean)
                  .join(" · ") || "No status reported."}
              </small>
            </div>
            {(mine.machine || mine.app || mine.namespace) && (
              <div className={standalone ? "vp-card" : "vp-foot"}>
                <h2>Where it runs</h2>
                <dl>
                  {mine.machine && (
                    <>
                      <dt>Machine</dt>
                      <dd>{mine.machine}</dd>
                    </>
                  )}
                  {mine.app && (
                    <>
                      <dt>App</dt>
                      <dd>
                        {[mine.app, mine.version].filter(Boolean).join(" · ")}
                      </dd>
                    </>
                  )}
                  {mine.namespace && (
                    <>
                      {standalone && (
                        <>
                          <dt>Project</dt>
                          <dd>{shortName(mine.namespace, [mine.namespace])}</dd>
                        </>
                      )}
                      <dt>Namespace</dt>
                      <dd>{mine.namespace}</dd>
                    </>
                  )}
                  {mine.startedAt && (
                    <>
                      <dt>Started</dt>
                      <dd>{new Date(mine.startedAt).toLocaleString()}</dd>
                    </>
                  )}
                  {standalone && (
                    <>
                      <dt>Role</dt>
                      <dd>{mine.role ?? "None"}</dd>
                    </>
                  )}
                </dl>
                {standalone && (
                  <AppLink className="vp-row" href="/settings/connections">
                    See the app <ChevronRight size={15} />
                  </AppLink>
                )}
              </div>
            )}
          </section>
        )}
        <Work profile={profile} />
        {mine && bus && (
          <section className="vp-card">
            <h2>Your controls</h2>
            <AppLink
              className="vp-row"
              href={
                standalone
                  ? `/agents/roles?edit=${encodeURIComponent(roleId ?? sessionId ?? "")}`
                  : "/agents/roles" +
                    (mine.namespace
                      ? `?${new URLSearchParams({ ns: mine.namespace })}`
                      : "")
              }
            >
              <span className="vp-grow">
                {standalone && !mine.role ? "Give a role" : "Edit role"}
              </span>
              <ChevronRight size={15} />
            </AppLink>
            <AppLink className="vp-row" href="/settings/connections#oa-ask-h">
              <span className="vp-grow">Who can ask my agents</span>
              <ChevronRight size={15} />
            </AppLink>
            {/* Revocation is machine-wide. Keep that scope and the existing confirmation explicit. */}
            {mine.machine && (
              <AppLink className="vp-row" href="/settings/machines">
                <span className="vp-grow">Manage connected machines</span>
                <ChevronRight size={15} />
              </AppLink>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

function Work({ profile: { asks, work } }: { profile: AgentProfile }) {
  return (
    <section className="vp-card">
      <h2>Waiting on you</h2>
      {asks?.length ? (
        asks.map((a) => (
          <AppLink
            key={a.artifactId + a.comment}
            className="vp-row vp-link"
            href={commentHref(viewerPath(a.artifactId), a.thread, a.comment)}
          >
            <ClipboardList size={15} /> {a.question} <ChevronRight size={15} />
          </AppLink>
        ))
      ) : (
        <p className="vp-small">No open asks.</p>
      )}
      <h2 className="vp-foot">Recent work</h2>
      {work?.length ? (
        work.map((w) => (
          <AppLink
            key={w.artifactId + (w.comment ?? w.version)}
            className="vp-row"
            href={commentHref(
              viewerPath(w.artifactId, w.version),
              w.thread ?? null,
              w.comment,
            )}
          >
            <FileText size={15} />
            <div className="vp-grow">
              <strong className="vp-link">{w.title}</strong>
              <div className="vp-small">
                {w.version ? `Published v${w.version}` : "Commented"} ·{" "}
                {agoText(w.at)}
              </div>
            </div>
            <ChevronRight size={15} />
          </AppLink>
        ))
      ) : (
        <p className="vp-small">No recent work to show.</p>
      )}
    </section>
  );
}
