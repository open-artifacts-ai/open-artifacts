import {
  cleanChipMentionName,
  formatSmartChipDate,
  isAllowedIsoDate,
  type SmartChipKind,
} from "@oa/doc-schema";
import {
  ANCHOR_LIMITS,
  type AnchorInput,
  HOSTED_AI_AGENT_KEY,
} from "@oa/shared";
import { Popover, PopoverContent, PopoverTrigger } from "@oa/ui/shadcn";
import { type NodeViewProps, NodeViewWrapper } from "@tiptap/react";
import { Calendar, Code2, File, FileText } from "lucide-react";
import { useContext, useMemo, useState } from "react";
import { HostedAiMark } from "../../ai/HostedAiBits";
import { isHostedAiAgent } from "../../api/ai";
import { useCreateThread } from "../../api/comments";
import { errorCopy } from "../../api/errorCopy";
import { AppMark } from "../../bus/AgentApp";
import {
  initialsOf,
  localIsoDate,
  SmartChipContext,
  safeArtifactHref,
} from "./smartChips";
import { SUGGESTION_TR_META } from "./suggestions";

function formatArtifactIcon(format: string | null | undefined) {
  if (format === "html" || format === "code" || format === "json") {
    return <Code2 className="size-3 shrink-0 opacity-75" aria-hidden="true" />;
  }
  if (format === "doc" || format === "markdown" || !format) {
    return (
      <FileText className="size-3 shrink-0 opacity-75" aria-hidden="true" />
    );
  }
  return <File className="size-3 shrink-0 opacity-75" aria-hidden="true" />;
}

/**
 * Extract an anchored text context around the block containing `chipPos`,
 * falling back to `{ kind: "note" }` if the block has no plain text.
 */
function anchorForChip(
  editor: NodeViewProps["editor"],
  getPos: NodeViewProps["getPos"],
  fallbackExact: string,
): AnchorInput {
  if (typeof getPos === "function") {
    try {
      const pos = getPos();
      if (
        typeof pos === "number" &&
        pos >= 0 &&
        pos <= editor.state.doc.content.size
      ) {
        const $pos = editor.state.doc.resolve(pos);
        const blockStart = $pos.start();
        const blockEnd = $pos.end();
        const blockText = editor.state.doc
          .textBetween(blockStart, blockEnd, " ", " ")
          .replace(/\s+/g, " ")
          .trim();
        const exact = (blockText || fallbackExact).slice(
          0,
          ANCHOR_LIMITS.exact,
        );
        if (exact.length > 0) {
          const prefix = editor.state.doc
            .textBetween(
              Math.max(0, blockStart - ANCHOR_LIMITS.context),
              blockStart,
              " ",
              " ",
            )
            .slice(-ANCHOR_LIMITS.context);
          const suffix = editor.state.doc
            .textBetween(
              blockEnd,
              Math.min(
                editor.state.doc.content.size,
                blockEnd + ANCHOR_LIMITS.context,
              ),
              " ",
              " ",
            )
            .slice(0, ANCHOR_LIMITS.context);
          return { kind: "text", exact, prefix, suffix };
        }
      }
    } catch {
      // Fall through to whole-doc note anchor.
    }
  }
  return { kind: "note" };
}

