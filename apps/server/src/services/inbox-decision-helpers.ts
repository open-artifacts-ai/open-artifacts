import type { CommentAuthor } from "@oa/shared";

export async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        const item = items[idx];
        if (item !== undefined) await fn(item);
      }
    },
  );
  await Promise.all(workers);
}

export function threadParam(href: string): string {
  try {
    return new URL(href, "https://oa.local").searchParams.get("thread") ?? "";
  } catch {
    return "";
  }
}

export function stripAskPrefix(
  text: string,
  actor: CommentAuthor | null,
): string {
  if (actor) {
    const prefix = `${actor.name} asks: `;
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  return text;
}
