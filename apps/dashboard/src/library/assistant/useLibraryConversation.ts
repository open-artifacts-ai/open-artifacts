import type {
  AiTurnPayer,
  ByokFallbackReason,
  ConnectorPrompt,
  HostedAiModel,
  LibraryAskInput,
  LibraryAudience,
  LibraryCreateInput,
  LibraryDraft,
  LibraryDraftFormat,
  LibrarySource,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  aiQk,
  isCreditsExhaustedError,
  parseCreditsExhaustedError,
} from "../../api/ai";
import { ApiClientError } from "../../api/client";
import { errorCopy } from "../../api/errorCopy";
import { askLibrary, createFromLibrary } from "../../api/libraryAssistant";

export type Turn = {
  request: string;
  reply: string;
  sources: LibrarySource[];
  saveable?: LibraryDraft;
  model?: string;
  connectorPrompt?: ConnectorPrompt;
};
export type Preview = { draft: LibraryDraft; request: string };
export type Failure =
  | { kind: "error"; message?: string }
  | { kind: "limit" }
  | { kind: "create"; message: string };

const HISTORY_TURNS = 4;
const HISTORY_CHARS = 4_000;

const historyOf = (turns: readonly Turn[]): LibraryAskInput["history"] =>
  turns.slice(-HISTORY_TURNS).flatMap((t) => [
    { role: "user" as const, text: t.request.slice(0, HISTORY_CHARS) },
    { role: "assistant" as const, text: t.reply.slice(0, HISTORY_CHARS) },
  ]);

const audienceChanged = (err: unknown) =>
  err instanceof ApiClientError &&
  err.status === 409 &&
  (err.details as { reason?: unknown } | undefined)?.reason ===
    "audience_changed";

const accessGone = (err: unknown) =>
  err instanceof ApiClientError && [401, 403, 404].includes(err.status);

/** A reply we can't trust either way: the page may or may not exist. */
const replyLost = (err: unknown) =>
  !(err instanceof ApiClientError) || err.status >= 500 || err.status < 400;

