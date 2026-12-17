// #2610: the default recipient for a new note, selection or pin.
// The shared who-is-notified menu owns its presentation.
import type { PageAgent } from "@oa/shared";
import { useState } from "react";
import { useArtifact } from "../../api/queries";
import type { NotifyRecipient } from "./notifyMenu";
import type { CommentsApi } from "./useComments";

/** Notes, pins and selections use the same menu row and opt-out. */
const pageAgentRecipient = ({ key, ...agent }: PageAgent): NotifyRecipient => ({
  key,
  name: agent.name,
  sub: "page agent",
  kind: "agent",
  a: { kind: "agent", ...agent },
  canTick: true,
});

const optOut = (notify: boolean) =>
  notify ? {} : { notifyPageAgent: false as const };

/** The page agent's notification state for one new-thread box. */
export function usePageAgentChip(api: CommentsApi) {
  const art = useArtifact(api.artifactId).data;
  const agent: PageAgent | null =
    api.guest || api.outsider ? null : (art?.pageAgent ?? null);
  const [on, setOn] = useState(true);
  return {
    pageAgentKey: agent?.key,
    base: agent
      ? {
          recipients: [pageAgentRecipient(agent)],
          excluded: new Set(on ? [] : [agent.key]),
          onToggle: (key: string) => {
            if (key === agent.key) setOn((was) => !was);
          },
        }
      : undefined,
    reset: () => setOn(true),
    /**
     * What the new thread's body adds. With an agent @mentioned the server adds
     * no page agent, so nothing is sent; else the opt-out, when unticked.
     */
    bodyFor: (x?: { mentions: readonly unknown[] }) =>
      agent && !(x && x.mentions.length > 0) ? optOut(on) : {},
    /**
     * #3610: the agent the server will add to this post (ticked, some
     * text: a picture-only note notifies nobody, no agent @mentioned), for the
     * thread to show while the post is in flight.
     */
    pendingFor: (body: string, x?: { mentions: readonly unknown[] }) =>
      agent && on && body.trim() !== "" && !(x && x.mentions.length > 0)
        ? agent
        : null,
  };
}
