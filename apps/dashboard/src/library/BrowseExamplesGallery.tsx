import { PublishResultSchema, R } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import { useOnboardingEvents } from "../api/onboardingEvents";

import { toast } from "../layout/toast";
import { ExampleCard } from "./ExampleCard";
import { examplePublishInput } from "./exampleTemplate";
import {
  type ExampleDef,
  PROMPTS_BY_ROLE,
  ROLES,
  type RoleId,
} from "./inspirationData";
import "./inspirationShelf.css";
import { PreviewModal, useExamplePreview } from "./PreviewModal";
import { PromptCard, type PromptClipboard } from "./PromptCard";
import { useExamples } from "./useExamples";

export function BrowseExamplesGallery({
  clipboard,
  onClose,
}: {
  clipboard: PromptClipboard;
  onClose: () => void;
}) {
  const [role, setRole] = useState<RoleId>("all");
  const [previewEx, setPreviewEx] = useExamplePreview();
  const track = useOnboardingEvents();
  const [copiedIds, setCopiedIds] = useState<Record<string, boolean>>({});
  const overlayRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const qc = useQueryClient();

  const examples = useExamples(role);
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
          examplePublishInput(ex),
          PublishResultSchema,
        );
        track?.({ event: "onboarding_example_saved" });
        qc.invalidateQueries({ queryKey: ["artifacts"] });
        setCopiedIds((prev) => ({ ...prev, [ex.title]: true }));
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
    [track, navigate, onClose, qc],
  );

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
                copied={!!copiedIds[ex.title]}
                onPreview={() => setPreviewEx(ex)}
                onCopy={() => void copyToLibrary(ex)}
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
                <PromptCard key={p.title} prompt={p} clipboard={clipboard} />
              ))}
            </div>
          </section>
        </div>
      </div>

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
    </>
  );
}