export function SmartChipNodeView({
  node,
  editor,
  getPos,
  selected,
}: NodeViewProps) {
  const ctx = useContext(SmartChipContext);
  const [open, setOpen] = useState(false);
  const [pinged, setPinged] = useState(false);
  const [pingError, setPingError] = useState<string | null>(null);
  const createThread = useCreateThread(ctx.artifactId, ctx.guest);

  const attrs = node.attrs as Record<string, unknown>;
  const kind = (attrs.kind as SmartChipKind) ?? "agent";
  const rawLabel = typeof attrs.label === "string" ? attrs.label.trim() : "";
  const agentKey = typeof attrs.agentKey === "string" ? attrs.agentKey : null;
  const product = typeof attrs.product === "string" ? attrs.product : null;
  const appKind = typeof attrs.appKind === "string" ? attrs.appKind : null;
  const personId = typeof attrs.personId === "string" ? attrs.personId : null;
  const handle = typeof attrs.handle === "string" ? attrs.handle : null;
  const artifactId =
    typeof attrs.artifactId === "string" ? attrs.artifactId : null;
  const artifactFormat =
    typeof attrs.artifactFormat === "string" ? attrs.artifactFormat : null;
  const isoDate =
    typeof attrs.date === "string" && isAllowedIsoDate(attrs.date)
      ? attrs.date
      : null;

  const suggestionType =
    ctx.suggestingEnabled &&
    (attrs.suggestionType === "insert" || attrs.suggestionType === "delete")
      ? attrs.suggestionType
      : null;
  const suggestionId =
    suggestionType && typeof attrs.suggestionId === "string"
      ? attrs.suggestionId
      : null;
  const authorId =
    suggestionType && typeof attrs.authorId === "string"
      ? attrs.authorId
      : null;

  const cleanName = useMemo(() => {
    if (kind === "agent") {
      return cleanChipMentionName(rawLabel || agentKey || "Agent") || "Agent";
    }
    if (kind === "person") {
      return cleanChipMentionName(rawLabel || handle || "Person") || "Person";
    }
    if (kind === "date") {
      return isoDate ? formatSmartChipDate(isoDate) : rawLabel || "Date";
    }
    return rawLabel || artifactId || "Artifact";
  }, [kind, rawLabel, agentKey, handle, isoDate, artifactId]);

  const liveAgent = useMemo(() => {
    if (kind !== "agent") return null;
    if (agentKey) {
      const byKey = ctx.agents.find((a) => a.key === agentKey);
      if (byKey) return byKey;
    }
    const lower = cleanName.toLowerCase();
    return ctx.agents.find((a) => a.name.toLowerCase() === lower) ?? null;
  }, [kind, agentKey, cleanName, ctx.agents]);

  const agentOnline = Boolean(
    liveAgent?.online &&
      liveAgent.state !== "away" &&
      liveAgent.vacant !== true,
  );
  const agentProduct = liveAgent?.product ?? product ?? undefined;
  const agentAppKind = liveAgent?.appKind ?? appKind ?? undefined;
  const agentMachine = liveAgent?.machine ?? undefined;
  const resolvedAgentKey = liveAgent?.key ?? agentKey;
  const isHostedChip =
    (liveAgent ? isHostedAiAgent(liveAgent) : false) ||
    resolvedAgentKey === HOSTED_AI_AGENT_KEY;
  const displayName =
    kind === "agent" && isHostedChip && liveAgent?.name
      ? cleanChipMentionName(liveAgent.name) || cleanName
      : cleanName;

  const wrapClass = suggestionType
    ? suggestionType === "insert"
      ? "oa-chip-wrap oa-sug-ins"
      : "oa-chip-wrap oa-sug-del"
    : "oa-chip-wrap";

  const wrapDataProps = {
    "data-smart-chip": kind,
    "data-selected": selected ? "" : undefined,
    ...(suggestionId ? { "data-suggestion-id": suggestionId } : {}),
    ...(authorId ? { "data-author-id": authorId } : {}),
  };

  // Flag OFF: neutralize interactive chip UI while preserving safe artifact links & readable text.
  if (!ctx.suggestingEnabled) {
    if (kind === "artifact") {
      const href = safeArtifactHref(artifactId);
      if (href) {
        return (
          <NodeViewWrapper
            as="span"
            className="oa-chip-wrap"
            data-smart-chip={kind}
          >
            <a
              href={href}
              className="oa-chip-plain-link"
              contentEditable={false}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (ctx.onOpenArtifact && artifactId) {
                  ctx.onOpenArtifact(href, artifactId);
                } else {
                  window.location.assign(href);
                }
              }}
            >
              {cleanName}
            </a>
          </NodeViewWrapper>
        );
      }
    }
    return (
      <NodeViewWrapper
        as="span"
        className="oa-chip-wrap"
        data-smart-chip={kind}
        title={kind === "date" && isoDate ? isoDate : undefined}
      >
        <span contentEditable={false}>
          {kind === "agent" || kind === "person" ? `@${cleanName}` : cleanName}
        </span>
      </NodeViewWrapper>
    );
  }

  // Doc / Artifact chip: direct same-origin navigation on click.
  if (kind === "artifact") {
    const href = safeArtifactHref(artifactId);
    return (
      <NodeViewWrapper as="span" className={wrapClass} {...wrapDataProps}>
        {href ? (
          <a
            href={href}
            className="oa-chip oa-chip-art"
            contentEditable={false}
            data-chip-kind="artifact"
            data-artifact-id={artifactId ?? undefined}
            data-chip-href={href}
            title={`Open ${cleanName}`}
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (suggestionId) {
                ctx.onSuggestionClick?.(suggestionId, authorId ?? undefined);
              }
              if (ctx.onOpenArtifact && artifactId) {
                ctx.onOpenArtifact(href, artifactId);
              } else if (e.metaKey || e.ctrlKey) {
                window.open(href, "_blank", "noopener,noreferrer");
              } else {
                window.location.assign(href);
              }
            }}
          >
            {formatArtifactIcon(artifactFormat)}
            <span>{cleanName}</span>
          </a>
        ) : (
          <span
            className="oa-chip oa-chip-art"
            contentEditable={false}
            data-chip-kind="artifact"
          >
            {formatArtifactIcon(artifactFormat)}
            <span>{cleanName}</span>
          </span>
        )}
      </NodeViewWrapper>
    );
  }

  // Date chip: popover with ISO date + editable date picker when user can edit.
  if (kind === "date") {
    const canEditDate =
      ctx.directEditing ||
      (ctx.editable &&
        suggestionType === "insert" &&
        authorId !== null &&
        authorId === (ctx.viewerId || "anon"));

    const updateDate = (nextIso: string) => {
      if (!isAllowedIsoDate(nextIso) || typeof getPos !== "function") return;
      const pos = getPos();
      if (typeof pos !== "number") return;
      const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
        ...node.attrs,
        date: nextIso,
        label: formatSmartChipDate(nextIso),
      });
      if (!ctx.directEditing) {
        tr.setMeta(SUGGESTION_TR_META, true);
      }
      editor.view.dispatch(tr);
    };

    return (
      <NodeViewWrapper as="span" className={wrapClass} {...wrapDataProps}>
        <Popover open={open} onOpenChange={setOpen} modal={false}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="oa-chip oa-chip-date"
              contentEditable={false}
              data-chip-kind="date"
              data-chip-date={isoDate ?? undefined}
              title={isoDate ?? cleanName}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (suggestionId) {
                  ctx.onSuggestionClick?.(suggestionId, authorId ?? undefined);
                }
              }}
            >
              <Calendar
                className="size-3 shrink-0 opacity-75"
                aria-hidden="true"
              />
              <span>{cleanName}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="oa-chip-pop"
            data-chip-popover="date"
            onOpenAutoFocus={(e) => {
              if (!canEditDate) e.preventDefault();
            }}
            onFocusOutside={(e) => {
              if (editor.view.dom.contains(e.target as Node)) {
                e.preventDefault();
              }
            }}
          >
            <div className="oa-chip-pop-head">
              <Calendar
                className="size-3.5 shrink-0 opacity-75"
                aria-hidden="true"
              />
              <span>{cleanName}</span>
              {isoDate && <code className="oa-chip-pop-iso">{isoDate}</code>}
            </div>
            {canEditDate ? (
              <div className="oa-chip-date-editor">
                <input
                  type="date"
                  className="oa-chip-date-input"
                  aria-label="Edit date"
                  value={isoDate ?? localIsoDate(0)}
                  onChange={(e) => {
                    if (e.target.value) {
                      updateDate(e.target.value);
                    }
                  }}
                />
                <div className="oa-chip-date-quick">
                  <button
                    type="button"
                    className="oa-chip-btn"
                    onClick={() => {
                      updateDate(localIsoDate(0));
                      setOpen(false);
                    }}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    className="oa-chip-btn"
                    onClick={() => {
                      updateDate(localIsoDate(1));
                      setOpen(false);
                    }}
                  >
                    Tomorrow
                  </button>
                </div>
              </div>
            ) : (
              <div className="oa-chip-pop-copy">
                ISO date <code>{isoDate ?? cleanName}</code>. Serializes as{" "}
                <code>{isoDate ?? cleanName}</code> in <code>get_artifact</code>
                .
              </div>
            )}
          </PopoverContent>
        </Popover>
      </NodeViewWrapper>
    );
  }

  // Agent or Person chip: quiet reference + click-to-ping comment popover (Q4).
  const canPing = ctx.canPing && ctx.canComment && ctx.canMention && !ctx.guest;
  const handlePing = async () => {
    if (!canPing || createThread.isPending) return;
    setPingError(null);
    const mentionText =
      kind === "person" && handle ? `@${handle}` : `@${displayName}`;
    const body = `${mentionText} — pinged from doc`;
    const anchor = anchorForChip(editor, getPos, `@${displayName}`);
    const mentions =
      kind === "agent" && resolvedAgentKey
        ? [{ key: resolvedAgentKey }]
        : undefined;
    const people = kind === "person" && personId ? [personId] : undefined;

    try {
      const created = await createThread.mutateAsync({
        anchor,
        body,
        ...(ctx.version !== undefined && anchor.kind === "text"
          ? { version: ctx.version }
          : {}),
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
        ...(people && people.length > 0 ? { people } : {}),
      });
      setPinged(true);
      ctx.onAskPosted?.(created.id);
      setOpen(false);
    } catch (e) {
      setPingError(errorCopy(e, "comment"));
    }
  };

  if (kind === "agent") {
    return (
      <NodeViewWrapper as="span" className={wrapClass} {...wrapDataProps}>
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setPingError(null);
          }}
          modal={false}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className="oa-chip oa-chip-agent"
              contentEditable={false}
              data-chip-kind="agent"
              data-agent-key={resolvedAgentKey ?? undefined}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (suggestionId) {
                  ctx.onSuggestionClick?.(suggestionId, authorId ?? undefined);
                }
              }}
            >
              {isHostedChip ? (
                <HostedAiMark size="xs" avatar={liveAgent?.avatar} />
              ) : (
                <AppMark
                  product={agentProduct}
                  kind={agentAppKind}
                  name={agentProduct ?? displayName}
                  className="size-3 shrink-0 align-middle"
                />
              )}
              <span>@{displayName}</span>
              <span
                className={`oa-chip-dot ${agentOnline ? "dot-ok" : "dot-muted"}`}
                aria-hidden="true"
              />
            </button>
          </PopoverTrigger>
          <PopoverContent
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="oa-chip-pop"
            data-chip-popover="agent"
            onFocusOutside={(e) => {
              if (editor.view.dom.contains(e.target as Node)) {
                e.preventDefault();
              }
            }}
          >
            <div className="oa-chip-pop-head">
              {isHostedChip ? (
                <HostedAiMark size="xs" avatar={liveAgent?.avatar} />
              ) : (
                <AppMark
                  product={agentProduct}
                  kind={agentAppKind}
                  name={agentProduct ?? displayName}
                  className="size-3.5 shrink-0 align-middle"
                />
              )}
              <span className="oa-chip-pop-name">{displayName}</span>
              <span
                className={`oa-chip-pill ${agentOnline ? "oa-chip-pill-ok" : "oa-chip-pill-muted"}`}
              >
                {agentOnline
                  ? agentMachine
                    ? `Live · ${agentMachine}`
                    : "Live"
                  : "Idle"}
              </span>
            </div>
            <div className="oa-chip-pop-copy">
              {pinged ? (
                <>Pinged @{displayName} in Comments.</>
              ) : (
                <>
                  Quiet reference while drafting. Agents read this chip via{" "}
                  <code>get_artifact</code>.
                </>
              )}
            </div>
            {pingError && (
              <p className="oa-chip-pop-error" role="alert">
                {pingError}
              </p>
            )}
            {canPing && (
              <button
                type="button"
                className="oa-chip-btn oa-chip-btn-accent"
                data-chip-ping=""
                disabled={createThread.isPending}
                onClick={() => void handlePing()}
              >
                {createThread.isPending
                  ? "Pinging…"
                  : pinged
                    ? `Ping @${displayName} again`
                    : `Ping @${displayName} in comment`}
              </button>
            )}
          </PopoverContent>
        </Popover>
      </NodeViewWrapper>
    );
  }

  // Person chip
  return (
    <NodeViewWrapper as="span" className={wrapClass} {...wrapDataProps}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setPingError(null);
        }}
        modal={false}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className="oa-chip oa-chip-person"
            contentEditable={false}
            data-chip-kind="person"
            data-person-id={personId ?? undefined}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (suggestionId) {
                ctx.onSuggestionClick?.(suggestionId, authorId ?? undefined);
              }
            }}
          >
            <span className="oa-chip-av" aria-hidden="true">
              {initialsOf(cleanName)}
            </span>
            <span>@{cleanName}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="oa-chip-pop"
          data-chip-popover="person"
          onFocusOutside={(e) => {
            if (editor.view.dom.contains(e.target as Node)) {
              e.preventDefault();
            }
          }}
        >
          <div className="oa-chip-pop-head">
            <span className="oa-chip-av" aria-hidden="true">
              {initialsOf(cleanName)}
            </span>
            <span className="oa-chip-pop-name">{cleanName}</span>
            {handle && (
              <span className="oa-chip-pill oa-chip-pill-muted">@{handle}</span>
            )}
          </div>
          <div className="oa-chip-pop-copy">
            {pinged
              ? `Pinged @${cleanName} in Comments.`
              : "Quiet reference while drafting. Not notified until you ping them."}
          </div>
          {pingError && (
            <p className="oa-chip-pop-error" role="alert">
              {pingError}
            </p>
          )}
          {canPing && (
            <button
              type="button"
              className="oa-chip-btn oa-chip-btn-accent"
              data-chip-ping=""
              disabled={createThread.isPending}
              onClick={() => void handlePing()}
            >
              {createThread.isPending
                ? "Pinging…"
                : pinged
                  ? `Ping @${cleanName} again`
                  : `Ping @${cleanName} in comment`}
            </button>
          )}
        </PopoverContent>
      </Popover>
    </NodeViewWrapper>
  );
}
