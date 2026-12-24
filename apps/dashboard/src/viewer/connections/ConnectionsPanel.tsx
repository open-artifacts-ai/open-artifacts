import {
  type ArtifactEntityItem,
  type ArtifactSummary,
  type BacklinkItem,
  type EntityKind,
  type EntityTimelineItem,
  type EntityTimelineKind,
  type KgAutoExtractScopeKind,
  type LineageLinkItem,
  viewerPath,
} from "@oa/shared";
import {
  ArrowLeft,
  Calendar,
  ChevronLeft,
  ChevronRight,
  FileText,
  MessageSquareCheck,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import { ApiClientError } from "../../api/client";
import {
  useArtifactEntities,
  useBacklinks,
  useCreateSupersedesLink,
  useEntityTimeline,
  useGraphRule,
  useRemoveSupersedesLink,
  useReviewEntity,
  useTagEntity,
  useUntagEntity,
  useUpdateGraphRule,
} from "../../api/knowledgeGraph";
import { useSearch } from "../../api/queries";
import { useMePassiveQuery } from "../../api/useFlag";
import { useCan, useHosted } from "../../auth/permissions";
import { AppLink } from "../../library/AppLink";
import "./connections.css";

type PanelView =
  | { kind: "main" }
  | { kind: "timeline"; entityId: string; fallbackName: string }
  | {
      kind: "rule";
      scopeKind: KgAutoExtractScopeKind;
      scopeId: string;
      name: string;
    };

type CollisionChoice = "existing" | "new";

const ENTITY_KIND_LABELS: Record<EntityKind, string> = {
  company: "Company",
  person: "Person",
  project: "Project",
};

function shortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function canonicalDetail(canonicalKey: string): string | null {
  for (const prefix of ["domain:", "email:", "folder:", "project:"]) {
    if (canonicalKey.startsWith(prefix)) {
      const v = canonicalKey.slice(prefix.length).trim();
      return v || null;
    }
  }
  return null;
}

function entitySubLabel(kind: EntityKind, canonicalKey: string): string {
  const label = ENTITY_KIND_LABELS[kind];
  const detail = canonicalDetail(canonicalKey);
  if (
    detail &&
    (canonicalKey.startsWith("domain:") || canonicalKey.startsWith("email:"))
  ) {
    return `${label} · ${detail}`;
  }
  return label;
}

function entityIdentityHint(entity: ArtifactEntityItem): string {
  const label = ENTITY_KIND_LABELS[entity.kind];
  const detail = canonicalDetail(entity.canonicalKey);
  return detail ? `${label} · ${detail}` : label;
}

function normName(name: string): string {
  return name.trim().toLowerCase();
}

function isTempEntity(entityId: string): boolean {
  return entityId.startsWith("temp-");
}

function isTempLink(linkId: string): boolean {
  return linkId.startsWith("temp-link-");
}

function itemHref(artifactId: string, threadId?: string | null): string {
  const base = viewerPath(artifactId);
  return threadId ? `${base}?thread=${encodeURIComponent(threadId)}` : base;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    if (err.status === 403)
      return "You do not have permission for this action.";
    if (err.status === 404) return "Item unavailable. Check your access.";
    return err.message;
  }
  return fallback;
}

function payerCopy(hosted: boolean): string {
  return hosted
    ? "Uses workspace AI credits."
    : "Uses your configured AI connection. Provider limits apply.";
}

function isMeetingItem(item: EntityTimelineItem): boolean {
  return (
    item.kind === "artifact" &&
    /\bmeeting\b|\bcall\b|\breview\b/i.test(item.title)
  );
}

function BacklinkRow({ item }: { item: BacklinkItem }) {
  const sub =
    item.linkKind === "comment_ref"
      ? `Mentioned in comment · ${shortDate(item.updatedAt)}`
      : `Updated ${shortDate(item.updatedAt)}`;
  return (
    <AppLink
      href={itemHref(item.sourceArtifactId, item.sourceThreadId)}
      className="oa-conn-item"
      data-backlink-row=""
    >
      <span className="oa-conn-glyph" aria-hidden="true">
        <FileText size={16} />
      </span>
      <span className="oa-conn-item-text">
        <span className="oa-conn-item-title">{item.sourceTitle}</span>
        <span className="oa-conn-item-sub">{sub}</span>
      </span>
      <ChevronRight
        size={15}
        className="oa-conn-item-chevron"
        aria-hidden="true"
      />
    </AppLink>
  );
}

