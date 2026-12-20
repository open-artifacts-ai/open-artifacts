import { R } from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "./client";

const event = z.enum(["comment", "version", "pr_opened", "pr_merged"]);
const task = z.object({
  destination: z.string(),
  title: z.string(),
  thread: z.string(),
  request: z.string(),
  prompt: z.string(),
  personal: z.boolean(),
});
const state = z.enum([
  "watching",
  "stopped",
  "expired",
  "cap",
  "access",
  "failed",
  "unavailable",
]);
const watch = z.object({
  id: z.string(),
  operation: z.string(),
  state,
  event,
  created: z.number(),
  expires: z.number(),
  cap: z.number().positive(),
  used: z.number().nonnegative(),
  reserved: z.number().nonnegative(),
  source: z.string().optional(),
  title: z.string().optional(),
  prompt: z.string().optional(),
});
const settings = z.object({
  tasks: z.array(task),
  pages: z.array(z.object({ id: z.string(), title: z.string() })),
  repos: z.array(z.string()),
  watches: z.array(watch),
});
export type AssistantWatch = z.infer<typeof watch>;
function withStatus(
  row: AssistantWatch,
  state: AssistantWatch["state"],
): AssistantWatch {
  if (state === "access" || state === "unavailable") {
    const { id, operation, event, created, expires, cap, used, reserved } = row;
    return {
      id,
      operation,
      event,
      created,
      expires,
      cap,
      used,
      reserved,
      state,
    };
  }
  return { ...row, state };
}
export type WatchSettings = z.infer<typeof settings>;
export type WatchRequest = Pick<
  z.infer<typeof task>,
  "destination" | "thread" | "request"
> & {
  operation: string;
  source: string;
  event: AssistantWatch["event"];
  hours: 1 | 24 | 168;
  credits: number;
};

// Keep owner data out of other sessions. Pending or failed mutations never
// imply the server has stopped a run or reserved credits.
export function useAssistantWatches(owner: string, operation?: string | null) {
  const client = useQueryClient();
  const queryKey = ["ai", "watches", owner] as const;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.get(
        operation
          ? `${R.aiWatches}?operation=${encodeURIComponent(operation)}`
          : R.aiWatches,
        settings,
        signal,
      ),
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchInterval: ({ state }) =>
      state.data?.watches.some((w) => w.state === "watching" || w.reserved > 0)
        ? 15000
        : false,
  });
  const reconcile = async (
    change: (rows: AssistantWatch[]) => AssistantWatch[],
  ) => {
    await client.cancelQueries({ queryKey, exact: true });
    client.setQueryData<WatchSettings>(queryKey, (current) =>
      current ? { ...current, watches: change(current.watches) } : undefined,
    );
    void client.invalidateQueries({ queryKey, exact: true });
  };
  const start = useMutation({
    mutationFn: (input: WatchRequest) =>
      api.send(
        "POST",
        R.aiWatches,
        input,
        watch.extend({ operation: z.literal(input.operation) }),
      ),
    retry: false,
    onSuccess: (created) =>
      reconcile((rows) => [
        created,
        ...rows.filter((w) => w.id !== created.id),
      ]),
  });
  const stop = useMutation({
    mutationFn: (id: string) =>
      api.send(
        "POST",
        R.aiWatchStop(id),
        {},
        z.object({ id: z.literal(id), state: state.exclude(["watching"]) }),
      ),
    retry: false,
    onSuccess: (result) =>
      reconcile((rows) =>
        rows.map((w) => (w.id === result.id ? withStatus(w, result.state) : w)),
      ),
  });
  return { query, start, stop };
}
