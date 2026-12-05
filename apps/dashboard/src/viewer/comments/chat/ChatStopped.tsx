import type { ReactNode } from "react";

/**
 * #3823: the mock's "Coach stopped" line (TUCoH3j1CB6Bs2pA). The page's agent
 * is known but not running. The owner gets the action; everyone else sees only
 * that the agent is stopped. Start is a later step and is not drawn here.
 */
export function ChatStopped({
  agent,
  owner,
  action,
}: {
  agent: string;
  /** The page owner (the one who can pick). Others see just "<agent> is stopped." */
  owner: boolean;
  /** The owner's button, the mock's .btn.p. */
  action?: ReactNode;
}) {
  return (
    <div className="stop">
      {owner
        ? `${agent} is stopped. Your message is kept here. Pick a running agent to answer it.`
        : `${agent} is stopped.`}
      {owner && action}
    </div>
  );
}
