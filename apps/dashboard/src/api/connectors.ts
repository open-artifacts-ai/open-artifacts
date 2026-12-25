import {
  type Comment,
  type ConnectorHandoffComplete,
  type ConnectorSummary,
  ConnectorSummarySchema,
  type ConnectorsListResponse,
  ConnectorsListResponseSchema,
  type ConnectorTestInput,
  ConnectorWritePolicySchema,
  R,
} from "@oa/shared";
import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";
import { startErrorTitle } from "../connectors/oauthErrors";
import { toast } from "../layout/toast";
import { api } from "./client";
import { useMePassiveQuery } from "./useFlag";

export const connectorsKey = ["ai", "connectors"] as const;
function usePersonalKey() {
  const user = useMePassiveQuery().data?.user;
  return [
    ...connectorsKey,
    user?.role === "guest" ? undefined : user?.id,
  ] as const;
}
export function useConnectors() {
  const queryKey = usePersonalKey();
  return useQuery({
    queryKey,
    enabled: !!queryKey[2],
    retry: false,
    queryFn: ({ signal }) =>
      api.get(R.aiConnectors, ConnectorsListResponseSchema, signal),
  });
}
const result = z.object({ connector: ConnectorSummarySchema });
type Change =
  | { writePolicy: ConnectorSummary["writePolicy"] }
  | { toolOverrides: Record<string, boolean> }
  | { assistantKey: string; enabled: boolean }
  | { bearerToken: string }
  | { customHeaders: Record<string, string> }
  | "refresh"
  | "disconnect";
async function changeConnector(id: string, change: Change) {
  if (change === "disconnect") {
    await api.send(
      "DELETE",
      R.aiConnector(id),
      undefined,
      z.object({ deleted: z.literal(true), id: z.literal(id) }),
    );
    return null;
  }
  if (change === "refresh") {
    const response = await api.send(
      "POST",
      R.aiConnectorRefresh(id),
      {},
      result.extend({ ok: z.boolean() }),
    );
    if (!response.ok)
      toast({
        title: "Couldn't refresh connector. Try again.",
        tone: "danger",
      });
    return response.connector;
  }
  const response =
    "assistantKey" in change
      ? await api.send(
          "PUT",
          R.aiConnectorAssistant(id, change.assistantKey),
          { enabled: change.enabled },
          result,
        )
      : await api.send("PATCH", R.aiConnector(id), change, result);
  return response.connector;
}

// Project only the in-flight change over the latest server data. A refusal
// drops the projection without restoring stale snapshots of other rows.
function project(c: ConnectorSummary, change?: Change) {
  if (!change || typeof change === "string") return c;
  if ("bearerToken" in change || "customHeaders" in change) return c;
  if ("writePolicy" in change) return { ...c, writePolicy: change.writePolicy };
  if ("assistantKey" in change)
    return {
      ...c,
      attachedAssistants: change.enabled
        ? [...new Set([...c.attachedAssistants, change.assistantKey])]
        : c.attachedAssistants.filter((k) => k !== change.assistantKey),
    };
  return {
    ...c,
    tools: c.tools.map((t) =>
      Object.hasOwn(change.toolOverrides, t.name)
        ? { ...t, enabled: change.toolOverrides[t.name] }
        : t,
    ),
  };
}
export function useConnectorChange(connector: ConnectorSummary) {
  const client = useQueryClient();
  const queryKey = usePersonalKey();
  const mutation = useMutation({
    mutationFn: (change: Change) => changeConnector(connector.id, change),
    onSuccess: async (updated) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData<ConnectorsListResponse>(
        queryKey,
        (data) =>
          data && {
            ...data,
            connectors: data.connectors.flatMap((c) =>
              c.id !== connector.id ? [c] : updated ? [updated] : [],
            ),
          },
      );
    },
    onError: (_, change) =>
      toast({
        title:
          change === "disconnect"
            ? "Couldn't disconnect connector. Try again."
            : "Couldn't update connector. Try again.",
        tone: "danger",
      }),
  });
  return {
    current: project(
      connector,
      mutation.isPending ? mutation.variables : undefined,
    ),
    busy: mutation.isPending,
    change: mutation.mutate,
    changeAsync: mutation.mutateAsync,
  };
}