function LineageRow({
  item,
  canUnlink,
  onUnlink,
}: {
  item: LineageLinkItem;
  canUnlink: boolean;
  onUnlink?: () => void;
}) {
  const pending = isTempLink(item.id);
  const thread =
    item.direction === "supersedes" ? item.targetThreadId : item.sourceThreadId;
  return (
    <div className="oa-conn-item-wrap" data-lineage-row="">
      <AppLink
        href={itemHref(item.artifactId, thread)}
        className="oa-conn-item"
      >
        <span className="oa-conn-glyph" aria-hidden="true">
          <MessageSquareCheck size={16} />
        </span>
        <span className="oa-conn-item-text">
          <span className="oa-conn-item-title">{item.title}</span>
          <span className="oa-conn-item-sub">{shortDate(item.createdAt)}</span>
        </span>
        {!canUnlink && (
          <ChevronRight
            size={15}
            className="oa-conn-item-chevron"
            aria-hidden="true"
          />
        )}
      </AppLink>
      {canUnlink && onUnlink && (
        <button
          type="button"
          className="oa-conn-btn oa-conn-btn-bare oa-conn-btn-icon oa-conn-unlink"
          aria-label={`Remove link to ${item.title}`}
          title="Remove link"
          data-unlink-decision=""
          disabled={pending}
          onClick={onUnlink}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
      {canUnlink && (
        <ChevronRight
          size={15}
          className="oa-conn-item-chevron mr-1"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

function LinkDecisionPicker({
  artifactId,
  existingIds,
  onPick,
  onClose,
}: {
  artifactId: string;
  existingIds: Set<string>;
  onPick: (target: {
    id: string;
    title: string;
    format: LineageLinkItem["format"];
  }) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const trimmed = query.trim();
  const search = useSearch({ q: trimmed, limit: 8 });
  const results = (search.data?.items ?? []).filter(
    (a) => a.id !== artifactId && !existingIds.has(a.id),
  );
  return (
    <div className="oa-conn-form" data-link-decision-picker="">
      <div className="oa-conn-row-head">
        <h3>Link superseded decision</h3>
        <button
          type="button"
          className="oa-conn-btn oa-conn-btn-bare oa-conn-btn-icon"
          aria-label="Cancel link picker"
          onClick={onClose}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
      <input
        type="search"
        className="oa-conn-input"
        placeholder="Search pages..."
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        aria-label="Search pages to link"
        data-link-decision-search=""
      />
      {trimmed.length > 0 && (
        <div className="flex flex-col gap-1">
          {search.isLoading && (
            <span className="oa-conn-small">Searching...</span>
          )}
          {!search.isLoading && results.length === 0 && (
            <span className="oa-conn-small">No matching pages.</span>
          )}
          {results.map((a) => (
            <button
              key={a.id}
              type="button"
              className="oa-conn-item"
              data-link-decision-option=""
              onClick={() => {
                onPick({ id: a.id, title: a.title, format: a.format });
                onClose();
              }}
            >
              <span className="oa-conn-glyph" aria-hidden="true">
                <FileText size={15} />
              </span>
              <span className="oa-conn-item-text">
                <span className="oa-conn-item-title">{a.title}</span>
              </span>
              <Plus
                size={14}
                className="oa-conn-item-chevron"
                aria-hidden="true"
              />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function EntityTimelineView({
  entityRef,
  fallbackName,
  onNavigate,
}: {
  entityRef: string;
  fallbackName?: string;
  onNavigate?: () => void;
}) {
  const [filter, setFilter] = useState<"all" | EntityTimelineKind>("all");
  const kinds = filter === "all" ? undefined : [filter];
  const timeline = useEntityTimeline(entityRef, {
    enabled: true,
    kinds,
  });
  const firstPage = timeline.data?.pages[0];
  const entity = firstPage?.entity;
  const items = timeline.data?.pages.flatMap((p) => p.items) ?? [];

  if (timeline.isLoading) {
    return (
      <section className="oa-conn-section" aria-busy="true">
        <div className="oa-conn-busy" />
        <p>Loading timeline...</p>
      </section>
    );
  }

  if (timeline.isError) {
    const isGone =
      timeline.error instanceof ApiClientError &&
      (timeline.error.status === 404 || timeline.error.status === 403);
    return (
      <section className="oa-conn-section" role="alert">
        <h3>{isGone ? "Entity unavailable" : "Couldn't load timeline"}</h3>
        <p>
          {isGone
            ? "Check your access and reopen the page."
            : errorMessage(timeline.error, "Something went wrong. Try again.")}
        </p>
        {!isGone && (
          <button
            type="button"
            className="oa-conn-btn"
            onClick={() => void timeline.refetch()}
          >
            Retry
          </button>
        )}
      </section>
    );
  }

  return (
    <>
      <section className="oa-conn-section">
        <span className="oa-conn-small">
          {entity ? entitySubLabel(entity.kind, entity.canonicalKey) : "Entity"}
        </span>
        <h2>{entity?.displayName ?? fallbackName ?? entityRef}</h2>
      </section>
      <section className="oa-conn-section" data-entity-timeline-list="">
        <div className="oa-conn-row-head">
          <h3>Newest first</h3>
        </div>
        <fieldset
          className="oa-conn-filters"
          aria-label="Filter timeline items"
        >
          {(
            [
              ["all", "All"],
              ["artifacts", "Pages"],
              ["decisions", "Decisions"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={`oa-conn-btn ${filter === val ? "oa-conn-btn-on" : "oa-conn-btn-bare"}`}
              aria-pressed={filter === val}
              data-timeline-filter={val}
              onClick={() => setFilter(val)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        {items.length === 0 ? (
          <p>No accessible items yet.</p>
        ) : (
          <div>
            {items.map((item) => {
              const meeting = isMeetingItem(item);
              const kindLabel =
                item.kind === "decision"
                  ? "Ask decision"
                  : meeting
                    ? "Meeting"
                    : "Page";
              const title =
                item.kind === "decision" && item.question
                  ? item.question
                  : item.title;
              return (
                <AppLink
                  key={`${item.kind}-${item.artifactId}-${item.commentId ?? ""}-${item.at}`}
                  href={itemHref(item.artifactId, item.threadId)}
                  className="oa-conn-item"
                  data-timeline-item=""
                  onClick={onNavigate}
                >
                  <span className="oa-conn-glyph" aria-hidden="true">
                    {item.kind === "decision" ? (
                      <MessageSquareCheck size={16} />
                    ) : meeting ? (
                      <Calendar size={16} />
                    ) : (
                      <FileText size={16} />
                    )}
                  </span>
                  <span className="oa-conn-item-text">
                    <span className="oa-conn-item-title">{title}</span>
                    <span className="oa-conn-item-sub">
                      {shortDate(item.at)} · {kindLabel}
                    </span>
                  </span>
                  <ChevronRight
                    size={15}
                    className="oa-conn-item-chevron"
                    aria-hidden="true"
                  />
                </AppLink>
              );
            })}
          </div>
        )}
        {timeline.hasNextPage && (
          <div className="mt-2">
            <button
              type="button"
              className="oa-conn-btn"
              disabled={timeline.isFetchingNextPage}
              data-timeline-load-more=""
              onClick={() => void timeline.fetchNextPage()}
            >
              {timeline.isFetchingNextPage ? "Loading..." : "Load more"}
            </button>
          </div>
        )}
      </section>
    </>
  );
}

function RuleSettingsView({
  scopeKind,
  scopeId,
  scopeName,
  hosted,
  canManage,
  onBack,
}: {
  scopeKind: KgAutoExtractScopeKind;
  scopeId: string;
  scopeName: string;
  hosted: boolean;
  canManage: boolean;
  onBack: () => void;
}) {
  const ruleQ = useGraphRule(scopeKind, scopeId, { enabled: true });
  const updateRule = useUpdateGraphRule(scopeKind, scopeId);
  const [confirming, setConfirming] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{
    text: string;
    tone: "success" | "error";
  } | null>(null);

  const isFolder = scopeKind === "folder";
  const auto = ruleQ.data?.enabled ?? false;
  const payer = payerCopy(hosted);

  const applyRule = (enabled: boolean) => {
    setConfirming(false);
    setStatusMsg(null);
    updateRule.mutate(enabled, {
      onSuccess: (res) => {
        setStatusMsg({
          text: res.enabled
            ? "Auto-extraction enabled for new items."
            : "Auto-extraction turned off.",
          tone: "success",
        });
      },
      onError: (err) => {
        setStatusMsg({
          text: errorMessage(
            err,
            "Couldn't update rule. Existing setting unchanged.",
          ),
          tone: "error",
        });
      },
    });
  };

  return (
    <>
      <section className="oa-conn-section">
        <span className="oa-conn-small">
          {isFolder ? "Folder" : "Capture channel"}
        </span>
        <h2>{scopeName}</h2>
      </section>
      <section className="oa-conn-section" data-kg-rule-section="">
        <div className="oa-conn-row-head">
          <h3 id="oa-kg-rule-label">
            Auto-extract people &amp; companies on new items
          </h3>
          <button
            type="button"
            role="switch"
            aria-labelledby="oa-kg-rule-label"
            aria-checked={auto}
            className="oa-conn-switch"
            data-kg-rule-switch=""
            disabled={
              !canManage ||
              ruleQ.isLoading ||
              ruleQ.isError ||
              updateRule.isPending
            }
            onClick={() => {
              if (auto) {
                applyRule(false);
              } else {
                setConfirming((c) => !c);
              }
            }}
          />
        </div>
        {ruleQ.isLoading ? (
          <p>Loading rule...</p>
        ) : ruleQ.isError ? (
          <p role="alert" className="oa-conn-error">
            {errorMessage(ruleQ.error, "Rule settings unavailable.")}
          </p>
        ) : (
          <>
            <p>{payer}</p>
            <p>
              Only new{" "}
              {isFolder ? "pages in this folder" : "captures in this channel"}{" "}
              are sent for analysis. Existing items and edits are skipped.
              Review suggestions before they appear.
            </p>
            {confirming ? (
              <div className="oa-conn-note" data-kg-rule-confirm="">
                <h3>Turn on for {scopeName}?</h3>
                <p>{payer} Each new item can incur a charge.</p>
                <div className="oa-conn-flex">
                  <button
                    type="button"
                    className="oa-conn-btn oa-conn-btn-primary"
                    data-kg-rule-confirm-yes=""
                    onClick={() => applyRule(true)}
                  >
                    Turn on
                  </button>
                  <button
                    type="button"
                    className="oa-conn-btn"
                    onClick={() => setConfirming(false)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <span
                className={`oa-conn-small ${auto ? "oa-conn-success" : ""}`}
                data-kg-rule-status=""
              >
                {auto
                  ? "On · New items only"
                  : "Off · Extract manually on any item"}
              </span>
            )}
            {!canManage && (
              <p>
                {isFolder
                  ? "Only editors with access to this folder can change this rule."
                  : "Only workspace admins can change this rule."}
              </p>
            )}
            {statusMsg && (
              <p
                role={statusMsg.tone === "error" ? "alert" : "status"}
                className={
                  statusMsg.tone === "error"
                    ? "oa-conn-error"
                    : "oa-conn-success"
                }
              >
                {statusMsg.text}
              </p>
            )}
          </>
        )}
      </section>
      <section className="oa-conn-section">
        <h3>Automatic tags</h3>
        <p>Exact matches stay on. No AI credits used.</p>
        <div className="oa-conn-flex">
          <button type="button" className="oa-conn-btn" onClick={onBack}>
            View {isFolder ? "page" : "capture"}
          </button>
        </div>
      </section>
    </>
  );
}

export function ConnectionsPanel({
  artifact,
  authed,
  outsider = false,
  hosted = false,
  canManageChannelRules = false,
  sheet = false,
  onClose,
}: {
  artifact: ArtifactSummary;
  authed: boolean;
  outsider?: boolean;
  hosted?: boolean;
  canManageChannelRules?: boolean;
  sheet?: boolean;
  onClose: () => void;
}) {
  const can = useCan(artifact);
  const hostedInfo = useHosted();
  const meQ = useMePassiveQuery();
  const billingSuspended =
    meQ.data?.instance.billing?.status === "suspended" ||
    meQ.data?.instance.billing?.reason === "suspended";
  const isRestricted = hostedInfo.cap === "restricted";
  const guestView = !authed || outsider;
  const canMutate =
    !hostedInfo.readOnly &&
    hostedInfo.cap === null &&
    !hostedInfo.soloPaused &&
    !billingSuspended;
  const canEdit = authed && !outsider && canMutate && can.edit;
  const canReadEntities = authed && !outsider;
  const canShowChannelRule = !guestView && !isRestricted;
  const effectiveCanManageChannelRules = canMutate && canManageChannelRules;

  const [view, setView] = useState<PanelView>({ kind: "main" });
  const [entityMsg, setEntityMsg] = useState<{
    text: string;
    tone: "success" | "error";
  } | null>(null);
  const [decisionMsg, setDecisionMsg] = useState<{
    text: string;
    tone: "success" | "error";
  } | null>(null);
  const [addingTag, setAddingTag] = useState(false);
  const [tagName, setTagName] = useState("");
  const [tagKind, setTagKind] = useState<EntityKind>("company");
  const [linkingDecision, setLinkingDecision] = useState(false);
  const [extractNote, setExtractNote] = useState<string | null>(null);
  const [collisionChoices, setCollisionChoices] = useState<
    Record<string, CollisionChoice>
  >({});
  const [peerChoices, setPeerChoices] = useState<Record<string, string>>({});

  const backlinksQ = useBacklinks(artifact.id, { enabled: true });
  const entitiesQ = useArtifactEntities(artifact.id, {
    enabled: canReadEntities,
    includeSuggested: canEdit,
  });

  const tagEntity = useTagEntity(artifact.id);
  const reviewEntity = useReviewEntity(artifact.id);
  const untagEntity = useUntagEntity(artifact.id);
  const createLink = useCreateSupersedesLink(artifact.id);
  const removeLink = useRemoveSupersedesLink(artifact.id);

  const firstBacklinks = backlinksQ.data?.pages[0];
  const backlinks = backlinksQ.data?.pages.flatMap((p) => p.backlinks) ?? [];
  const totalBacklinks = firstBacklinks?.total ?? backlinks.length;
  const supersedes = firstBacklinks?.supersedes ?? [];
  const supersededBy = firstBacklinks?.supersededBy ?? [];
  const existingLinkedIds = new Set(supersedes.map((l) => l.artifactId));

  const allEntities: ArtifactEntityItem[] = entitiesQ.data?.entities ?? [];
  const confirmedEntities = allEntities.filter((e) => e.status === "confirmed");
  const suggestedEntities = allEntities.filter((e) => e.status === "suggested");

  // Count confirmed names so duplicate confirmed chips always show identity hints.
  const confirmedNameCounts = new Map<string, number>();
  for (const e of confirmedEntities) {
    const k = normName(e.displayName);
    confirmedNameCounts.set(k, (confirmedNameCounts.get(k) ?? 0) + 1);
  }

  // Detect ambiguous same-name collisions:
  // 1) Suggested vs an actual confirmed entity -> "Link to existing" / "Create new".
  // 2) 2+ pending suggestions with NO confirmed match -> grouped "Which {name}?" choice.
  const confirmedCollisions = new Map<string, ArtifactEntityItem>();
  const pendingByName = new Map<string, ArtifactEntityItem[]>();
  for (const s of suggestedEntities) {
    const k = normName(s.displayName);
    const existingMatch = confirmedEntities.find(
      (c) => normName(c.displayName) === k && c.entityId !== s.entityId,
    );
    if (existingMatch) {
      confirmedCollisions.set(s.entityId, existingMatch);
    } else {
      const list = pendingByName.get(k) ?? [];
      list.push(s);
      pendingByName.set(k, list);
    }
  }
  const peerGroups = [...pendingByName.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([key, group]) => ({
      key,
      displayName: group[0]?.displayName ?? key,
      candidates: group,
    }));
  const peerMemberIds = new Set(
    peerGroups.flatMap((g) => g.candidates.map((c) => c.entityId)),
  );
  const peerGroupByEntityId = new Map<string, (typeof peerGroups)[number]>();
  for (const g of peerGroups) {
    for (const c of g.candidates) {
      peerGroupByEntityId.set(c.entityId, g);
    }
  }

  const unresolvedConfirmedCollisions = suggestedEntities.filter(
    (s) => confirmedCollisions.has(s.entityId) && !collisionChoices[s.entityId],
  );
  const unresolvedPeerGroups = peerGroups.filter((g) => !peerChoices[g.key]);
  const canConfirmSuggestions =
    suggestedEntities.length > 0 &&
    unresolvedConfirmedCollisions.length === 0 &&
    unresolvedPeerGroups.length === 0;

  const folder = artifact.folder ?? null;
  const channelScopeId = artifact.space?.id ?? "default";
  const channelScopeName = artifact.space?.name ?? "Workspace captures";

  const accessLost =
    backlinksQ.error instanceof ApiClientError &&
    (backlinksQ.error.status === 404 || backlinksQ.error.status === 403);

  const title =
    view.kind === "timeline"
      ? "Entity timeline"
      : view.kind === "rule"
        ? view.scopeKind === "folder"
          ? "Folder settings"
          : "Capture settings"
        : "Connections";

  const handleUntag = (entity: ArtifactEntityItem) => {
    if (isTempEntity(entity.entityId)) return;
    setEntityMsg(null);
    untagEntity.mutate(entity.entityId, {
      onSuccess: () =>
        setEntityMsg({ text: "Removed from this page.", tone: "success" }),
      onError: (err) =>
        setEntityMsg({
          text: errorMessage(
            err,
            "Couldn't remove tag. Existing tags are unchanged.",
          ),
          tone: "error",
        }),
    });
  };

  const handleReview = (
    entity: ArtifactEntityItem,
    status: "confirmed" | "dismissed",
  ) => {
    setEntityMsg(null);
    reviewEntity.mutate(
      { entityId: entity.entityId, status },
      {
        onSuccess: () => {
          setCollisionChoices((prev) => {
            const next = { ...prev };
            delete next[entity.entityId];
            return next;
          });
          setEntityMsg({
            text:
              status === "confirmed"
                ? "Link confirmed on this page."
                : "Suggestion dismissed.",
            tone: "success",
          });
        },
        onError: (err) =>
          setEntityMsg({
            text: errorMessage(err, "Couldn't update suggestion."),
            tone: "error",
          }),
      },
    );
  };

  const handleConfirmAll = async () => {
    if (!canConfirmSuggestions) return;
    setEntityMsg(null);
    const targets = [...suggestedEntities];
    let confirmedCount = 0;
    try {
      for (const s of targets) {
        let decision: "confirmed" | "dismissed" = "confirmed";
        if (confirmedCollisions.has(s.entityId)) {
          if (collisionChoices[s.entityId] === "existing") {
            // Dismiss the duplicate suggestion so the existing confirmed entity stays linked.
            decision = "dismissed";
          }
        } else {
          const group = peerGroupByEntityId.get(s.entityId);
          if (group) {
            const pick = peerChoices[group.key];
            if (pick === "__dismiss__") {
              decision = "dismissed";
            } else if (pick === "__both__") {
              decision = "confirmed";
            } else {
              decision = pick === s.entityId ? "confirmed" : "dismissed";
            }
          }
        }
        await reviewEntity.mutateAsync({
          entityId: s.entityId,
          status: decision,
        });
        if (decision === "confirmed") confirmedCount++;
      }
      setCollisionChoices({});
      setPeerChoices({});
      setEntityMsg({
        text:
          confirmedCount > 0
            ? "Links confirmed on this page."
            : "Suggestions dismissed.",
        tone: "success",
      });
    } catch (err) {
      setEntityMsg({
        text: errorMessage(err, "Couldn't confirm all suggestions."),
        tone: "error",
      });
    }
  };

  const handleDismissAll = async () => {
    setEntityMsg(null);
    const targets = [...suggestedEntities];
    try {
      for (const s of targets) {
        await reviewEntity.mutateAsync({
          entityId: s.entityId,
          status: "dismissed",
        });
      }
      setCollisionChoices({});
      setPeerChoices({});
      setEntityMsg({ text: "Suggestions dismissed.", tone: "success" });
    } catch (err) {
      setEntityMsg({
        text: errorMessage(err, "Couldn't dismiss suggestions."),
        tone: "error",
      });
    }
  };

  const handleAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tagName.trim();
    if (!trimmed) return;
    setEntityMsg(null);
    tagEntity.mutate(
      {
        kind: tagKind,
        displayName: trimmed,
        source: "explicit",
        status: "confirmed",
      },
      {
        onSuccess: () => {
          setTagName("");
          setAddingTag(false);
          setEntityMsg({ text: "Tag added to this page.", tone: "success" });
        },
        onError: (err) =>
          setEntityMsg({
            text: errorMessage(err, "Couldn't add tag."),
            tone: "error",
          }),
      },
    );
  };

  const payer = payerCopy(hosted);
  const ruleLinks =
    folder || canShowChannelRule ? (
      <div className="oa-conn-ai-actions" data-rule-links="">
        {folder && (
          <button
            type="button"
            className="oa-conn-btn oa-conn-btn-bare"
            data-folder-rule-btn=""
            onClick={() =>
              setView({
                kind: "rule",
                scopeKind: "folder",
                scopeId: folder.id,
                name: folder.name,
              })
            }
          >
            Folder rule
          </button>
        )}
        {canShowChannelRule && (
          <button
            type="button"
            className="oa-conn-btn oa-conn-btn-bare"
            data-channel-rule-btn=""
            onClick={() =>
              setView({
                kind: "rule",
                scopeKind: "channel",
                scopeId: channelScopeId,
                name: channelScopeName,
              })
            }
          >
            Channel rule
          </button>
        )}
      </div>
    ) : null;

  return (
    <div className="oa-conn" data-connections-panel="">
      {sheet && <span className="oa-conn-grabber" aria-hidden="true" />}
      <div className="oa-conn-head">
        <div className="oa-conn-head-l">
          {view.kind !== "main" && (
            <button
              type="button"
              className="oa-conn-btn oa-conn-btn-bare oa-conn-btn-icon"
              aria-label="Back"
              data-conn-back=""
              onClick={() => setView({ kind: "main" })}
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
          )}
          <h2>{title}</h2>
        </div>
        <button
          type="button"
          className="oa-conn-btn oa-conn-btn-bare oa-conn-btn-icon"
          aria-label="Close panel"
          onClick={onClose}
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>

      <div className="oa-conn-body">
        {accessLost ? (
          <section className="oa-conn-section" role="alert">
            <h3>Page unavailable</h3>
            <p>Check your access and reopen the page.</p>
          </section>
        ) : view.kind === "timeline" ? (
          <EntityTimelineView
            entityRef={view.entityId}
            fallbackName={view.fallbackName}
          />
        ) : view.kind === "rule" ? (
          <RuleSettingsView
            scopeKind={view.scopeKind}
            scopeId={view.scopeId}
            scopeName={view.name}
            hosted={hosted}
            canManage={
              view.scopeKind === "folder"
                ? canEdit
                : effectiveCanManageChannelRules
            }
            onBack={() => setView({ kind: "main" })}
          />
        ) : (
          <>
            {!guestView && (
              <section className="oa-conn-section" data-entities-section="">
                <div className="oa-conn-row-head">
                  <h3>Entities</h3>
                  <span className="oa-conn-small">Exact matches · Free</span>
                </div>
                {entitiesQ.isLoading ? (
                  <p>Loading entities...</p>
                ) : entitiesQ.isError ? (
                  <p role="alert" className="oa-conn-error">
                    {errorMessage(entitiesQ.error, "Couldn't load entities.")}{" "}
                    <button
                      type="button"
                      className="oa-conn-btn oa-conn-btn-bare"
                      onClick={() => void entitiesQ.refetch()}
                    >
                      Retry
                    </button>
                  </p>
                ) : confirmedEntities.length > 0 ? (
                  <div className="oa-conn-tags">
                    {confirmedEntities.map((entity) => {
                      const pending = isTempEntity(entity.entityId);
                      const needsHint =
                        (confirmedNameCounts.get(
                          normName(entity.displayName),
                        ) ?? 0) > 1;
                      const detail = canonicalDetail(entity.canonicalKey);
                      const chipLabel =
                        needsHint && detail
                          ? `${entity.displayName} (${detail})`
                          : entity.displayName;
                      return (
                        <span
                          key={entity.entityId}
                          className="oa-conn-tag"
                          data-entity-chip=""
                          title={entityIdentityHint(entity)}
                        >
                          <button
                            type="button"
                            className="oa-conn-tag-label"
                            disabled={pending}
                            onClick={() =>
                              setView({
                                kind: "timeline",
                                entityId: entity.entityId,
                                fallbackName: entity.displayName,
                              })
                            }
                          >
                            {chipLabel}
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              className="oa-conn-tag-remove"
                              aria-label={`Remove ${chipLabel}`}
                              title={`Remove ${chipLabel}`}
                              data-entity-remove=""
                              disabled={pending}
                              onClick={() => handleUntag(entity)}
                            >
                              <X size={12} aria-hidden="true" />
                            </button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <p>No tags yet.</p>
                )}
                <p>
                  Members, business domains and projects are matched
                  automatically.
                </p>
                {canEdit && !addingTag && (
                  <div className="oa-conn-flex">
                    <button
                      type="button"
                      className="oa-conn-btn oa-conn-btn-bare"
                      data-add-tag-btn=""
                      onClick={() => setAddingTag(true)}
                    >
                      <Plus size={13} aria-hidden="true" />
                      Add tag
                    </button>
                  </div>
                )}
                {canEdit && addingTag && (
                  <form
                    className="oa-conn-form"
                    data-add-tag-form=""
                    onSubmit={handleAddTag}
                  >
                    <input
                      type="text"
                      className="oa-conn-input"
                      placeholder="Person, company, or project"
                      value={tagName}
                      onChange={(e) => setTagName(e.target.value)}
                      maxLength={200}
                      aria-label="Entity name"
                      data-add-tag-input=""
                    />
                    <select
                      className="oa-conn-select"
                      value={tagKind}
                      onChange={(e) => setTagKind(e.target.value as EntityKind)}
                      aria-label="Entity type"
                      data-add-tag-kind=""
                    >
                      <option value="company">Company</option>
                      <option value="person">Person</option>
                      <option value="project">Project</option>
                    </select>
                    <div className="oa-conn-flex">
                      <button
                        type="submit"
                        className="oa-conn-btn oa-conn-btn-primary"
                        disabled={!tagName.trim() || tagEntity.isPending}
                        data-add-tag-submit=""
                      >
                        Add
                      </button>
                      <button
                        type="button"
                        className="oa-conn-btn oa-conn-btn-bare"
                        onClick={() => {
                          setAddingTag(false);
                          setTagName("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}
                {entityMsg && (
                  <p
                    role={entityMsg.tone === "error" ? "alert" : "status"}
                    className={
                      entityMsg.tone === "error"
                        ? "oa-conn-error"
                        : "oa-conn-success"
                    }
                    data-conn-status=""
                  >
                    {entityMsg.text}
                  </p>
                )}

                <div className="oa-conn-ai-divider" data-ai-extract-section="">
                  <h3>Optional AI extraction</h3>
                  {canEdit && suggestedEntities.length > 0 ? (
                    <>
                      <div className="oa-conn-note" data-suggestions-card="">
                        <h3>Review suggestions</h3>
                        <p>Only confirmed links appear on the page.</p>
                        <div className="oa-conn-tags">
                          {suggestedEntities.map((s) => {
                            const choice = collisionChoices[s.entityId];
                            const detail = canonicalDetail(s.canonicalKey);
                            const isColliding =
                              confirmedCollisions.has(s.entityId) ||
                              peerMemberIds.has(s.entityId);
                            const label =
                              choice === "new"
                                ? `${s.displayName} · New ${s.kind}`
                                : detail && isColliding
                                  ? `${s.displayName} (${detail})`
                                  : s.displayName;
                            return (
                              <span
                                key={s.entityId}
                                className="oa-conn-tag"
                                data-suggested-chip=""
                                title={s.evidence ?? entityIdentityHint(s)}
                              >
                                <span className="oa-conn-tag-static">
                                  {label}
                                </span>
                                <button
                                  type="button"
                                  className="oa-conn-tag-remove"
                                  aria-label={`Dismiss ${s.displayName}`}
                                  data-suggested-dismiss=""
                                  onClick={() => handleReview(s, "dismissed")}
                                >
                                  <X size={12} aria-hidden="true" />
                                </button>
                              </span>
                            );
                          })}
                        </div>
                        {suggestedEntities.map((s) => {
                          const match = confirmedCollisions.get(s.entityId);
                          if (!match) return null;
                          const choice = collisionChoices[s.entityId];
                          const sDetail = canonicalDetail(s.canonicalKey);
                          return (
                            <div
                              key={`col-${s.entityId}`}
                              className="oa-conn-collision"
                              data-collision-prompt={s.entityId}
                            >
                              <span className="oa-conn-collision-title">
                                Which {s.displayName}?
                              </span>
                              <p>
                                Existing {entityIdentityHint(match)}
                                {sDetail ? ` vs suggested ${sDetail}` : ""}
                              </p>
                              <div className="oa-conn-flex">
                                <button
                                  type="button"
                                  className={`oa-conn-btn ${choice === "existing" ? "oa-conn-btn-on" : ""}`}
                                  aria-pressed={choice === "existing"}
                                  data-collision-existing={s.entityId}
                                  onClick={() =>
                                    setCollisionChoices((prev) => ({
                                      ...prev,
                                      [s.entityId]: "existing",
                                    }))
                                  }
                                >
                                  Link to existing
                                </button>
                                <button
                                  type="button"
                                  className={`oa-conn-btn ${choice === "new" ? "oa-conn-btn-on" : ""}`}
                                  aria-pressed={choice === "new"}
                                  data-collision-new={s.entityId}
                                  onClick={() =>
                                    setCollisionChoices((prev) => ({
                                      ...prev,
                                      [s.entityId]: "new",
                                    }))
                                  }
                                >
                                  Create new
                                </button>
                              </div>
                            </div>
                          );
                        })}
                        {peerGroups.map((group) => {
                          const pick = peerChoices[group.key];
                          const hints = group.candidates
                            .map(
                              (c) =>
                                canonicalDetail(c.canonicalKey) ??
                                ENTITY_KIND_LABELS[c.kind],
                            )
                            .join(" vs ");
                          return (
                            <div
                              key={`peer-${group.key}`}
                              className="oa-conn-collision"
                              data-peer-collision-prompt={group.key}
                            >
                              <span className="oa-conn-collision-title">
                                Which {group.displayName}?
                              </span>
                              <p>Multiple pending suggestions: {hints}</p>
                              <div className="oa-conn-flex">
                                {group.candidates.map((c) => {
                                  const labelHint =
                                    canonicalDetail(c.canonicalKey) ??
                                    ENTITY_KIND_LABELS[c.kind];
                                  return (
                                    <button
                                      key={c.entityId}
                                      type="button"
                                      className={`oa-conn-btn ${pick === c.entityId ? "oa-conn-btn-on" : ""}`}
                                      aria-pressed={pick === c.entityId}
                                      data-peer-keep={c.entityId}
                                      onClick={() =>
                                        setPeerChoices((prev) => ({
                                          ...prev,
                                          [group.key]: c.entityId,
                                        }))
                                      }
                                    >
                                      Keep {labelHint}
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className={`oa-conn-btn ${pick === "__both__" ? "oa-conn-btn-on" : ""}`}
                                  aria-pressed={pick === "__both__"}
                                  data-peer-keep-both={group.key}
                                  onClick={() =>
                                    setPeerChoices((prev) => ({
                                      ...prev,
                                      [group.key]: "__both__",
                                    }))
                                  }
                                >
                                  {group.candidates.length === 2
                                    ? "Keep both distinct"
                                    : "Keep all distinct"}
                                </button>
                                <button
                                  type="button"
                                  className={`oa-conn-btn oa-conn-btn-bare ${pick === "__dismiss__" ? "oa-conn-btn-on" : ""}`}
                                  aria-pressed={pick === "__dismiss__"}
                                  data-peer-dismiss-all={group.key}
                                  onClick={() =>
                                    setPeerChoices((prev) => ({
                                      ...prev,
                                      [group.key]: "__dismiss__",
                                    }))
                                  }
                                >
                                  Dismiss all
                                </button>
                              </div>
                            </div>
                          );
                        })}
                        <div className="oa-conn-flex mt-3">
                          {canConfirmSuggestions && (
                            <button
                              type="button"
                              className="oa-conn-btn oa-conn-btn-primary"
                              disabled={reviewEntity.isPending}
                              data-confirm-suggestions=""
                              onClick={() => void handleConfirmAll()}
                            >
                              Confirm links
                            </button>
                          )}
                          <button
                            type="button"
                            className="oa-conn-btn oa-conn-btn-bare"
                            disabled={reviewEntity.isPending}
                            data-dismiss-suggestions=""
                            onClick={() => void handleDismissAll()}
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                      {ruleLinks && <div className="mt-2">{ruleLinks}</div>}
                    </>
                  ) : (
                    <>
                      <p>{payer} Review suggestions before linking.</p>
                      {extractNote && (
                        <p role="status" data-extract-note="">
                          {extractNote}
                        </p>
                      )}
                      <div className="oa-conn-ai-actions">
                        {canEdit && (
                          <button
                            type="button"
                            className="oa-conn-btn"
                            data-extract-entities-btn=""
                            onClick={() =>
                              setExtractNote(
                                "AI extraction is unavailable right now. Review agent suggestions here or add tags manually.",
                              )
                            }
                          >
                            <Sparkles size={14} aria-hidden="true" />
                            Extract entities
                          </button>
                        )}
                        {folder && (
                          <button
                            type="button"
                            className="oa-conn-btn oa-conn-btn-bare"
                            data-folder-rule-btn=""
                            onClick={() =>
                              setView({
                                kind: "rule",
                                scopeKind: "folder",
                                scopeId: folder.id,
                                name: folder.name,
                              })
                            }
                          >
                            Folder rule
                          </button>
                        )}
                        {canShowChannelRule && (
                          <button
                            type="button"
                            className="oa-conn-btn oa-conn-btn-bare"
                            data-channel-rule-btn=""
                            onClick={() =>
                              setView({
                                kind: "rule",
                                scopeKind: "channel",
                                scopeId: channelScopeId,
                                name: channelScopeName,
                              })
                            }
                          >
                            Channel rule
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </section>
            )}

            <section className="oa-conn-section" data-backlinks-section="">
              <h3>
                {totalBacklinks === 0
                  ? "Backlinks"
                  : totalBacklinks === 1
                    ? "Referenced by 1 page"
                    : `Referenced by ${totalBacklinks} pages`}
              </h3>
              {backlinksQ.isLoading ? (
                <p>Loading backlinks...</p>
              ) : backlinksQ.isError ? (
                <p role="alert" className="oa-conn-error">
                  {errorMessage(backlinksQ.error, "Couldn't load backlinks.")}{" "}
                  <button
                    type="button"
                    className="oa-conn-btn oa-conn-btn-bare"
                    onClick={() => void backlinksQ.refetch()}
                  >
                    Retry
                  </button>
                </p>
              ) : backlinks.length === 0 ? (
                <p>No pages link here yet.</p>
              ) : (
                <div>
                  {backlinks.map((item) => (
                    <BacklinkRow key={item.id} item={item} />
                  ))}
                  {backlinksQ.hasNextPage && (
                    <div className="mt-2">
                      <button
                        type="button"
                        className="oa-conn-btn"
                        disabled={backlinksQ.isFetchingNextPage}
                        data-backlinks-load-more=""
                        onClick={() => void backlinksQ.fetchNextPage()}
                      >
                        {backlinksQ.isFetchingNextPage
                          ? "Loading..."
                          : "Load more"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </section>

            {!guestView && (
              <section className="oa-conn-section" data-decisions-section="">
                <div className="oa-conn-row-head">
                  <h3>Decision history</h3>
                  {canEdit && !linkingDecision && (
                    <button
                      type="button"
                      className="oa-conn-btn oa-conn-btn-bare"
                      data-link-decision-btn=""
                      onClick={() => setLinkingDecision(true)}
                    >
                      <Plus size={13} aria-hidden="true" />
                      Link
                    </button>
                  )}
                </div>
                {decisionMsg && (
                  <p
                    role={decisionMsg.tone === "error" ? "alert" : "status"}
                    className={
                      decisionMsg.tone === "error"
                        ? "oa-conn-error"
                        : "oa-conn-success"
                    }
                    data-decision-status=""
                  >
                    {decisionMsg.text}
                  </p>
                )}
                {canEdit && linkingDecision && (
                  <LinkDecisionPicker
                    artifactId={artifact.id}
                    existingIds={existingLinkedIds}
                    onClose={() => setLinkingDecision(false)}
                    onPick={(target) => {
                      setDecisionMsg(null);
                      createLink.mutate(
                        {
                          targetArtifactId: target.id,
                          linkKind: "supersedes_decision",
                          targetTitle: target.title,
                          targetFormat: target.format,
                        },
                        {
                          onSuccess: () =>
                            setDecisionMsg({
                              text: "Decision link added.",
                              tone: "success",
                            }),
                          onError: (err) =>
                            setDecisionMsg({
                              text: errorMessage(
                                err,
                                "Couldn't link decision.",
                              ),
                              tone: "error",
                            }),
                        },
                      );
                    }}
                  />
                )}
                {supersedes.length === 0 && supersededBy.length === 0 ? (
                  <p>No linked decisions yet.</p>
                ) : (
                  <div className="mt-2 flex flex-col gap-2">
                    {supersededBy.length > 0 && (
                      <div>
                        <span className="oa-conn-small">Superseded by</span>
                        {supersededBy.map((item) => (
                          <LineageRow
                            key={item.id}
                            item={item}
                            canUnlink={false}
                          />
                        ))}
                      </div>
                    )}
                    {supersedes.length > 0 && (
                      <div>
                        <span className="oa-conn-small">
                          Supersedes decision on
                        </span>
                        {supersedes.map((item) => (
                          <LineageRow
                            key={item.id}
                            item={item}
                            canUnlink={canEdit}
                            onUnlink={() => {
                              if (isTempLink(item.id)) return;
                              setDecisionMsg(null);
                              removeLink.mutate(item.artifactId, {
                                onSuccess: () =>
                                  setDecisionMsg({
                                    text: "Decision link removed.",
                                    tone: "success",
                                  }),
                                onError: (err) =>
                                  setDecisionMsg({
                                    text: errorMessage(
                                      err,
                                      "Couldn't remove decision link.",
                                    ),
                                    tone: "error",
                                  }),
                              });
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function EntityTimelineHeaderBack() {
  return (
    <AppLink href="/" className="oa-conn-btn oa-conn-btn-bare mb-3">
      <ArrowLeft size={14} aria-hidden="true" />
      Library
    </AppLink>
  );
}
