import { PublishResultSchema, R } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api/client";
import { useOnboardingEvents } from "../api/onboardingEvents";

import { toast } from "../layout/toast";
import { ExampleCard } from "./ExampleCard";
import { examplePublishInput } from "./exampleTemplate";
import { FirstRunQuest } from "./FirstRunQuest";
import {
  type ExampleDef,
  INITIAL_QUEST_STATE,
  MIGRATION_PROMPT,
  PROMPTS_BY_ROLE,
  QUEST_STORAGE_KEY,
  type QuestState,
  ROLES,
  type RoleId,
} from "./inspirationData";
import "./inspirationShelf.css";
import { PreviewModal, useExamplePreview } from "./PreviewModal";
import { PromptCard, type PromptClipboard } from "./PromptCard";
import { useExamples } from "./useExamples";

/**
 * Reconcile persisted FirstRunQuest progress when rendering an empty Library:
 * stale completion bits (for example from a deleted artifact or another session
 * in the same browser) must not hide the quest or mark steps done, while an
 * explicit user dismissal is preserved.
 */
function reconcileEmptyLibraryQuest(raw: string | null): {
  quest: QuestState;
  changed: boolean;
} {
  if (!raw) return { quest: { ...INITIAL_QUEST_STATE }, changed: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { quest: { ...INITIAL_QUEST_STATE }, changed: true };
    }
    const stored = parsed as Partial<Record<keyof QuestState, unknown>>;
    const dismissed = stored.dismissed === true;
    const quest: QuestState = {
      connect: false,
      create: false,
      share: false,
      dismissed,
    };
    const changed =
      stored.connect !== false ||
      stored.create !== false ||
      stored.share !== false ||
      stored.dismissed !== dismissed;
    return { quest, changed };
  } catch {
    return { quest: { ...INITIAL_QUEST_STATE }, changed: true };
  }
}

function readQuest(): { quest: QuestState; changed: boolean } {
  try {
    return reconcileEmptyLibraryQuest(localStorage.getItem(QUEST_STORAGE_KEY));
  } catch {
    /* ignore */
  }
  return { quest: { ...INITIAL_QUEST_STATE }, changed: false };
}

