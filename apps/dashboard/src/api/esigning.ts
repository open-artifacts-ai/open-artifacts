import { type Me, R } from "@oa/shared";
import {
  QueryClient,
  QueryClientContext,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useContext } from "react";
import { z } from "zod";
import { api, requestInit } from "./client";
import { DashboardMeSchema } from "./contract";
import { apiFetch } from "./dashboardBuild";
import { qk } from "./queries";
import { useSingleFlight } from "./useSingleFlight";

const EMPTY_CLIENT = new QueryClient();

export const ESIGNING_FLAG_KEY = "artifacts.esigning" as const;

/**
 * Passive observer for the Quonfig `artifacts.esigning` rollout flag.
 * Defensive check compiles cleanly before and after Slice 1 lands `flags.ts`,
 * and never triggers a `/me` fetch on its own.
 */
export function useEsigningFlag(): boolean {
  const client = useContext(QueryClientContext) ?? EMPTY_CLIENT;
  const q = useQuery<Me>(
    {
      queryKey: qk.me,
      queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
      enabled: false,
    },
    client,
  );
  return (
    (q.data?.flags as Record<string, unknown> | undefined)?.[
      ESIGNING_FLAG_KEY
    ] === true
  );
}

export const SignaturePartyDtoSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  org: z.string().nullable(),
  status: z.string(),
  signedAt: z.string().nullable(),
  signedUserId: z.string().nullable(),
  authMethod: z.string().nullable(),
  typedLegalName: z.string().nullable(),
  consentAcceptedAt: z.string().nullable(),
  createdAt: z.string(),
});

export type SignaturePartyDto = z.infer<typeof SignaturePartyDtoSchema>;

