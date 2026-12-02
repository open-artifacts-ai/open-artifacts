/**
 * Mute or unmute a page or an agent from where the noise is (#2860). A mute
 * stops push only: the item still shows in For you. Offered only on a server
 * with For you (Me.inbox), to a signed-in person.
 */

import type { InboxMuteBody, Me } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { qk } from "../api/queries";
import { toast } from "../layout/toast";
import { useMute, useMutes, useUnmute } from "./api";
import { muteErrorCopy } from "./prefsContract";

/**
 * What to mute. `id` is the mute's id in the Muted list, when the client knows
 * it (a page, For you's agent, `g:<grantId>`). `post` is what to send instead
 * (#2921: a thread agent the server resolves); its id comes back in the answer.
 */
export type MuteTarget = {
  kind: "agent" | "page";
  id?: string;
  post?: InboxMuteBody;
};

export function useMuteToggle(target: MuteTarget | null, name: string) {
  // Read from the cache, never observed: a title bar for a signed-out viewer must not refetch /me.
  const qc = useQueryClient();
  const me = qc.getQueryData<Me>(qk.me);
  const available = !!target && me?.inbox !== undefined;
  const mutes = useMutes(available);
  const mute = useMute();
  const unmute = useUnmute();
  // #2921: a target muted by `post` learns its id from the answer.
  const [learned, setLearned] = useState<string | undefined>(undefined);
  const id = target?.id ?? learned;
  const muted =
    !!target &&
    !!id &&
    !!mutes.data?.items.some((m) => m.kind === target.kind && m.id === id);
  const toggle = () => {
    if (!target) return;
    if (muted && id) {
      unmute.mutate(
        { kind: target.kind, id },
        {
          onSuccess: () =>
            toast({ title: `Unmuted ${name}.`, tone: "neutral" }),
          onError: (e) =>
            toast({ title: muteErrorCopy(e, "unmute"), tone: "danger" }),
        },
      );
      return;
    }
    const body: InboxMuteBody | null =
      target.post ?? (target.id ? { kind: target.kind, id: target.id } : null);
    if (!body) return;
    mute.mutate(body, {
      onError: (e) =>
        toast({ title: muteErrorCopy(e, "mute"), tone: "danger" }),
      onSuccess: (m) => {
        setLearned(m.id);
        toast({
          title:
            target.kind === "page"
              ? `Muted "${name}". Its asks still show in For you.`
              : `Muted ${name}. Its asks to you still show in For you.`,
          tone: "neutral",
          action: {
            label: "Undo",
            onClick: () =>
              unmute.mutate(
                { kind: m.kind, id: m.id },
                {
                  onError: (e) =>
                    toast({
                      title: muteErrorCopy(e, "unmute"),
                      tone: "danger",
                    }),
                },
              ),
          },
        });
      },
    });
  };
  return { available, muted, loaded: mutes.isSuccess, toggle };
}
