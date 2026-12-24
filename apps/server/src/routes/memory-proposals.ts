import {
  DistillReceiptIdSchema,
  MEMORY_PROPOSAL_LIMITS,
  type Member,
  MemoryDistillInputSchema,
  MemoryProposalEditSchema,
  R,
  ReviewMemoryProposalsInputSchema,
  StageMemoryProposalsInputSchema,
} from "@oa/shared";
import type { Context } from "hono";
import {
  distillMemoryProposals,
  getMemoryDistillReceipt,
} from "../ai/memory-distill.js";
import { canConnect } from "../auth/agents.js";
import { interactiveSession, requireUser } from "../auth/authz.js";

import { cappedJson } from "../http/body.js";
import { isEmbedRequest } from "../http/embed.js";
import { ApiError } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import {
  editMemoryProposal,
  listMemoryProposals,
  reviewMemoryProposals,
  stageMemoryProposals,
} from "../services/memory-proposals.js";
import type { AppType } from "./index.js";

/** A signed-in member who can use private memory. The flags are the route policy's. */
function member(c: Context<AppEnv>): Member {
  c.header("Cache-Control", "private, no-store");
  const user = requireUser(c);
  if (isEmbedRequest(c.req.raw) || !canConnect(user))
    throw new ApiError("not_found", "Not found");
  return user;
}

/**
 * The owner in their own browser. A token may stage proposals, never read,
 * change or approve them: an agent that could would confirm its own memories.
 */
function owner(c: Context<AppEnv>): Member {
  const user = member(c);
  if (!interactiveSession(c))
    throw new ApiError(
      "human_session_required",
      "Review memory proposals in the browser, signed in",
    );
  return user;
}

/** #5643: batched private memory proposals. Off, the policy table answers 404. */
export function mountMemoryProposals(app: AppType): void {
  const max = MEMORY_PROPOSAL_LIMITS.requestBytes;

  app.get(R.memoryProposals, async (c) =>
    c.json(await listMemoryProposals(c.env, owner(c).id)),
  );

  app.post(R.memoryProposals, async (c) => {
    const user = member(c);
    const { proposals } = await cappedJson(
      c,
      StageMemoryProposalsInputSchema,
      max,
    );
    const out = await stageMemoryProposals(c.env, user, proposals, {
      source: "agent",
    });
    return c.json(out, out.staged.length ? 201 : 200);
  });

  app.post(R.memoryProposalsReview, async (c) => {
    const user = owner(c);
    const input = await cappedJson(c, ReviewMemoryProposalsInputSchema, max);
    return c.json(await reviewMemoryProposals(c.env, user, input, execCtx(c)));
  });

  app.post(R.memoryProposalsDistill, async (c) => {
    const user = member(c);
    const rawKey =
      c.req.header("Idempotency-Key") ?? c.req.header("X-Idempotency-Key");
    let receiptId: string | undefined;
    if (rawKey !== undefined) {
      const parsed = DistillReceiptIdSchema.safeParse(rawKey);
      if (!parsed.success) {
        throw new ApiError(
          "bad_request",
          "Invalid Idempotency-Key header (8-128 chars, letters, digits, . _ : -).",
          { reason: "invalid_receipt_id" },
        );
      }
      receiptId = parsed.data;
    }
    const tooLarge = () =>
      new ApiError("bad_request", "The packet is over 64 KiB", {
        reason: "packet_too_large",
      });
    // The limit is on the packet or the text itself, not on JSON escapes.
    const input = await cappedJson(c, MemoryDistillInputSchema, max).catch(
      (e) => {
        throw e instanceof ApiError && e.code === "too_large" ? tooLarge() : e;
      },
    );
    const measured = "source" in input ? input.text : JSON.stringify(input);
    if (
      new TextEncoder().encode(measured).length >
      MEMORY_PROPOSAL_LIMITS.packetBytes
    )
      throw tooLarge();
    const out = await distillMemoryProposals({
      env: c.env,
      user,
      input,
      ...(receiptId ? { receiptId } : {}),
    });
    if (out.receiptId) c.header("X-Receipt-Id", out.receiptId);
    return c.json(out, !out.replayed && out.staged.length ? 201 : 200);
  });

  app.get("/api/v1/memory/proposals/distill/:receiptId", async (c) => {
    const user = member(c);
    const parsed = DistillReceiptIdSchema.safeParse(c.req.param("receiptId"));
    if (!parsed.success) throw new ApiError("not_found", "Not found");
    const receipt = await getMemoryDistillReceipt(c.env, user.id, parsed.data);
    if (!receipt) throw new ApiError("not_found", "Not found");
    return c.json(receipt);
  });

  app.patch("/api/v1/memory/proposals/:id", async (c) => {
    const user = owner(c);
    const edit = await cappedJson(c, MemoryProposalEditSchema, max);
    return c.json(
      await editMemoryProposal(c.env, user, c.req.param("id"), edit),
    );
  });
}
