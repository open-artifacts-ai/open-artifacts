// #2632 (member onboarding, slice 1) + Visual Onboarding Instructions v3 (yjckoAdbUV3WXQaU):
// the Library card for a member (not the owner, not a guest), with realistic
// Claude Desktop </> chrome, plain-English web/mobile chat copy, and a copyable
// first prompt in Step 2 so web/mobile chat users never stall at 1 of 4.
import { type SetupStep, setupAskHint, setupSteps } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import {
  BUS_LINE,
  COMMENT_STEP,
  mySteps,
  onByStep,
  useOwnerName,
  withLocal,
} from "../api/myOnboarding";
import { useChecklistEvents } from "../api/onboardingEvents";
import {
  BUS_POLL_MS,
  qk,
  useOnboarding,
  useSetOnboarding,
} from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { setupPrompt } from "../settings/AgentSetupCard";
import {
  ClaudeDesktopMiniStrip,
  CONNECTOR_DOCS_URL,
  CopyBox,
  FIRST_CHAT_PROMPT,
} from "../settings/VisualOnboarding";
import {
  DesktopBrowserFallback,
  DesktopHeroCard,
  useDesktopDownloadTarget,
} from "./DesktopFirstOnboarding";
import { Step, Waiting } from "./steps";
import { useFirstPageRefresh } from "./useFirstPageRefresh";

/** The design's words for a member's steps. */
export const MEMBER_STEPS = {
  connect: "Connect your agent",
  connectHint:
    "In Claude Desktop, click </> (Code) at top-left, pick any folder, and paste:",
  name: "Name your agent",
  nameHint:
    "Your agent will suggest a name. It's what you'll type after @ in comments.",
  publish: "Publish your first artifact",
  publishHint:
    "Claude Desktop's </> mode publishes a starter page during setup, or ask Claude web / ChatGPT to publish one.",
  publishChatHint:
    "Web and mobile chats do not publish automatically when you connect. Paste this into any chat to publish your first page:",
  mention: "Mention your agent",
  mentionHint:
    "Open your first page, type @ in a comment and pick your agent. It replies in the thread.",
  ask: "Answer your agent's ask",
  askHint: setupAskHint(),
  connectorIntro:
    "Using Claude on the web / mobile or ChatGPT? Open Settings → Connectors, add Open Artifacts with this address:",
  connectorNote:
    "After signing in, paste the starter prompt above into any chat. Regular chats do not auto-reply to @comments.",
  connectorHelp: "Step-by-step guide",
  stalled:
    'No reply yet. Your agent may not be listening. Ask it: "Check the bus."',
} as const;

export const CONNECTOR_DOCS = CONNECTOR_DOCS_URL;

/** Step 1's web/mobile chat path: Claude (Web / Mobile Chat) + ChatGPT instructions, /mcp URL, and copyable first prompt. */
export function ConnectorBlock({ id, url }: { id?: string; url: string }) {
  return (
    <div id={id} data-connector="" className="vo-app-panel text-left">
      <ol>
        <li>
          In <strong>Claude (Web / Mobile Chat)</strong>, open{" "}
          <strong>Settings → Connectors → Add custom connector</strong>. In{" "}
          <strong>ChatGPT</strong>, open{" "}
          <strong>
            Settings → Apps &amp; Connectors → Add custom connector
          </strong>{" "}
          (OAuth).
        </li>
        <li>
          Name it <strong>Open Artifacts</strong>, paste the address below,
          click <strong>Connect</strong>, and sign in:
        </li>
      </ol>
      <CopyBox
        value={url}
        fieldLabel="Connector address"
        buttonText="Copy URL"
        buttonLabel="Copy connector address"
      />
      <ol start={3}>
        <li>
          Then paste this first message in any chat to create your first page:
        </li>
      </ol>
      <CopyBox
        value={FIRST_CHAT_PROMPT}
        fieldLabel="First chat prompt"
        buttonText="Copy prompt"
        prompt
        buttonLabel="Copy first prompt"
      />
      <p className="vo-note-line">
        {MEMBER_STEPS.connectorNote}{" "}
        <a
          href={CONNECTOR_DOCS}
          target="_blank"
          rel="noopener"
          className="text-[var(--oa-accent-fg)] underline"
        >
          {MEMBER_STEPS.connectorHelp}
        </a>
      </p>
    </div>
  );
}

