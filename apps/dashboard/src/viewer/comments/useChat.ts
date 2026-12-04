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
    queryKey: chatKey(id),
    queryFn: ({ signal }) => api.get(R.chat(id), ChatSchema, signal),
    // When the summary still advertises chat but GET says it is off, keep
    // checking so turning it back on restores the tab without a page reload.
    // "label" (#3831): the title bar and tabs name who answers before the panel
    // opens. It reads once on load and again on window focus, with no interval;
    // it shares the panel's cache key, so an open panel's 5s poll updates it.
    enabled: (query) =>
      mode === "open" ||
      mode === "label" ||
      (mode === "watch-setting" && chatIsOff(query.state.error)),
    refetchInterval: mode === "label" ? false : 5000,
    refetchIntervalInBackground: false,
  });
