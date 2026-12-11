import { PublishResultSchema, R } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import { api } from "../api/client";

import { toast } from "../layout/toast";
import { copyText } from "../settings/ui";
import { ExampleCard } from "./ExampleCard";
import { FirstRunQuest } from "./FirstRunQuest";
import {
  EXAMPLES_BY_ROLE,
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
import { PreviewModal } from "./PreviewModal";
import { PromptCard } from "./PromptCard";

function readQuest(): QuestState {
  try {
    const raw = localStorage.getItem(QUEST_STORAGE_KEY);
    if (raw) return { ...INITIAL_QUEST_STATE, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { ...INITIAL_QUEST_STATE };
}

function writeQuest(s: QuestState) {
  try {
    localStorage.setItem(QUEST_STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

function ThumbIcon({ type }: { type: string }) {
  const labels: Record<string, [string, string]> = {
    checklist: ["☑", "Interactive checklist"],
    doc: ["📝", "Collaborative doc"],
    slides: ["📊", "Slide deck"],
    calc: ["🧮", "Calculator app"],
  };
  const [emoji, label] = labels[type] ?? ["📄", "Template"];
  return (
    <div className="ex-thumb-inner">
      <span className="ex-thumb-label" aria-hidden="true">
        {emoji}
      </span>
      <span>{label}</span>
    </div>
  );
}

export function InspirationShelf({
  onUploadFiles,
}: {
  onUploadFiles?: () => void;
}) {
  const [role, setRole] = useState<RoleId>("all");
  const [quest, setQuestRaw] = useState(readQuest);
  const [previewEx, setPreviewEx] = useState<ExampleDef | null>(null);
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});
  const [migrateCopied, setMigrateCopied] = useState(false);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const setQuest = useCallback((next: QuestState) => {
    setQuestRaw(next);
    writeQuest(next);
  }, []);

  const examples = useMemo(
    () => EXAMPLES_BY_ROLE[role] ?? EXAMPLES_BY_ROLE.all,
    [role],
  );
  const prompts = useMemo(
    () => PROMPTS_BY_ROLE[role] ?? PROMPTS_BY_ROLE.all,
    [role],
  );

  const doneCount = [quest.connect, quest.create, quest.share].filter(
    Boolean,
  ).length;
  const questVisible = !quest.dismissed && doneCount < 3;

  const copyToLibrary = useCallback(
    async (ex: ExampleDef) => {
      try {
        const made = await api.send(
          "POST",
          R.artifacts,
          {
            format: "html",
            title: ex.title,
            content: `<h1>${ex.title}</h1><p>${ex.desc}</p><p><em>This is an interactive example template from Open Artifacts. Edit it to make it yours.</em></p>`,
          },
          PublishResultSchema,
        );
        qc.invalidateQueries({ queryKey: ["artifacts"] });
        setCopiedIds((prev) => ({ ...prev, [ex.id]: true }));
        if (!quest.create) {
          setQuest({ ...quest, create: true });
        }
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
    [navigate, qc, quest, setQuest],
  );

  return (
    <div className="insp-shelf" data-testid="inspiration-shelf">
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
              copied={!!copiedIds[ex.id]}
              onPreview={() => setPreviewEx(ex)}
              onCopy={() => void copyToLibrary(ex)}
              thumb={<ThumbIcon type={ex.thumb} />}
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
            <PromptCard key={p.title} prompt={p} />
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
              type="button"
              className={`btn sm${migrateCopied ? "" : " accent"}`}
              onClick={() => {
                copyText(MIGRATION_PROMPT, "Migration prompt copied");
                setMigrateCopied(true);
              }}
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

      {/* First-Run Quest */}
      {questVisible && (
        <FirstRunQuest
          quest={quest}
          onDismiss={() => setQuest({ ...quest, dismissed: true })}
          onCopyExample={() => {
            const first = examples[0];
            if (first) void copyToLibrary(first);
          }}
        />
      )}

      {/* Preview modal */}
      {previewEx && (
        <PreviewModal
          example={previewEx}
          examples={examples}
          copied={!!copiedIds[previewEx.id]}
          onSelect={setPreviewEx}
          onCopy={() => void copyToLibrary(previewEx)}
          onClose={() => setPreviewEx(null)}
        />
      )}
    </div>
  );
}

export type { ExampleDef } from "./inspirationData";