export async function rotateConnectorSecret(
  id: string,
  patch: { bearerToken: string } | { customHeaders: Record<string, string> },
) {
  await api.send("PATCH", R.aiConnector(id), patch, result);
  return api.send(
    "POST",
    R.aiConnectorRefresh(id),
    {},
    result.extend({ ok: z.boolean() }),
  );
}

export function authorize(url: string) {
  const target = new URL(url);
  if (target.protocol !== "https:")
    throw new Error("Invalid authorization URL");
  window.location.assign(target.href);
}
export function useConnectorOAuth() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (
      input: ({ presetId: string } | { connectorId: string }) & {
        returnTo?: string;
      },
    ) => {
      const response = await api.send(
        "POST",
        R.aiConnectorsOAuthStart,
        input,
        z.object({ authorizeUrl: z.string() }),
      );
      authorize(response.authorizeUrl);
    },
    onError: (error) => {
      toast({ title: startErrorTitle(error), tone: "danger" });
      // A failed start can remove a half-made connector. Show the real list.
      void client.invalidateQueries({ queryKey: connectorsKey });
    },
  });
}

const tools = z.array(
  z.object({ name: z.string(), description: z.string().optional() }),
);
export function discover(input: ConnectorTestInput) {
  return api.send(
    "POST",
    R.aiConnectorsTest,
    input,
    z.object({
      ok: z.literal(true),
      readTools: tools,
      writeTools: tools,
      totalTools: z.number(),
    }),
  );
}
export async function createConnector(
  input: ConnectorTestInput & { name: string },
) {
  const response = await api.send(
    "POST",
    R.aiConnectors,
    {
      ...input,
      writePolicy: input.authType === "none" ? "read_only" : "ask_to_write",
    },
    result.extend({ authorizeUrl: z.string().optional() }),
  );
  if (response.authorizeUrl) authorize(response.authorizeUrl);
}

/** Staged zero-secret custom MCP handoff metadata (#5431). */
export const ConnectorHandoffViewSchema = z.object({
  name: z.string(),
  serverUrl: z.string(),
  authType: z.enum(["bearer", "header", "none"]),
  /** The header an API key goes in, with authType "header". */
  headerName: z.string().optional(),
  writePolicy: ConnectorWritePolicySchema,
  attachToAssistants: z.array(z.string()),
  expiresAt: z.string(),
});
export type ConnectorHandoffView = z.infer<typeof ConnectorHandoffViewSchema>;

export function fetchConnectorHandoff(
  token: string,
  signal?: AbortSignal,
): Promise<ConnectorHandoffView> {
  return api.get(
    R.aiConnectorHandoff(token),
    ConnectorHandoffViewSchema,
    signal,
  );
}

export function completeConnectorHandoffApi(
  token: string,
  input: ConnectorHandoffComplete,
) {
  return api.send("POST", R.aiConnectorHandoffComplete(token), input, result);
}

export function cancelConnectorHandoffApi(token: string) {
  return api.send(
    "DELETE",
    R.aiConnectorHandoff(token),
    undefined,
    z.object({ cancelled: z.boolean() }),
    undefined,
    { keepalive: true },
  );
}

// A hosted turn can return activity before the refreshed comment includes it.
// Keep only that metadata, scoped to this member and reply, across refetches.
export function activityKey(
  userId: string | undefined,
  artifactId: string,
  commentId: string,
) {
  return ["connector-activity", userId, artifactId, commentId] as const;
}
export function useTurnActivity(artifactId: string, commentId: string) {
  const user = useMePassiveQuery().data?.user;
  return useQuery<Pick<Comment, "connectorTrace" | "connectorPrompt">>({
    queryKey: activityKey(user?.id, artifactId, commentId),
    queryFn: skipToken,
  }).data;
}