function readStoredQuest(): QuestState | null {
  try {
    const raw = localStorage.getItem(QUEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const stored = parsed as Partial<Record<keyof QuestState, unknown>>;
    return {
      connect: stored.connect === true,
      create: stored.create === true,
      share: stored.share === true,
      dismissed: stored.dismissed === true,
    };
  } catch {
    return null;
  }
}

function writeQuest(s: QuestState) {
  try {
    localStorage.setItem(QUEST_STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

export function InspirationShelf({
  agentConnected,
  clipboard,
  onUploadFiles,
}: {
  agentConnected: boolean;
  clipboard: PromptClipboard;
  onUploadFiles?: () => void;
}) {
  const [role, setRole] = useState<RoleId>("all");
  const [{ quest, changed: questNeedsSync }, setQuestState] =
    useState(readQuest);
  const [previewEx, setPreviewEx] = useExamplePreview();
  const track = useOnboardingEvents();
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});
  const migrationId = useId();
  const migrateCopied = clipboard.copied === migrationId;
  const navigate = useNavigate();
  const qc = useQueryClient();

  const questRef = useRef(quest);
  questRef.current = quest;

  useEffect(() => {
    if (questNeedsSync) {
      writeQuest(quest);
    }
  }, [questNeedsSync, quest]);

  const patchQuest = useCallback((patch: Partial<QuestState>) => {
    const persisted = readStoredQuest();
    const base: QuestState = {
      ...questRef.current,
      ...(persisted
        ? {
            connect: questRef.current.connect || persisted.connect,
            create: questRef.current.create || persisted.create,
            share: questRef.current.share || persisted.share,
            dismissed: questRef.current.dismissed || persisted.dismissed,
          }
        : {}),
    };
    const next: QuestState = { ...base, ...patch };
    questRef.current = next;
    writeQuest(next);
    setQuestState({ quest: next, changed: false });
  }, []);

  const examples = useExamples(role);
  const prompts = useMemo(
    () => PROMPTS_BY_ROLE[role] ?? PROMPTS_BY_ROLE.all,
    [role],
  );

  // Connection is per member and can change in another tab. Never use the
  // browser's saved connect bit for either progress or auto-dismissal.
  const questVisible =
    !quest.dismissed && !(agentConnected && quest.create && quest.share);

  const copyToLibrary = useCallback(
    async (ex: ExampleDef) => {
      try {
        const made = await api.send(
          "POST",
          R.artifacts,
          examplePublishInput(ex),
          PublishResultSchema,
        );
        track?.({ event: "onboarding_example_saved" });
        qc.invalidateQueries({ queryKey: ["artifacts"] });
        setCopiedIds((prev) => ({ ...prev, [ex.title]: true }));
        patchQuest({ create: true });
        toast({
          title: `"${ex.title}" added to your Library`,
          tone: "success",
        });
        navigate({ to: "/a/$id", params: { id: made.id } });
      } catch (e) {
        toast({
          title: "Couldn't create artifact.",
          description: e instanceof Error ? e.message : undefined,
          tone: "danger",
        });
      }
    },
    [track, navigate, qc, patchQuest],
  );

  return (
    <div className="insp-shelf" data-testid="inspiration-shelf">
      {/* First-Run Quest (DoR AQkeqV6bhh1EEmKU: top of empty Library shelf) */}
      {questVisible && (
        <FirstRunQuest
          quest={{ ...quest, connect: agentConnected }}
          onDismiss={() => patchQuest({ dismissed: true })}
          onCopyExample={() => {
            const first = examples[0];
            if (first) void copyToLibrary(first);
          }}
        />
      )}

      {/* Role pills + examples */}
      <section
        style={{ display: "flex", flexDirection: "column", gap: 12 }}
        aria-label="Interactive Examples"
      >
        <div className="shelf-head">
          <div>
            <h2 className="shelf-title">See what Open Artifacts can do</h2>
            <p className="shelf-sub">
              Preview live interactive examples or copy any template into your
              Library with 1 click.
            </p>
          </div>
          <fieldset className="role-pills" aria-label="Filter by role">
            {ROLES.map((r) => (
              <button
                key={r.id}
                type="button"
                className="role-pill"
                aria-pressed={role === r.id}
                onClick={() => setRole(r.id)}
              >
                {r.label}
              </button>
            ))}
          </fieldset>
        </div>
        <div className="ex-grid">
          {examples.map((ex) => (
            <ExampleCard
              key={ex.id}
              example={ex}
              copied={!!copiedIds[ex.title]}
              onPreview={setPreviewEx}
              onCopy={() => void copyToLibrary(ex)}
            />
          ))}
        </div>
      </section>

      {/* Copy prompts */}
      <section className="cp-section" aria-label="Copy prompts">
        <div className="cp-head">
          <h3 className="cp-head-title">Try asking your AI...</h3>
          <span className="cp-agnostic">Model-agnostic</span>
        </div>
        <div className="cp-grid">
          {prompts.map((p) => (
            <PromptCard key={p.title} prompt={p} clipboard={clipboard} />
          ))}
        </div>
      </section>

      {/* Activation strip */}
      <div className="act-grid">
        <div className="act-card">
          <div className="act-head">
            <span className="act-ico">
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ color: "var(--oa-accent-fg)" }}
                aria-hidden="true"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </span>
            <div>
              <div style={{ fontSize: 14, fontWeight: 650 }}>
                Already built things in Claude?
              </div>
              <div style={{ fontSize: 12, color: "var(--oa-text-2)" }}>
                Bring any Claude Artifact into Open Artifacts in ~30 seconds
                with styles, charts, and interactivity intact.
              </div>
            </div>
          </div>
          <blockquote className="prompt-quote">
            &ldquo;{MIGRATION_PROMPT}&rdquo;
          </blockquote>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginTop: "auto",
            }}
          >
            <span style={{ fontSize: 11.5, color: "var(--oa-text-muted)" }}>
              Works in Claude Desktop, Claude.ai web connector, or Cowork
            </span>
            <button
              id={migrationId}
              type="button"
              className={`btn sm${migrateCopied ? "" : " accent"}`}
              onClick={(event) =>
                clipboard.copy(
                  event.currentTarget,
                  MIGRATION_PROMPT,
                  "Migration prompt copied",
                )
              }
            >
              {migrateCopied ? "Copied!" : "Copy migration prompt"}
            </button>
          </div>
        </div>
        <div className="act-card">
          <div className="act-head">
            <span className="act-ico">
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ color: "var(--oa-accent-fg)" }}
                aria-hidden="true"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </span>
            <div>
              <div style={{ fontSize: 14, fontWeight: 650 }}>
                Drop any file for an instant link
              </div>
              <div style={{ fontSize: 12, color: "var(--oa-text-2)" }}>
                No AI setup needed yet. Drop a file to get a private,
                commentable page you can share with a link.
              </div>
            </div>
          </div>
          <button
            type="button"
            className="drop-zone-hint"
            onClick={onUploadFiles}
          >
            Drop files here or click to upload
          </button>
        </div>
      </div>

      {/* Contrast strip */}
      <div className="contrast-strip">
        <strong>What happens after AI builds something:</strong>
        <span className="c-item">
          <span className="c-dot" />
          Permanent link
        </span>
        <span className="c-item">
          <span className="c-dot" />
          Version history (v1 &rarr; v2)
        </span>
        <span className="c-item">
          <span className="c-dot" />
          Highlight to comment
        </span>
        <span className="c-item">
          <span className="c-dot" />
          Works with any AI app
        </span>
      </div>

      {/* Preview modal */}
      {previewEx && (
        <PreviewModal
          example={previewEx}
          examples={examples}
          copied={!!copiedIds[previewEx.title]}
          onSelect={setPreviewEx}
          onCopy={() => void copyToLibrary(previewEx)}
          onClose={() => setPreviewEx(null)}
        />
      )}
    </div>
  );
}

export type { ExampleDef } from "./inspirationData";
