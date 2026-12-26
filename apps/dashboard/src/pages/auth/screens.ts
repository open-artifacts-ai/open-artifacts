// The two #5958 screens' reads. Both routes 404 while `auth.v10_screens` is
// off (and on an older server), which reads as null: the page as it was.
import {
  AUTH,
  type InviteInfo,
  InviteInfoSchema,
  type RefusedAccount,
  RefusedAccountSchema,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";
import { ApiClientError, api } from "../../api/client";

function useScreen<T>(
  key: unknown[],
  path: string,
  schema: z.ZodType<T>,
  enabled: boolean,
) {
  return useQuery({
    queryKey: key,
    enabled,
    retry: false,
    queryFn: async ({ signal }): Promise<T | null> => {
      try {
        return await api.get(path, schema, signal);
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 404) return null;
        throw e;
      }
    },
  });
}

export const useInvite = (token: string | undefined) =>
  useScreen<InviteInfo>(
    ["auth", "invite", token],
    `${AUTH.inviteInfo}?t=${encodeURIComponent(token ?? "")}`,
    InviteInfoSchema,
    token !== undefined,
  );

export const useRefused = (enabled: boolean) =>
  useScreen<RefusedAccount>(
    ["auth", "refused"],
    AUTH.refused,
    RefusedAccountSchema,
    enabled,
  );
