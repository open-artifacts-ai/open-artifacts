import {
  type LivePresentationAction,
  LivePresentationResponseSchema,
  R,
  type LivePresentationState as Snapshot,
} from "@oa/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import type { SlideState } from "./slides";

export function usePresentationRoom(id: string) {
  const [snapshot, set] = useState<Snapshot | null>(null);
  const [down, disconnect] = useState(false);
  const [connected, hello] = useState(false);
  const receive = useCallback((next: Snapshot | null) => {
    set((prev) => {
      if (!prev || !next) return next;
      if (prev.sessionId === next.sessionId)
        return prev.version > next.version ? prev : next;
      return prev.startedAt > next.startedAt ? prev : next;
    });
    disconnect(false);
  }, []);
  useEffect(() => {
    void id;
    set(null);
    hello(false);
    disconnect(false);
  }, [id]);
  // The server sends a snapshot after hello only when a session exists.
  useEffect(() => {
    if (!connected || !down) return;
    const timer = setTimeout(() => {
      set(null);
      disconnect(false);
    }, 5000);
    return () => clearTimeout(timer);
  }, [connected, down]);
  return { snapshot, down, connected, receive, hello, disconnect };
}
export type Room = ReturnType<typeof usePresentationRoom>;

export function useBroadcast(
  id: string,
  room: Room | undefined,
  state: SlideState | null | undefined,
  blank: boolean,
) {
  const [owner, own] = useState<Snapshot | null>(null);
  const [busy, pending] = useState<LivePresentationAction["action"] | null>(
    null,
  );
  const [error, fail] = useState("");
  const lock = useRef(false);
  const session = room?.snapshot;
  const active = session?.active ? session : null;
  // A takeover reuses sessionId, even for the same account. Never adopt a
  // version from the socket as our write token. Only POST receipts grant it.
  const mine =
    !!active &&
    owner?.sessionId === active.sessionId &&
    (!!busy || owner.version === active.version);
  const receive = room?.receive;
  const run = useCallback(
    async (body: LivePresentationAction) => {
      if (!receive || lock.current) return;
      lock.current = true;
      pending(body.action);
      fail("");
      try {
        const { presentation } = await api.send(
          "POST",
          R.presentation(id),
          body,
          LivePresentationResponseSchema,
        );
        receive(presentation);
        own(presentation?.active ? presentation : null);
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 409) own(null);
        else fail("Live update failed. Try again.");
      } finally {
        lock.current = false;
        pending(null);
      }
    },
    [id, receive],
  );
  useEffect(() => {
    if (!mine && !busy) own(null);
  }, [mine, busy]);
  const index = state?.index,
    step = state?.step;
  useEffect(() => {
    if (
      !mine ||
      !owner ||
      busy ||
      error ||
      index === undefined ||
      step === undefined
    )
      return;
    if (owner.index !== index || owner.step !== step || owner.blank !== blank)
      void run({
        action: "sync",
        sessionId: owner.sessionId,
        expectedVersion: owner.version,
        index,
        step,
        blank,
      });
  }, [mine, owner, index, step, blank, busy, error, run]);
  useEffect(() => {
    if (!mine || !owner) return;
    const timer = setInterval(
      () =>
        void run({
          action: "heartbeat",
          sessionId: owner.sessionId,
          expectedVersion: owner.version,
        }),
      60000,
    );
    return () => clearInterval(timer);
  }, [mine, owner, run]);
  return {
    active,
    mine,
    busy,
    error,
    // Do not take over while the preview still shows its initial slide.
    ready:
      !!state &&
      (!active ||
        (index === active.index &&
          step === active.step &&
          blank === active.blank)),
    start: () =>
      void run({ action: "start", index: index ?? 0, step: step ?? 0, blank }),
    end: () =>
      owner &&
      void run({
        action: "end",
        sessionId: owner.sessionId,
        expectedVersion: owner.version,
      }),
    retry: () => fail(""),
  };
}
export type Broadcast = ReturnType<typeof useBroadcast>;
