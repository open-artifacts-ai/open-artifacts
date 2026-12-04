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
    // opens. Healthy, it reads once on load and again on window focus, with no
    // interval; it shares the panel's cache key, so an open panel's 5s poll
    // updates it. After a chat_off it polls every 5s (the summary still
    // advertises chat) so turning chat back on restores the tab and the title
    // bar entry without a reload or a focus event.
    enabled: (query) =>
      mode === "open" ||
      mode === "label" ||
      (mode === "watch-setting" && chatIsOff(query.state.error)),
    refetchInterval: (query) =>
      mode !== "label" || chatIsOff(query.state.error) ? 5000 : false,
    refetchIntervalInBackground: false,
  });
