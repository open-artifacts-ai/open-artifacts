import {
  R,
  type SignInMethodProvider,
  SignInMethodRemovedSchema,
  SignInMethodsSchema,
} from "@oa/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { sameOriginUrl } from "../auth/webauthn";
import { ApiClientError, api } from "./client";

export const qkSignInMethods = ["me-sign-in-methods"] as const;

export const useSignInMethods = (enabled = true) =>
  useQuery({
    queryKey: qkSignInMethods,
    queryFn: ({ signal }) =>
      api.get(R.meSignInMethods, SignInMethodsSchema, signal),
    enabled,
    staleTime: 30_000,
  });

export const useRemoveSignInMethod = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (provider: SignInMethodProvider) =>
      api.send(
        "DELETE",
        R.meSignInMethod(provider),
        undefined,
        SignInMethodRemovedSchema,
      ),
    onSuccess: (res) => {
      if (!res.signedOut) {
        void qc.invalidateQueries({ queryKey: qkSignInMethods });
      }
    },
  });
};

export type RemoveMethodFailure =
  | { why: "reauth"; url: string | null }
  | { why: "last_method" }
  | { why: "directory_managed" }
  | { why: "not_found" }
  | { why: "other"; message: string };

/** Classify a DELETE /api/v1/me/sign-in-methods/:provider failure. */
export function removeMethodFailure(e: unknown): RemoveMethodFailure {
  if (!(e instanceof ApiClientError)) {
    return {
      why: "other",
      message: "Couldn't remove that sign-in method. Try again.",
    };
  }
  if (e.code === "reauth_required") {
    const raw = (e.details as { reauthUrl?: unknown } | undefined)?.reauthUrl;
    return { why: "reauth", url: sameOriginUrl(raw) };
  }
  if (e.code === "conflict") {
    const reason = (e.details as { reason?: unknown } | undefined)?.reason;
    if (reason === "last_method") return { why: "last_method" };
    if (reason === "directory_managed") return { why: "directory_managed" };
  }
  if (e.code === "not_found") return { why: "not_found" };
  return {
    why: "other",
    message: e.message || "Couldn't remove that sign-in method. Try again.",
  };
}
