import {
  AI_ASSISTANT_PERSONALIZATION_FLAG,
  ASSISTANT_AVATAR_MAX_BYTES,
  ASSISTANT_AVATAR_TYPES,
  type AssistantIdentity,
  AssistantIdentityPatchSchema,
  HOSTED_AI_AGENT_HANDLE,
  HOSTED_AI_AGENT_KEY,
  HOSTED_AI_AGENT_NAME,
  HOSTED_AI_FLAG,
  R,
  validateAssistantHandleFormat,
} from "@oa/shared";
import { getResponse, HttpResponse, http, type RequestHandler } from "msw";

const MOCK_TEAMMATES = new Set(["maya", "sam", "alex", "elena"]);
const MOCK_ROLES = new Set([
  "design",
  "product",
  "manager",
  "runtime",
  "security",
]);
const ALLOWED_TYPES = new Set<string>(ASSISTANT_AVATAR_TYPES);

/**
 * Dev/E2E-only MSW handlers for #6108 per-member Assistant personalization.
 * Fails closed with 404 whenever `agents.hosted_ai` or `ai.assistant_personalization` is off.
 */
export function assistantPersonalizationHandlers(
  baseHandlers: RequestHandler[],
  params: URLSearchParams,
  flags: Record<string, boolean>,
): RequestHandler[] {
  const on =
    flags[HOSTED_AI_FLAG] === true &&
    flags[AI_ASSISTANT_PERSONALIZATION_FLAG] === true;
  if (!on) {
    const notFound = () =>
      HttpResponse.json(
        { error: { code: "not_found", message: "Not found" } },
        { status: 404 },
      );
    return [
      http.get(`*${R.assistantIdentity}`, notFound),
      http.patch(`*${R.assistantIdentity}`, notFound),
      http.get(`*${R.assistantIdentityHandle}`, notFound),
      http.put(`*${R.assistantIdentityAvatar}`, notFound),
      http.delete(`*${R.assistantIdentityAvatar}`, notFound),
      http.get("*/api/v1/assistant/avatars/:userId", notFound),
    ];
  }

  const preset = params.get("assistant");
  const failMode = params.get("assistantfail");
  const userId = "MockUser00000001";
  let avatarVersion = 0;
  let storedBlob: { bytes: ArrayBuffer; type: string } | null = null;

  let identity: AssistantIdentity =
    preset === "jarvis" || preset === "shared"
      ? {
          handle: "Jarvis",
          displayHandle: "@Jarvis",
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
          avatar: { kind: "animal", animal: "fox", color: 8 },
          updatedAt: new Date().toISOString(),
        }
      : {
          handle: null,
          displayHandle: HOSTED_AI_AGENT_HANDLE,
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
          avatar: { kind: "default" },
          updatedAt: null,
        };

  const checkHandle = (raw: string) => {
    const fmt = validateAssistantHandleFormat(raw);
    if (!fmt.ok) {
      return { available: false, reason: fmt.reason, message: fmt.message };
    }
    if (MOCK_TEAMMATES.has(fmt.handleLower)) {
      return {
        available: false,
        reason: "taken_member" as const,
        message: `@${fmt.handle} is already taken by a teammate in this workspace.`,
      };
    }
    if (MOCK_ROLES.has(fmt.handleLower)) {
      return {
        available: false,
        reason: "reserved_role" as const,
        message: `@${fmt.handle} is reserved for a workspace bus role.`,
      };
    }
    return {
      available: true,
      reason: "ok" as const,
      message: `@${fmt.handle} is available. @Assistant continues to work as your fallback alias.`,
    };
  };

  return [
    http.get(`*${R.assistantIdentity}`, () => HttpResponse.json(identity)),

    http.get(`*${R.assistantIdentityHandle}`, ({ request }) => {
      if (failMode === "503") {
        return HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message:
                "Couldn't verify workspace bus roles right now. Try again in a moment.",
            },
          },
          { status: 503 },
        );
      }
      const url = new URL(request.url);
      const handle = url.searchParams.get("handle") ?? "";
      return HttpResponse.json(checkHandle(handle));
    }),

    http.patch(`*${R.assistantIdentity}`, async ({ request }) => {
      if (failMode === "409") {
        return HttpResponse.json(
          {
            error: {
              code: "conflict",
              message:
                "@Jarvis is already taken by a teammate in this workspace.",
            },
          },
          { status: 409 },
        );
      }
      if (failMode === "503") {
        return HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message:
                "Couldn't verify workspace bus roles right now. Try again in a moment.",
            },
          },
          { status: 503 },
        );
      }
      const parsed = AssistantIdentityPatchSchema.safeParse(
        await request.json().catch(() => null),
      );
      if (!parsed.success) {
        return HttpResponse.json(
          { error: { code: "bad_request", message: "Invalid update." } },
          { status: 400 },
        );
      }
      const patch = parsed.data;
      if (patch.reset === true) {
        storedBlob = null;
        identity = {
          handle: null,
          displayHandle: HOSTED_AI_AGENT_HANDLE,
          fallbackHandle: HOSTED_AI_AGENT_HANDLE,
          avatar: { kind: "default" },
          updatedAt: new Date().toISOString(),
        };
        return HttpResponse.json(identity);
      }
      let nextHandle = identity.handle;
      if (patch.handle !== undefined) {
        if (patch.handle === null) {
          nextHandle = null;
        } else {
          const check = checkHandle(patch.handle);
          if (!check.available) {
            return HttpResponse.json(
              {
                error: {
                  code:
                    check.reason === "taken_member" ||
                    check.reason === "reserved_role"
                      ? "conflict"
                      : "bad_request",
                  message: check.message,
                },
              },
              {
                status:
                  check.reason === "taken_member" ||
                  check.reason === "reserved_role"
                    ? 409
                    : 400,
              },
            );
          }
          nextHandle = patch.handle.trim().replace(/^@/, "");
        }
      }
      let nextAvatar = identity.avatar;
      if (patch.avatar !== undefined) {
        storedBlob = null;
        nextAvatar = patch.avatar;
      }
      identity = {
        handle: nextHandle,
        displayHandle: nextHandle ? `@${nextHandle}` : HOSTED_AI_AGENT_HANDLE,
        fallbackHandle: HOSTED_AI_AGENT_HANDLE,
        avatar: nextAvatar,
        updatedAt: new Date().toISOString(),
      };
      return HttpResponse.json(identity);
    }),

    http.put(`*${R.assistantIdentityAvatar}`, async ({ request }) => {
      if (failMode === "upload") {
        return HttpResponse.json(
          {
            error: {
              code: "storage_unavailable",
              message: "Couldn't store avatar right now. Try again.",
            },
          },
          { status: 503 },
        );
      }
      const contentType = (request.headers.get("content-type") ?? "")
        .split(";")[0]
        ?.trim();
      const buf = await request.arrayBuffer();
      if (
        !ALLOWED_TYPES.has(contentType) ||
        buf.byteLength === 0 ||
        buf.byteLength > ASSISTANT_AVATAR_MAX_BYTES
      ) {
        return HttpResponse.json(
          {
            error: {
              code: "bad_request",
              message:
                "Choose a PNG, JPEG, or WebP image that is 2 MB or smaller.",
            },
          },
          { status: 400 },
        );
      }
      avatarVersion += 1;
      storedBlob = { bytes: buf, type: contentType };
      identity = {
        ...identity,
        avatar: {
          kind: "upload",
          url: R.assistantAvatar(userId, avatarVersion),
          version: avatarVersion,
        },
        updatedAt: new Date().toISOString(),
      };
      return HttpResponse.json(identity);
    }),

    http.delete(`*${R.assistantIdentityAvatar}`, () => {
      storedBlob = null;
      identity = {
        ...identity,
        avatar: { kind: "default" },
        updatedAt: new Date().toISOString(),
      };
      return HttpResponse.json(identity);
    }),

    http.get("*/api/v1/assistant/avatars/:userId", () => {
      if (!storedBlob) {
        return HttpResponse.json(
          { error: { code: "not_found", message: "Not found" } },
          { status: 404 },
        );
      }
      return new HttpResponse(storedBlob.bytes, {
        status: 200,
        headers: {
          "content-type": storedBlob.type,
          "x-content-type-options": "nosniff",
        },
      });
    }),

    http.get(`*${R.aiLibrary}`, async ({ request }) => {
      const res = await getResponse(baseHandlers, request);
      if (!res?.ok) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return HttpResponse.json({ ...body, assistant: identity });
    }),

    http.get("*/api/v1/artifacts/:id/agents", async ({ request }) => {
      const res = await getResponse(baseHandlers, request);
      if (!res?.ok) return res;
      const list = (await res.json()) as Record<string, unknown>[];
      const next = list.map((a) => {
        if (a.key !== HOSTED_AI_AGENT_KEY && a.hosted !== true) return a;
        return {
          ...a,
          name: identity.handle ?? HOSTED_AI_AGENT_NAME,
          ...(identity.avatar.kind !== "default"
            ? { avatar: identity.avatar }
            : {}),
          ...(identity.avatar.kind === "animal"
            ? {
                animal: {
                  id: identity.avatar.animal,
                  color: identity.avatar.color,
                },
              }
            : {}),
          ...(identity.handle
            ? { fallbackHandle: HOSTED_AI_AGENT_HANDLE }
            : {}),
        };
      });
      return HttpResponse.json(next);
    }),
  ];
}