/** Surface 2 (mock-member-getstarted): compact dark </> strip with "Using Claude web / ChatGPT?" toggle + copy box. */
function MemberConnectStep({
  setupLine,
  mcpUrl,
}: {
  setupLine: string;
  mcpUrl: string;
}) {
  const [showWebChat, setShowWebChat] = useState(false);
  const panelId = useId();
  return (
    <div className="grid min-w-0 gap-2" data-member-connect="">
      <ClaudeDesktopMiniStrip
        text={
          <>
            In Claude Desktop, click <strong>&lt;/&gt; (Code)</strong> at
            top-left, pick any folder, and paste:
          </>
        }
        trailing={
          <button
            type="button"
            className="vo-pill vo-pill-acc vo-pill-btn"
            aria-expanded={showWebChat}
            aria-controls={panelId}
            onClick={() => setShowWebChat((v) => !v)}
          >
            Using Claude web / ChatGPT?
          </button>
        }
      />
      {showWebChat ? (
        <ConnectorBlock id={panelId} url={mcpUrl} />
      ) : (
        <CopyBox
          value={setupLine}
          fieldLabel="Setup prompt"
          buttonText="Copy"
          prompt
          buttonLabel="Copy setup prompt"
        />
      )}
    </div>
  );
}

const CARD = "rounded-lg border border-border bg-card p-[var(--oa-space-4)]";

/**
 * The card's slot while R.onboarding loads: the card's own frame and rows,
 * unseen, sized for the common case, a new member whose agent isn't
 * connected yet (step 1 open with the picker and Copy). Their card takes the
 * slot without a jump; a connected member's card is shorter and only closes
 * the gap.
 */
function CardSlot({ connectorUrl }: { connectorUrl: string }) {
  const rows: [string, string][] = [
    [MEMBER_STEPS.name, MEMBER_STEPS.nameHint],
    [MEMBER_STEPS.publish, MEMBER_STEPS.publishHint],
    [MEMBER_STEPS.mention, MEMBER_STEPS.mentionHint],
    [MEMBER_STEPS.ask, MEMBER_STEPS.askHint],
  ];
  return (
    <div data-member-slot="" aria-hidden className={`${CARD} animate-pulse`}>
      <div className="invisible">
        <div className="mb-[var(--oa-space-2)] flex items-baseline gap-[var(--oa-space-2)]">
          <span className="m-0 text-[length:var(--oa-text-md)] font-semibold">
            Get started
          </span>
          <span className="ml-auto h-6 text-[length:var(--oa-text-xs)]">
            Hide
          </span>
        </div>
        <ol className="m-0 list-none p-0">
          <Step n={1} state="cur" title={MEMBER_STEPS.connect}>
            <MemberConnectStep
              setupLine={setupPrompt()}
              mcpUrl={connectorUrl}
            />
            <Waiting>Waiting for your agent…</Waiting>
          </Step>
          {rows.map(([t, h], i) => (
            <Step key={t} n={i + 2} state="todo" title={t}>
              <p className="m-0">{h}</p>
            </Step>
          ))}
        </ol>
      </div>
    </div>
  );
}

// "No card" for this person, remembered across loads: set once their card is
// seen hidden or finished, cleared if R.onboarding later says it's open. A
// load with it set holds no slot, so nothing blank flashes before the answer.
const NO_CARD = (userId: string) => `oa.onboarding.no-card.${userId}`;
export const noCardKnown = (userId: string | undefined) => {
  if (!userId) return false;
  try {
    return localStorage.getItem(NO_CARD(userId)) === "1";
  } catch {
    return false;
  }
};
export const rememberNoCard = (userId: string, gone: boolean) => {
  try {
    if (gone) localStorage.setItem(NO_CARD(userId), "1");
    else localStorage.removeItem(NO_CARD(userId));
  } catch {
    // Storage off: the slot shows while loading, as before.
  }
};

