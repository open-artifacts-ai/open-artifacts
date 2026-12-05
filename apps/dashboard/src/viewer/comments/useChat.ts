import { ChatSchema, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { ApiClientError, api } from "../../api/client";

export const chatKey = (id: string) => ["chat", id] as const;
export const chatIsOff = (error: unknown) =>
  error instanceof ApiClientError && error.code === "chat_off";

export const useChat = (id: string, mode: "open" | "watch-setting" | "off") =>
  useQuery({
    queryKey: chatKey(id),
    queryFn: ({ signal }) => api.get(R.chat(id), ChatSchema, signal),
    // When the summary still advertises chat but GET says it is off, keep
    // checking so turning it back on restores the tab without a page reload.
    enabled: (query) =>
      mode === "open" ||
      (mode === "watch-setting" && chatIsOff(query.state.error)),
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
  });