export function useLibraryConversation({
  hosted,
  byok = false,
  onAccessGone,
  onCreated,
  onAudienceChanged,
  onRefused,
}: {
  hosted: boolean;
  byok?: boolean;
  onAccessGone: () => void;
  onCreated: (id: string) => void;
  onAudienceChanged: () => void;
  /** Create was refused here; the Assistant itself may still be available. */
  onRefused: () => void;
}) {
  const qc = useQueryClient();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [lastTurnPayer, setLastTurnPayer] = useState<{
    payer: AiTurnPayer;
    fallbackReason?: ByokFallbackReason;
  } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [q, setQ] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [create, setCreate] = useState<"writing" | "lost" | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  // The last refused request, for the private-allowance notice.
  const [refusal, setRefusal] = useState<{
    error: unknown;
    prompt: string;
  } | null>(null);
  const running = useRef<AbortController | null>(null);
  // The preview a format change replaces, restored if that turn fails.
  const replaced = useRef<Preview | null>(null);
  // Exactly what was confirmed, so a status check replays that and no more.
  const confirmed = useRef<LibraryCreateInput | null>(null);

  useEffect(() => () => running.current?.abort(), []);

  const spent = () => {
    void qc.invalidateQueries({ queryKey: ["ai", "personal-credits"] });
    void qc.invalidateQueries({ queryKey: aiQk.credits });
  };

  const send = async (
    text: string,
    format?: LibraryDraftFormat,
    model?: HostedAiModel,
  ): Promise<boolean> => {
    const prompt = text.trim();
    if (!prompt || running.current) return false;
    const ctl = new AbortController();
    running.current = ctl;
    replaced.current = preview;
    setPreview(null);
    setFailure(null);
    setRefusal(null);
    setLastTurnPayer(null);
    setPending(prompt);
    setQ("");
    try {
      const result = await askLibrary(
        {
          prompt,
          history: historyOf(turns),
          ...(format ? { format } : {}),
          ...(model ? { model } : {}),
        },
        ctl.signal,
      );
      if (running.current !== ctl) return false;
      if (result.payer) {
        setLastTurnPayer({
          payer: result.payer,
          ...(result.fallbackReason
            ? { fallbackReason: result.fallbackReason }
            : {}),
        });
      } else {
        setLastTurnPayer(null);
      }
      if (result.draft) setPreview({ draft: result.draft, request: prompt });
      else
        setTurns((t) => [
          ...t,
          {
            request: prompt,
            reply: result.reply,
            sources: result.sources,
            saveable: result.saveable,
            ...(result.model ? { model: result.model } : {}),
            ...(result.connectorPrompt
              ? { connectorPrompt: result.connectorPrompt }
              : {}),
          },
        ]);
      return true;
    } catch (err) {
      if (running.current !== ctl) return false;
      if (accessGone(err)) {
        onAccessGone();
        return false;
      }
      if (replaced.current) setPreview(replaced.current);
      else setQ(prompt);
      const exhausted =
        isCreditsExhaustedError(err) || !!parseCreditsExhaustedError(err);
      const limited =
        !hosted &&
        !byok &&
        err instanceof ApiClientError &&
        (err.code === "rate_limited" || err.status === 429);
      if (exhausted) setRefusal({ error: err, prompt });
      if (exhausted || limited) {
        setFailure({ kind: "limit" });
      } else {
        const providerError =
          byok &&
          err instanceof ApiClientError &&
          (err.code === "rate_limited" ||
            err.code === "ai_unavailable" ||
            err.status === 429 ||
            err.status === 503);
        setFailure({
          kind: "error",
          ...(providerError && err.message
            ? {
                message: errorCopy(
                  err,
                  "Assistant couldn’t connect. Your prompt is still here.",
                ),
              }
            : {}),
        });
      }
      return false;
    } finally {
      if (running.current === ctl) {
        running.current = null;
        setPending(null);
        spent();
      }
    }
  };

  const stop = () => {
    if (pending === null) return;
    running.current?.abort();
    running.current = null;
    if (replaced.current) setPreview(replaced.current);
    else setQ(pending);
    setPending(null);
    spent();
  };

  const write = async (input: LibraryCreateInput) => {
    if (running.current) return;
    const ctl = new AbortController();
    running.current = ctl;
    setCreate("writing");
    setFailure(null);
    confirmed.current = input;
    try {
      const { id } = await createFromLibrary(input, ctl.signal);
      if (running.current !== ctl) return;
      running.current = null;
      setCreate(null);
      setPreview(null);
      setTurns([]);
      setLastTurnPayer(null);
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      void qc.invalidateQueries({ queryKey: ["folders"] });
      onCreated(id);
    } catch (err) {
      if (running.current !== ctl) return;
      running.current = null;
      if (err instanceof ApiClientError && err.status === 401)
        return onAccessGone();
      if (replyLost(err)) return setCreate("lost");
      setCreate(null);
      if (audienceChanged(err)) return onAudienceChanged();
      // Losing this folder or space is not losing the Assistant.
      if (accessGone(err)) onRefused();
      setFailure({
        kind: "create",
        message: errorCopy(err, "Couldn’t create the page."),
      });
    }
  };

  const save = (dest: {
    spaceId?: string;
    folderId?: string;
    audience: LibraryAudience;
  }) => {
    if (preview) void write({ ...preview.draft, ...dest });
  };

  const checkStatus = () => {
    if (confirmed.current) void write(confirmed.current);
  };

  /** Closing stops a request. A create in flight has to be checked later. */
  const dismiss = () => {
    stop();
    if (create === "writing") {
      running.current?.abort();
      running.current = null;
      setCreate("lost");
    }
  };

  return {
    turns,
    lastTurnPayer,
    preview,
    q,
    setQ,
    pending,
    create,
    failure,
    refusal,
    clearRefusal: () => setRefusal(null),
    send,
    stop,
    save,
    checkStatus,
    dismiss,
    /** Opens a Doc preview of the latest answer. Nothing is saved yet. */
    previewAnswer: (draft: LibraryDraft) => {
      setFailure(null);
      setPreview({ draft, request: "Make a short page from that answer" });
    },
    revise: () => {
      if (!preview) return;
      setFailure(null);
      setQ(preview.request);
      setPreview(null);
    },
  };
}
