import { isId, R } from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "./client";

const id = z.string().refine(isId);
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const amount = z.int().nonnegative();
const recipient = z.strictObject({
  id,
  name: z.string(),
  email: z.string(),
  remainingMicroUsd: amount,
  revision,
});
const page = z.strictObject({
  prepaidBalanceMicroUsd: amount,
  unassignedMicroUsd: amount,
  next: id.nullable(),
  members: z.array(recipient).max(50),
});
const receipt = z.strictObject({
  memberId: id,
  revision,
  credits: z.int().positive(),
});
const path = R.billingAiAllocations;
export type Recipient = z.infer<typeof recipient>;
export type Assignment = z.infer<typeof receipt>;
export type CreditPage = z.infer<typeof page>;

export function useCreditPage(owner: string, after: string, balance: number) {
  return useQuery({
    // Keep recipients scoped to this owner. Refresh after a top-up or settlement.
    queryKey: ["ai", "allocations", owner, after, balance],
    queryFn: ({ signal }) =>
      api.get(
        path + (after ? "?after=" + encodeURIComponent(after) : ""),
        page,
        signal,
      ),
    gcTime: 0,
    retry: false,
  });
}
export function assignCredits(requestId: string, assignment: Assignment) {
  return api.send(
    "POST",
    path,
    { requestId, ...assignment },
    z.strictObject({ receipt }),
  );
}
export function checkAssignment(requestId: string, signal?: AbortSignal) {
  return api.get(
    path + "?requestId=" + encodeURIComponent(requestId),
    z.strictObject({ receipt: receipt.nullable() }),
    signal,
  );
}