export const SignatureRequestDtoSchema = z.object({
  id: z.string(),
  artifactId: z.string(),
  ownerId: z.string(),
  version: z.number().int(),
  contentHash: z.string(),
  status: z.string(),
  supersedesId: z.string().nullable(),
  title: z.string(),
  message: z.string().nullable(),
  consentTextVersion: z.string(),
  hasCertificate: z.boolean(),
  certificateKid: z.string().nullable(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
  updatedAt: z.string(),
  parties: z.array(SignaturePartyDtoSchema),
});

export type SignatureRequestDto = z.infer<typeof SignatureRequestDtoSchema>;

export const SignatureListResponseSchema = z.object({
  requests: z.array(SignatureRequestDtoSchema),
});

export type SignatureListResponse = z.infer<typeof SignatureListResponseSchema>;

export const CreateSignatureRequestResponseSchema = z.object({
  request: SignatureRequestDtoSchema,
});

export const SignRequestResponseSchema = z.object({
  request: SignatureRequestDtoSchema,
  completed: z.boolean(),
});

export const DeclineRequestResponseSchema = z.object({
  request: SignatureRequestDtoSchema,
});

export const WithdrawRequestResponseSchema = z.object({
  request: SignatureRequestDtoSchema,
});

export const CertificateFileEntrySchema = z.object({
  path: z.string(),
  sha256: z.string(),
  bytes: z.number(),
});

export const CertificateSignerSchema = z.object({
  partyId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  org: z.string().nullable().optional(),
  userId: z.string().nullable().optional(),
  authMethod: z.string().nullable().optional(),
  typedLegalName: z.string().nullable().optional(),
  consentAcceptedAt: z.string().nullable().optional(),
  signedAt: z.string().nullable().optional(),
  consentIpHash: z.string().nullable().optional(),
  userAgentHash: z.string().nullable().optional(),
});

export const CertificateEventSchema = z.object({
  id: z.string(),
  eventType: z.string(),
  partyId: z.string().nullable().optional(),
  actorKind: z.string(),
  createdAt: z.string(),
});

export const CertificateBodySchema = z
  .object({
    schemaVersion: z.string().optional(),
    requestId: z.string().optional(),
    artifactId: z.string().optional(),
    version: z.number().optional(),
    contentHash: z.string().optional(),
    hashAlgorithm: z.string().optional(),
    hashFormat: z.string().optional(),
    files: z.array(CertificateFileEntrySchema).optional(),
    title: z.string().optional(),
    consentTextVersion: z.string().optional(),
    supersedesId: z.string().nullable().optional(),
    createdAt: z.string().optional(),
    completedAt: z.string().optional(),
    signers: z.array(CertificateSignerSchema).optional(),
    events: z.array(CertificateEventSchema).optional(),
  })
  .passthrough();

export type CertificateBody = z.infer<typeof CertificateBodySchema>;

export const CertificateResponseSchema = z.object({
  requestId: z.string(),
  artifactId: z.string(),
  version: z.number().int(),
  contentHash: z.string(),
  kid: z.string(),
  alg: z.literal("EdDSA"),
  canonicalPayload: z.string(),
  signature: z.string(),
  certificate: CertificateBodySchema,
  jwksUrl: z.string(),
});

export type CertificateResponse = z.infer<typeof CertificateResponseSchema>;

export interface CreateSignaturePartyInput {
  name: string;
  email: string;
  role?: string;
  org?: string | null;
}

export interface CreateSignatureRequestInput {
  version?: number;
  title?: string;
  message?: string | null;
  consentTextVersion?: string;
  supersedesRequestId?: string;
  parties: CreateSignaturePartyInput[];
}

export interface SignRequestInput {
  consentAccepted: true;
  typedLegalName: string;
}

export interface DeclineRequestInput {
  reason?: string | null;
}

const RawApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/**
 * E-signing API error preserving Slice 1 error codes (`human_session_required`,
 * `esigning_unavailable`, `conflict`, `forbidden`, etc.) verbatim without
 * requiring `@oa/shared`'s `ErrorCode` union to include them first.
 */
export class EsigningApiError extends Error {
  code: string;
  status: number;
  details?: unknown;

  constructor(
    code: string,
    message: string,
    status: number,
    details?: unknown,
  ) {
    super(message);
    this.name = "EsigningApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function esigningErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof EsigningApiError) {
    switch (err.code) {
      case "human_session_required":
        return "Signing or declining requires an interactive human browser session. Agents and API tokens cannot sign.";
      case "esigning_unavailable":
        return "E-signing is temporarily unavailable on this instance. Please try again later.";
      case "conflict":
        return (
          err.message || "This signature request can no longer be updated."
        );
      case "forbidden":
        return (
          err.message ||
          "You are not authorized to perform this signature action."
        );
      default:
        return err.message || fallback;
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

async function esigningRequest<T>(
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(path, requestInit(init));
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    throw new EsigningApiError(
      "internal",
      e instanceof Error ? e.message : "Network error",
      0,
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const parsed = RawApiErrorSchema.safeParse(json);
    if (parsed.success) {
      throw new EsigningApiError(
        parsed.data.error.code,
        parsed.data.error.message,
        res.status,
        parsed.data.error.details,
      );
    }
    throw new EsigningApiError(
      "internal",
      `Unexpected response (HTTP ${res.status})`,
      res.status,
    );
  }
  const parsed = schema.safeParse(await res.json().catch(() => null));
  if (parsed.success) return parsed.data;
  const fields = [
    ...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(root)")),
  ];
  throw new EsigningApiError(
    "internal",
    `Invalid response: ${fields.join(", ")}`,
    res.status,
  );
}

const signaturesPath = (artifactId: string) =>
  `/api/v1/artifacts/${encodeURIComponent(artifactId)}/signatures`;

const signatureRequestPath = (artifactId: string, requestId: string) =>
  `${signaturesPath(artifactId)}/${encodeURIComponent(requestId)}`;

export const esigningKeys = {
  list: (artifactId: string) => ["artifact", artifactId, "signatures"] as const,
  certificate: (artifactId: string, requestId: string) =>
    ["artifact", artifactId, "signatures", requestId, "certificate"] as const,
};

export function useSignatureRequests(artifactId: string, enabled: boolean) {
  return useQuery({
    queryKey: esigningKeys.list(artifactId),
    queryFn: ({ signal }) =>
      esigningRequest(
        signaturesPath(artifactId),
        { method: "GET", signal },
        SignatureListResponseSchema,
      ),
    enabled: enabled && Boolean(artifactId),
    staleTime: 15_000,
  });
}

export function useCreateSignatureRequest(artifactId: string) {
  const qc = useQueryClient();
  const singleFlight = useSingleFlight();
  const mutation = useMutation({
    mutationFn: (input: CreateSignatureRequestInput) =>
      esigningRequest(
        signaturesPath(artifactId),
        {
          method: "POST",
          headers: {
            "X-OA-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input),
        },
        CreateSignatureRequestResponseSchema,
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: esigningKeys.list(artifactId) });
    },
  });

  return {
    ...mutation,
    submit: (
      input: CreateSignatureRequestInput,
      callbacks?: {
        onSuccess?: (data: { request: SignatureRequestDto }) => void;
        onError?: (err: unknown) => void;
      },
    ) => {
      singleFlight((done) => {
        mutation.mutate(input, {
          onSuccess: (data) => callbacks?.onSuccess?.(data),
          onError: (err) => callbacks?.onError?.(err),
          onSettled: done,
        });
      });
    },
  };
}

export function useSignRequest(artifactId: string) {
  const qc = useQueryClient();
  const singleFlight = useSingleFlight();
  const mutation = useMutation({
    mutationFn: ({
      requestId,
      input,
    }: {
      requestId: string;
      input: SignRequestInput;
    }) =>
      esigningRequest(
        `${signatureRequestPath(artifactId, requestId)}/sign`,
        {
          method: "POST",
          headers: {
            "X-OA-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input),
        },
        SignRequestResponseSchema,
      ),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: esigningKeys.list(artifactId) });
      void qc.invalidateQueries({
        queryKey: esigningKeys.certificate(artifactId, vars.requestId),
      });
    },
  });

  return {
    ...mutation,
    submit: (
      vars: { requestId: string; input: SignRequestInput },
      callbacks?: {
        onSuccess?: (data: {
          request: SignatureRequestDto;
          completed: boolean;
        }) => void;
        onError?: (err: unknown) => void;
      },
    ) => {
      singleFlight((done) => {
        mutation.mutate(vars, {
          onSuccess: (data) => callbacks?.onSuccess?.(data),
          onError: (err) => callbacks?.onError?.(err),
          onSettled: done,
        });
      });
    },
  };
}

export function useDeclineRequest(artifactId: string) {
  const qc = useQueryClient();
  const singleFlight = useSingleFlight();
  const mutation = useMutation({
    mutationFn: ({
      requestId,
      input,
    }: {
      requestId: string;
      input?: DeclineRequestInput;
    }) =>
      esigningRequest(
        `${signatureRequestPath(artifactId, requestId)}/decline`,
        {
          method: "POST",
          headers: {
            "X-OA-Request": "1",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(input ?? {}),
        },
        DeclineRequestResponseSchema,
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: esigningKeys.list(artifactId) });
    },
  });

  return {
    ...mutation,
    submit: (
      vars: { requestId: string; input?: DeclineRequestInput },
      callbacks?: {
        onSuccess?: (data: { request: SignatureRequestDto }) => void;
        onError?: (err: unknown) => void;
      },
    ) => {
      singleFlight((done) => {
        mutation.mutate(vars, {
          onSuccess: (data) => callbacks?.onSuccess?.(data),
          onError: (err) => callbacks?.onError?.(err),
          onSettled: done,
        });
      });
    },
  };
}

