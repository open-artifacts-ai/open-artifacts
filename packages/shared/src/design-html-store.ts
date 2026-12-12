import {
  type DesignHtmlFileRef,
  type DesignHtmlFiles,
  designHtmlBlobPath,
} from "./design.js";

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** SHA-256 of a body's UTF-8 bytes, the same bytes that get stored. */
export async function designHtmlSha256(html: string): Promise<string> {
  return hex(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(html)),
  );
}

/** Turn authored HTML (by logical src) into references plus one blob per distinct body. */
export async function storeDesignHtmlFiles(files: DesignHtmlFiles): Promise<{
  refs: Record<string, DesignHtmlFileRef>;
  blobs: Record<string, string>;
}> {
  const encoder = new TextEncoder();
  const refs: Record<string, DesignHtmlFileRef> = {};
  const blobs: Record<string, string> = {};
  const byBody = new Map<string, DesignHtmlFileRef>();
  for (const [src, html] of Object.entries(files)) {
    let ref = byBody.get(html);
    if (!ref) {
      ref = {
        file: designHtmlBlobPath(await designHtmlSha256(html)),
        bytes: encoder.encode(html).length,
      };
      byBody.set(html, ref);
      blobs[ref.file] = html;
    }
    refs[src] = ref;
  }
  return { refs, blobs };
}
