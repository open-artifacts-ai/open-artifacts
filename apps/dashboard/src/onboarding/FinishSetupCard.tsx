import { HOSTED_AI_AGENT_HANDLE } from "@oa/shared";
import { useState } from "react";
import { HostedAiMark } from "../ai/HostedAiBits";
import {
  DEFAULT_ASSISTANT_IDENTITY,
  useEffectiveAssistantIdentity,
} from "../api/assistantIdentity";
import {
  useOnboardingWizard,
  usePatchOnboardingWizard,
} from "../api/onboardingWizard";
import { AppLink } from "../library/AppLink";
import { isEmbeddedDesktopApp } from "../library/desktopPlatform";
import {
  canReadMemoryProposals,
  flattenPendingProposals,
  useMemoryProposals,
} from "../memory-import/api";
import "./onboardingWizard.css";

const CHECKLIST_DISMISSED_KEY = (userId: string) =>
  `oa.onboarding.wizard.finish-setup-dismissed.${userId}`;

function readDismissed(userId: string | undefined): boolean {
  if (!userId) return false;
  try {
    return localStorage.getItem(CHECKLIST_DISMISSED_KEY(userId)) === "1";
  } catch {
    return false;
  }
}

function writeDismissed(userId: string | undefined): void {
  if (!userId) return;
  try {
    localStorage.setItem(CHECKLIST_DISMISSED_KEY(userId), "1");
  } catch {
    // Ignore storage errors
  }
}

/**
 * Post-onboarding "Finish setup" checklist and background memory proposals
 * toast in the Library (DoR ym57BifJ9t6VBs4M v3). Only rendered when
 * `onboarding.wizard_v1` is ON and the user is past the active wizard.
 */
export function FinishSetupBanner() {
  const { eligible, me, query } = useOnboardingWizard(true);
  const patchMut = usePatchOnboardingWizard(me?.user.id);
  const effectiveAsst =
    useEffectiveAssistantIdentity(eligible) ?? DEFAULT_ASSISTANT_IDENTITY;
  const isDesktop = isEmbeddedDesktopApp();

  const proposalsAllowed = eligible && canReadMemoryProposals(me ?? null);
  const proposalsQ = useMemoryProposals(proposalsAllowed);
  const pendingProposals = flattenPendingProposals(proposalsQ.data);

  const [toastDismissed, setToastDismissed] = useState(false);
  const [checklistDismissed, setChecklistDismissed] = useState(() =>
    readDismissed(me?.user.id),
  );

  const wizard = query.data;
  if (!eligible || !wizard || wizard.shouldShow) return null;

  const showToast = pendingProposals.length > 0 && !toastDismissed;
  const items = wizard.finishSetup;
  const doneCount = items.filter((it) => it.done).length;
  const allDone = items.length > 0 && doneCount === items.length;
  const showChecklist = !checklistDismissed && !allDone && items.length > 0;

  if (!showToast && !showChecklist) return null;

  const handleLabel = effectiveAsst.displayHandle || HOSTED_AI_AGENT_HANDLE;
  const pct =
    items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0;

  const handleDismissChecklist = () => {
    setChecklistDismissed(true);
    writeDismissed(me?.user.id);
  };

  const handleReopenStep5 = () => {
    void patchMut.mutateAsync({
      currentStep: 5,
      dismissed: false,
      completed: false,
    });
  };

  return (
    <div className="oa-finish-stack" data-finish-setup-stack="">
      {showToast && (
        <div
          className="oa-finish-mem-toast"
          role="status"
          data-memory-proposals-toast=""
        >
          <div className="oa-finish-mem-l">
            <HostedAiMark size="36" avatar={effectiveAsst.avatar} />
            <div>
              <div className="oa-finish-mem-title">
                {pendingProposals.length}{" "}
                {pendingProposals.length === 1
                  ? "memory proposal"
                  : "memory proposals"}{" "}
                ready to review
              </div>
              <div className="oa-finish-mem-sub">
                {isDesktop
                  ? "Drafted quietly in the background from your connected local apps."
                  : "Review and approve drafted memories before they save."}
              </div>
            </div>
          </div>
          <div className="oa-finish-mem-r">
            <AppLink
              href="/memory/review"
              className="oa-wiz-btn oa-wiz-btn-primary oa-wiz-btn-sm"
            >
              Review proposals
            </AppLink>
            <button
              type="button"
              className="oa-finish-dismiss"
              aria-label="Dismiss memory proposals notification"
              onClick={() => setToastDismissed(true)}
            >
              ×
            </button>
          </div>
        </div>
      )}

      {showChecklist && (
        <section
          className="oa-finish-card"
          aria-label="Finish setup"
          data-finish-setup-card=""
        >
          <div className="oa-finish-head">
            <div>
              <h2 className="oa-finish-title">Finish setup</h2>
              <p className="oa-finish-sub">
                Pick up any steps you skipped. Dismiss whenever you are ready.
              </p>
            </div>
            <button
              type="button"
              className="oa-finish-dismiss"
              aria-label="Dismiss checklist"
              onClick={handleDismissChecklist}
            >
              ×
            </button>
          </div>

          <div className="oa-finish-progress">
            <div className="oa-finish-bar-bg">
              <div
                className="oa-finish-bar-fill"
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="oa-finish-count">
              {doneCount} of {items.length} done
            </span>
          </div>

          <div className="oa-finish-items">
            {items.map((item) => {
              let title = "";
              let right: React.ReactNode = null;

              if (item.id === "personalize_assistant") {
                title = `Personalize ${handleLabel}`;
                right = item.done ? (
                  <span className="oa-finish-item-badge">Done</span>
                ) : (
                  <AppLink
                    href="/settings/agents"
                    className="oa-finish-item-action"
                  >
                    Open Settings →
                  </AppLink>
                );
              } else if (item.id === "connect_ai_apps") {
                title = "Connect AI apps";
                right = item.done ? (
                  <span className="oa-finish-item-badge">Done</span>
                ) : isDesktop ? (
                  <button
                    type="button"
                    className="oa-finish-item-action"
                    onClick={() => {
                      const bridge = window.oaDesktop as
                        | { openAgentsPanel?: () => Promise<void> }
                        | undefined;
                      void bridge?.openAgentsPanel?.().catch(() => {});
                    }}
                  >
                    Detect apps →
                  </button>
                ) : (
                  <AppLink
                    href="/settings/connections"
                    className="oa-finish-item-action"
                  >
                    Connect apps →
                  </AppLink>
                );
              } else if (item.id === "import_memory") {
                title = "Import memory";
                right = item.done ? (
                  <span className="oa-finish-item-badge">
                    {wizard.bgMemoryOptIn && pendingProposals.length > 0
                      ? "Background scan ready"
                      : "Done"}
                  </span>
                ) : (
                  <AppLink
                    href="/memory/import"
                    className="oa-finish-item-action"
                  >
                    Go to /memory/import →
                  </AppLink>
                );
              } else {
                title = "Publish first artifact";
                right = item.done ? (
                  <span className="oa-finish-item-badge">Done</span>
                ) : (
                  <button
                    type="button"
                    className="oa-finish-item-action"
                    disabled={patchMut.isPending}
                    onClick={handleReopenStep5}
                  >
                    Choose a starter →
                  </button>
                );
              }

              return (
                <div
                  key={item.id}
                  className={`oa-finish-item${item.done ? " done" : ""}`}
                  data-finish-item={item.id}
                >
                  <div className="oa-finish-item-l">
                    <span className="oa-finish-check" aria-hidden="true">
                      ✓
                    </span>
                    <span className="oa-finish-item-title">{title}</span>
                  </div>
                  {right}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
