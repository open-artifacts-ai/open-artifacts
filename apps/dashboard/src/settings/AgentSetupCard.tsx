import type { Me } from "@oa/shared";
import { useHeld, useListens } from "../api/agentAsks";
import { useOnboardingEvents } from "../api/onboardingEvents";
import {
  useIsRevokingOAuthClient,
  useOAuthClients,
  useTokens,
} from "../api/queries";
import { useMe } from "../auth/useMe";
import { muted } from "./ui";
import {
  ClaudeDesktopMiniStrip,
  CopyBox,
  FIRST_CHAT_PROMPT,
} from "./VisualOnboarding";

/** The prompt a member pastes into any AI agent, written to the agent. The
    origin is the app host, which serves /llms.txt. One line, and the URL ends
    it, so no punctuation can read as part of it. */
export const setupPrompt = () =>
  `Set up Open Artifacts for me: follow ${location.origin}/llms.txt`;

/** The line above the prompt where the bus is on for the instance: the bus is
    part of setup. OA Product edits this; plain words, no em dashes. */
export const SETUP_INTRO_BUS =
  "Paste this into Claude Code, Cursor or any AI agent. It logs in through your browser and sets up the bus, so your agent hears your comments and answers.";

/** Whoever the server lets connect an agent (its canConnect): not a guest,
    not capped. The role covers an older server, whose /me has no auth.
    Consent answers 403 for anyone else, so agent prompts would only fail them.
    The plan cap is a billing state, not an access limit (Design, #863): a
    locked admin still sees these surfaces, their writes disabled. */
export const canConnectAgents = (me: Me) =>
  me.user.role !== "guest" && (me.auth?.cap == null || me.auth.cap === "plan");

export function useCanSetUpAgent() {
  const state = useMe();
  return (
    state.status === "authed" &&
    Boolean(state.me.instance.mcpUrl) &&
    canConnectAgents(state.me)
  );
}

/** A caller the server won't connect: Connections only lets them revoke. */
export function useRevokeOnly() {
  const state = useMe();
  return state.status === "authed" && !canConnectAgents(state.me);
}

/** Revoke-only with nothing to revoke, no listens-to entries and no held requests: no Connections page. Guests never reach it. */
export function useNoAgentsPage() {
  const state = useMe();
  const revokeOnly =
    useRevokeOnly() &&
    state.status === "authed" &&
    state.me.user.role !== "guest";
  const tokens = useTokens(revokeOnly);
  const agents = useOAuthClients(revokeOnly);
  const revokingAgent = useIsRevokingOAuthClient();
  const empty =
    revokeOnly &&
    !revokingAgent &&
    tokens.data?.length === 0 &&
    agents.data?.length === 0;
  // #2577: people the caller's agents listen to, or requests held for them, keep the page.
  const listens = useListens(empty);
  const held = useHeld(empty);
  return (
    empty &&
    listens.data?.entries.length === 0 &&
    held.data?.requests.length === 0
  );
}

/** Compact setup body with realistic Claude Desktop </> strip, selectable setup
    prompt, and Copy button (used in empty Mine library). */
export function AgentSetupBody({
  intro = "Paste this into Claude Desktop's </> Code mode or any AI agent. It connects itself and asks you to approve it in your browser.",
}: {
  /** The line above the prompt. */
  intro?: string;
} = {}) {
  const me = useMe();
  // The server's own busOn from /me, as the bus pages use it (#1293).
  const bus = me.status === "authed" && me.me.busOn === true;
  const text = setupPrompt();
  return (
    <div className="grid min-w-0 gap-[var(--oa-space-2)] text-left">
      <ClaudeDesktopMiniStrip
        text={
          <>
            Click <strong>&lt;/&gt;</strong> at top-left · pick any folder
          </>
        }
      />
      <p className={`m-0 ${muted}`}>{bus ? SETUP_INTRO_BUS : intro}</p>
      <CopyBox
        value={text}
        fieldLabel="Setup prompt"
        buttonText="Copy"
        prompt
        buttonLabel="Copy setup prompt"
      />
    </div>
  );
}

/** Settings › Connections (Surface 4, Design of Record v3: yjckoAdbUV3WXQaU):
    two side-by-side cards for Claude Desktop (</> Code) / coding agents and
    Claude (Web / Mobile) / ChatGPT. Nothing for those who can't connect agents. */
export function AgentSetupCard() {
  const canSetUp = useCanSetUpAgent();
  const state = useMe();
  useOnboardingEvents(canSetUp ? "connect_apps" : undefined);
  if (!canSetUp || state.status !== "authed" || !state.me.instance.mcpUrl)
    return null;
  const bus = state.me.busOn === true;
  const mcpUrl = state.me.instance.mcpUrl;
  return (
    <div className="vo-conn-grid" data-visual-connections="">
      <section aria-labelledby="oa-setup-h" className="vo-conn-card">
        <div className="vo-conn-head">
          <h2 id="oa-setup-h">
            Connect Claude Desktop (&lt;/&gt; Code) or Coding Agent
          </h2>
          <span className="vo-pill vo-pill-ok">Live @replies</span>
        </div>
        <ClaudeDesktopMiniStrip
          text={
            <>
              Click <strong>&lt;/&gt;</strong> at top-left · pick any folder
            </>
          }
        />
        <CopyBox
          value={setupPrompt()}
          fieldLabel="Setup prompt"
          buttonText="Copy"
          prompt
          buttonLabel="Copy setup prompt"
        />
        <p className="vo-note-line">
          {bus
            ? SETUP_INTRO_BUS
            : "Also works in Claude Code, Cursor, Codex, OpenCode, and pi."}
        </p>
      </section>

      <section aria-labelledby="oa-setup-chat-h" className="vo-conn-card">
        <div className="vo-conn-head">
          <h2 id="oa-setup-chat-h">Connect Claude (Web / Mobile) or ChatGPT</h2>
          <span className="vo-pill vo-pill-muted">No install</span>
        </div>
        <p className="vo-conn-copy">
          In <strong>Settings → Connectors</strong> (Claude) or{" "}
          <strong>Apps &amp; Connectors</strong> (ChatGPT), add{" "}
          <strong>Open Artifacts</strong> using:
        </p>
        <CopyBox
          value={mcpUrl}
          fieldLabel="Web and mobile connector address"
          buttonText="Copy URL"
          buttonLabel="Copy web and mobile connector URL"
        />
        <CopyBox
          value={FIRST_CHAT_PROMPT}
          fieldLabel="First chat prompt"
          buttonText="Copy prompt"
          prompt
          buttonLabel="Copy first prompt"
        />
        <p className="vo-note-line">
          After signing in, ask your chat to publish a starter page. Regular
          chats do not auto-reply to @comments.
        </p>
      </section>
    </div>
  );
}