export function useWithdrawRequest(artifactId: string) {
  const qc = useQueryClient();
  const singleFlight = useSingleFlight();
  const mutation = useMutation({
    mutationFn: (requestId: string) =>
      esigningRequest(
        `${signatureRequestPath(artifactId, requestId)}/withdraw`,
        {
          method: "POST",
          headers: { "X-OA-Request": "1" },
        },
        WithdrawRequestResponseSchema,
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: esigningKeys.list(artifactId) });
    },
  });

  return {
    ...mutation,
    submit: (
      requestId: string,
      callbacks?: {
        onSuccess?: (data: { request: SignatureRequestDto }) => void;
        onError?: (err: unknown) => void;
      },
    ) => {
      singleFlight((done) => {
        mutation.mutate(requestId, {
          onSuccess: (data) => callbacks?.onSuccess?.(data),
          onError: (err) => callbacks?.onError?.(err),
          onSettled: done,
        });
      });
    },
  };
}

export function useSignatureCertificate(
  artifactId: string,
  requestId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: esigningKeys.certificate(artifactId, requestId ?? ""),
    queryFn: ({ signal }) =>
      esigningRequest(
        `${signatureRequestPath(artifactId, requestId ?? "")}/certificate`,
        { method: "GET", signal },
        CertificateResponseSchema,
      ),
    enabled: enabled && Boolean(artifactId) && Boolean(requestId),
    staleTime: 60_000,
  });
}
