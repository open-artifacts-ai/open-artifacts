import { ChatSchema, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "../../api/client";

export const chatKey = (id: string) => ["chat", id] as const;
export const chatIsOff = (error: unknown) =>
  error instanceof ApiClientError && error.code === "chat_off";

export const useChat = (
  id: string,
  mode: "open" | "watch-setting" | "label" | "off",
) =>
  useQuery({
    // "label" reads only the agent (?agent=1) under its own key, below chatKey,
    // so invalidating chatKey refreshes both and the panel's list stays whole.
    queryKey: mode === "label" ? [...chatKey(id), "agent"] : chatKey(id),
    queryFn: ({ signal }) =>
      api.get(
        mode === "label" ? `${R.chat(id)}?agent=1` : R.chat(id),
        ChatSchema,
        signal,
      ),
    // When the summary still advertises chat but GET says it is off, keep
    // checking so turning it back on restores the tab without a page reload.
    // "label" (#3831): the title bar and tabs name who answers before the panel
    // opens, so who answers is read once (agent only, no messages) and again every 30s; an open panel's
    // observer polls at 5s and shares this cache.
    enabled: (query) =>
      mode === "open" ||
      mode === "label" ||
      (mode === "watch-setting" && chatIsOff(query.state.error)),
    refetchInterval: mode === "label" ? 30_000 : 5000,
    refetchIntervalInBackground: false,
  });