/** A member: anyone signed in who is neither the owner nor a guest. */
export const isMember = (role: string | undefined) =>
  role === "member" || role === "admin";

export function MemberGetStarted() {
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const member = isMember(me?.user.role);
  const desktopFirst = useFlag("onboarding.desktop_first");
  const desktopTarget = useDesktopDownloadTarget(desktopFirst);
  const onboarding = useOnboarding(member);
  const userId = me?.user.id;
  const setOnboarding = useSetOnboarding(userId ? { userId } : undefined);
  // A refused save (today's server) still holds for this session.
  const merged = withLocal(onboarding.data, userId);
  const s = mySteps(merged);
  const on = onByStep(s);
  // The one count (packages/shared setupSteps): card, Welcome and Members agree.
  // #2890: chat-only (never connected the bus), three steps: no name, no mention.
  const sum = setupSteps(merged);
  const all = sum.stalled === undefined;
  // Nothing shows until the server has said the card is still open.
  const live = member && onboarding.isSuccess && !s.hidden && !s.completed;
  useFirstPageRefresh(live, s.published);

  // Remember whether this person has a card, for the next load's slot.
  const gone = s.hidden || s.completed || all;
  const answered = member && onboarding.isSuccess;
  useEffect(() => {
    if (answered && userId) rememberNoCard(userId, gone);
  }, [answered, userId, gone]);

  // Five of five: the server keeps that, so the card stays gone. Never saved
  // while the bus was never connected (#2890): 3 of 3 can come before oa-bus
  // first connects, and a saved `completed` would hide Name and Mention for good.
  const { mutate: save } = setOnboarding;
  useEffect(() => {
    if (live && all && s.bus) save({ completed: true });
  }, [live, all, s.bus, save]);

  // Steps happen elsewhere (an agent, another tab): re-read until done.
  const qc = useQueryClient();
  useEffect(() => {
    if (!live || (all && s.bus)) return;
    const t = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void qc.invalidateQueries({ queryKey: qk.onboarding });
    }, BUS_POLL_MS);
    return () => clearInterval(t);
  }, [live, all, s.bus, qc]);

  const track = useChecklistEvents(
    live && me?.instance.mcpUrl ? sum.stalled : undefined,
  );
  // While R.onboarding loads, the card's slot is held (the results render at
  // once, below it), so the card never pushes them down when it arrives. A
  // failed fetch, a hidden or finished card: no slot.
  if (
    member &&
    me?.instance.mcpUrl &&
    onboarding.isPending &&
    !noCardKnown(userId)
  )
    return <CardSlot connectorUrl={me.instance.mcpUrl} />;
  if (!live || all || !me?.instance.mcpUrl) return null;

  // Per person (#2632): hidden isn't done, so `completed` stays as it is.
  const hide = () => save({ dismissed: true });
  const o = onboarding.data;
  const nm = o?.agentName || "your agent";
  const { done: count, total, stalled } = sum;
  const st = (k: SetupStep) =>
    on[k] ? "done" : stalled === k ? "cur" : "todo";
  const no = (k: SetupStep) => sum.steps.indexOf(k) + 1;

  const card = (
    <section aria-labelledby="oa-get-started-h" data-member="" className={CARD}>
      <div className="mb-[var(--oa-space-2)] flex items-baseline gap-[var(--oa-space-2)]">
        <h2
          id="oa-get-started-h"
          className="m-0 text-[length:var(--oa-text-md)] font-semibold"
        >
          Get started
        </h2>
        <span className="text-[length:var(--oa-text-xs)] text-muted-foreground">
          {count} of {total}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-6 px-1 text-[length:var(--oa-text-xs)] text-muted-foreground"
          onClick={hide}
        >
          Hide
        </Button>
      </div>
      <ol className="m-0 list-none p-0">
        <Step n={no("agent")} state={st("agent")} title={MEMBER_STEPS.connect}>
          {s.connected ? (
            <p className="m-0">
              {s.bus
                ? "Agent connected"
                : "Connected via Claude (web / mobile) or ChatGPT."}
            </p>
          ) : (
            <>
              <MemberConnectStep
                setupLine={setupPrompt()}
                mcpUrl={me.instance.mcpUrl}
              />
              <Waiting>Waiting for your agent…</Waiting>
            </>
          )}
        </Step>
        {s.bus && (
          <Step n={no("named")} state={st("named")} title={MEMBER_STEPS.name}>
            <p className="m-0">
              {s.named ? `Named: ${nm}` : MEMBER_STEPS.nameHint}
            </p>
          </Step>
        )}
        <Step
          n={no("artifact")}
          state={st("artifact")}
          title={MEMBER_STEPS.publish}
        >
          {s.published ? (
            <p className="m-0 min-w-0 [overflow-wrap:anywhere]">
              Published: {o?.firstArtifact?.title ?? "your first artifact"}
            </p>
          ) : s.connected && !s.bus ? (
            <>
              <p className="m-0">{MEMBER_STEPS.publishChatHint}</p>
              <CopyBox
                value={FIRST_CHAT_PROMPT}
                fieldLabel="First chat prompt"
                buttonText="Copy prompt"
                prompt
                buttonLabel="Copy first prompt"
              />
            </>
          ) : (
            <p className="m-0">{MEMBER_STEPS.publishHint}</p>
          )}
        </Step>
        {s.comment && (
          <Step
            n={no("comment")}
            state={st("comment")}
            title={COMMENT_STEP.title}
          >
            <p
              className="m-0"
              onClickCapture={
                track && !o?.firstComment
                  ? () =>
                      track({ event: "onboarding_first_comment_nudge_clicked" })
                  : undefined
              }
            >
              {o?.firstComment
                ? COMMENT_STEP.done(o.firstComment.title)
                : COMMENT_STEP.line}
            </p>
          </Step>
        )}
        {s.bus && (
          <Step
            n={no("mention")}
            state={st("mention")}
            title={MEMBER_STEPS.mention}
          >
            {s.replied ? (
              <p className="m-0">{o?.agentName || "Your agent"} replied</p>
            ) : (
              <>
                <p className="m-0">{MEMBER_STEPS.mentionHint}</p>
                {o?.mentionStalled && <Waiting>{MEMBER_STEPS.stalled}</Waiting>}
              </>
            )}
          </Step>
        )}
        <Step n={no("ask")} state={st("ask")} title={MEMBER_STEPS.ask}>
          <p className="m-0">
            {s.answered ? "Answered" : MEMBER_STEPS.askHint}
          </p>
        </Step>
      </ol>
      {!s.bus && (
        <p
          data-bus-line=""
          className="m-0 mt-[var(--oa-space-2)] text-[length:var(--oa-text-xs)] text-muted-foreground"
        >
          {BUS_LINE}
        </p>
      )}
    </section>
  );

  if (desktopFirst && desktopTarget && o?.desktopConnected !== true) {
    return (
      <>
        <DesktopHeroCard target={desktopTarget} />
        <DesktopBrowserFallback>{card}</DesktopBrowserFallback>
      </>
    );
  }
  return card;
}

/**
 * The design's line for a guest, where a member would publish. {owner} is
 * the instance owner's name (GET /me `instanceOwner`).
 */
export const guestPublish = (owner: string) =>
  `Guests can read and comment. To publish, ask ${owner} to make you a member.`;
/** OA Product (#2632): the owner's name isn't known. */
export const OWNER_UNKNOWN = "an owner";

export function GuestPublishNote() {
  const name = useOwnerName();
  const owner = name.name || OWNER_UNKNOWN;
  if (name.pending) return null;
  return (
    <p
      data-guest-publish=""
      className="m-0 max-w-[46ch] text-[length:var(--oa-text-sm)] text-muted-foreground"
    >
      {guestPublish(owner)}
    </p>
  );
}
