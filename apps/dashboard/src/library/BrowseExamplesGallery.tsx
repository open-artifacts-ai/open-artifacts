import { PublishResultSchema, R } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";

import { toast } from "../layout/toast";
import { ExampleCard } from "./ExampleCard";
import {
  EXAMPLES_BY_ROLE,
  type ExampleDef,
  PROMPTS_BY_ROLE,
  ROLES,
  type RoleId,
} from "./inspirationData";
import "./inspirationShelf.css";
import { PreviewModal } from "./PreviewModal";
import { PromptCard } from "./PromptCard";

export function BrowseExamplesGallery({ onClose }: { onClose: () => void }) {
  const [role, setRole] = useState<RoleId>("all");
  const [previewEx, setPreviewEx] = useState<ExampleDef | null>(null);
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});
  const overlayRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const examples = useMemo(
    () => EXAMPLES_BY_ROLE[role] ?? EXAMPLES_BY_ROLE.all,
    [role],
  );
  const prompts = useMemo(
    () => PROMPTS_BY_ROLE[role] ?? PROMPTS_BY_ROLE.all,
    [role],
  );

  useEffect(() => {
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !previewEx) onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [onClose, previewEx]);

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
        toast({
          title: `"${ex.title}" added to your Library`,
          tone: "success",
        });
        onClose();
        navigate({ to: "/a/$id", params: { id: made.id } });
      } catch (e) {
        toast({
          title: "Couldn't create artifact.",
          description: e instanceof Error ? e.message : undefined,
          tone: "danger",
        });
      }
    },
    [navigate, onClose, qc],
  );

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

  return (
    <>
      <div
        className="gallery-overlay"
        ref={overlayRef}
        role="dialog"
        aria-modal="true"
        aria-label="Browse examples"
        data-testid="browse-examples-gallery"
        onClick={(e) => {
          if (e.target === overlayRef.current) onClose();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <div className="gallery-sheet">
          <div className="gallery-header">
            <h2 className="shelf-title">Browse examples</h2>
            <button
              type="button"
              className="btn sm icon-only"
              aria-label="Close"
              onClick={onClose}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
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

          <section className="cp-section">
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
        </div>
      </div>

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
    </>
  );
}
