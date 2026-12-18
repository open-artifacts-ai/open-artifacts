// #2590 G2: the guest Google turned away. PROVISIONAL adapter for OA
// Backend's #2604 (swap these for packages/shared's AUTH and schemas when it
// lands): the redirect carries ?error=needs_code&link=1, never the address.
// The address lives in the oa_glink cookie; the page asks for its masked form
// to show, then asks for a code for it, both same-origin so the cookie goes
// along.
import { AUTH, CodeRequestedSchema } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { ApiClientError, api } from "../api/client";

export const CODE_LINK = AUTH.codeLink;
const CodeLinkProviderSchema = z.enum([
  "google",
  "microsoft",
  "github",
  "apple",
]);
export type CodeLinkProvider = z.infer<typeof CodeLinkProviderSchema>;

const CodeLinkSchema = z.object({
  maskedEmail: z.string().min(1),
  /** Apple "Hide my email" relay: user enters their real invited address (#3087). */
  relay: z.boolean().optional(),
  /** Which OAuth provider initiated the link, if reported by the server. */
  provider: CodeLinkProviderSchema.optional(),
});

export type CodeLinkInfo = {
  maskedEmail: string;
  relay: boolean;
  provider?: CodeLinkProvider;
};

/**
 * The masked address the link names: `{ maskedEmail, relay, provider? }`, null
 * when there is no link any more (404: start over), undefined while asking.
 */
export function useCodeLink(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: ["auth", "code-link"],
    retry: false,
    queryFn: async ({ signal }): Promise<CodeLinkInfo | null> => {
      try {
        const res = await api.get(CODE_LINK, CodeLinkSchema, signal);
        return {
          maskedEmail: res.maskedEmail,
          relay: res.relay === true,
          ...(res.provider ? { provider: res.provider } : {}),
        };
      } catch (e) {
        if (e instanceof ApiClientError && e.status === 404) return null;
        throw e;
      }
    },
  });
}

/** POST codeRequest `{ link: true }` (plus `email` for Apple private relay), same-origin. */
export const requestLinkedCode = (input: {
  next: string;
  email?: string;
  turnstileToken?: string;
}) =>
  api.send(
    "POST",
    AUTH.codeRequest,
    { link: true, ...input },
    CodeRequestedSchema,
  );
