// #6108: R2 blob storage helpers for per-member Assistant custom avatars.
// Kept inside src/page-reads/ so all env.FILES access stays behind the
// page-reads module boundary (docs/design/page-reads.md).
import type { Env } from "../env.js";

export async function putAssistantAvatarBlob(
  env: Env,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  await env.FILES.put(key, bytes, {
    httpMetadata: { contentType },
  });
}

export async function getAssistantAvatarBlob(
  env: Env,
  key: string,
): Promise<{ body: ReadableStream; size: number } | null> {
  const obj = await env.FILES.get(key);
  if (!obj?.body) return null;
  return { body: obj.body, size: obj.size };
}

export async function deleteAssistantAvatarBlob(
  env: Env,
  key: string,
): Promise<void> {
  await env.FILES.delete(key);
}
