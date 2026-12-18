import { useChecklistEvents } from "../api/onboardingEvents";
import { AppLink } from "./AppLink";
import type { QuestState } from "./inspirationData";

function StepNum({
  n,
  done,
  current,
}: {
  n: number;
  done: boolean;
  current: boolean;
}) {
  const cls = done ? "q-num done" : current ? "q-num cur" : "q-num";
  return (
    <span className={cls} aria-hidden="true">
      {done ? (
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <title>Done</title>
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        n
      )}
    </span>
  );
}

export function FirstRunQuest({
  quest,
  onDismiss,
  onCopyExample,
}: {
  quest: QuestState;
  onDismiss: () => void;
  onCopyExample: () => void;
}) {
  const doneCount = [quest.connect, quest.create, quest.share].filter(
    Boolean,
  ).length;
  const allDone = doneCount === 3;
  const track = useChecklistEvents(
    !quest.connect
      ? "agent"
      : !quest.create
        ? "artifact"
        : !quest.share
          ? "comment"
          : undefined,
  );

  return (
    <section
      className="quest-card"
      aria-label="Quick start"
      data-testid="first-run-quest"
    >
      <div className="quest-header">
        <h3 className="quest-title">Quick start</h3>
        <span className={`quest-pill ${allDone ? "done" : "active"}`}>
          {doneCount} of 3
        </span>
        <div className="quest-progress">
          <div
            className={`quest-progress-fill${allDone ? " complete" : ""}`}
            style={{ width: `${(doneCount / 3) * 100}%` }}
          />
        </div>
        <span className="quest-hint">
          Optional &middot; auto-hides once complete
        </span>
        <button
          type="button"
          className="btn xs ghost"
          style={{ marginLeft: "auto" }}
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>

      {allDone ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 8,
            padding: "12px 0",
            textAlign: "center",
          }}
        >
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "var(--oa-success)",
            }}
          >
            You are all set up
          </div>
          <div style={{ fontSize: 12, color: "var(--oa-text-muted)" }}>
            Browse examples anytime via + New
          </div>
          <button type="button" className="btn sm" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      ) : (
        <div className="quest-steps">
          {/* Step 1: Connect */}
          <div className="quest-step">
            <StepNum n={1} done={quest.connect} current={!quest.connect} />
            <div className={`q-step-title${quest.connect ? " done" : ""}`}>
              Connect your AI app
            </div>
            <div className="q-step-desc">
              {quest.connect
                ? "Your AI app is connected."
                : "Claude, ChatGPT, Gemini, or any MCP-compatible app."}
            </div>
            {!quest.connect && (
              <div className="q-step-foot">
                <AppLink href="/settings/connections" className="btn xs accent">
                  Set up connection
                </AppLink>
              </div>
            )}
          </div>

          {/* Step 2: Create */}
          <div className="quest-step">
            <StepNum
              n={2}
              done={quest.create}
              current={quest.connect && !quest.create}
            />
            <div className={`q-step-title${quest.create ? " done" : ""}`}>
              Bring or create your first artifact
            </div>
            <div className="q-step-desc">
              Copy an example below or ask your AI to publish something.
            </div>
            {!quest.create && (
              <div className="q-step-foot">
                <button
                  type="button"
                  className="btn xs accent"
                  onClick={onCopyExample}
                >
                  Copy an example
                </button>
              </div>
            )}
          </div>

          {/* Step 3: Share */}
          <div
            className="quest-step"
            onClickCapture={
              !quest.share && track
                ? () =>
                    track({ event: "onboarding_first_comment_nudge_clicked" })
                : undefined
            }
          >
            <StepNum
              n={3}
              done={quest.share}
              current={quest.connect && quest.create && !quest.share}
            />
            <div className={`q-step-title${quest.share ? " done" : ""}`}>
              Share a link or highlight to comment
            </div>
            <div className="q-step-desc">
              Share any artifact link with a teammate or try highlighting text
              to comment.
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
