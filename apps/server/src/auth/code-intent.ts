export type CodeIntent = { lk?: 1; lb?: string };

/** A legacy link without a binding can neither verify nor reuse a request. */
export function sameCodeIntent(a: CodeIntent, b: CodeIntent): boolean {
  if (a.lk === undefined && b.lk === undefined)
    return a.lb === undefined && b.lb === undefined;
  return a.lk === 1 && b.lk === 1 && typeof a.lb === "string" && a.lb === b.lb;
}

/** A link proof applies only to the same mailbox and signed request. */
export async function matchesLink<T extends { e: string }>(
  pending: CodeIntent,
  email: string,
  link: T | null,
  binding: (link: T) => Promise<string>,
): Promise<boolean> {
  return (
    link !== null &&
    link.e === email &&
    sameCodeIntent(pending, { lk: 1, lb: await binding(link) })
  );
}
