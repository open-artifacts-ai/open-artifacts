const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const SAFE_SCHEMES = new Set(["http", "https", "mailto"]);

/**
 * Only http(s), mailto and relative URLs survive; everything else
 * (javascript:, data:, …) is dropped. Shared by the viewer's Markdown renderer
 * (packages/render) and the site host's (#3313), which must not load Shiki.
 */
export function isSafeUrl(url: string): boolean {
  // Browsers ignore ASCII whitespace and control characters inside a scheme.
  let clean = "";
  for (const ch of url) {
    const c = ch.charCodeAt(0);
    if (c > 0x20 && (c < 0x7f || c > 0x9f)) clean += ch;
  }
  const m = SCHEME.exec(clean);
  if (!m) return true;
  return SAFE_SCHEMES.has((m[1] as string).toLowerCase());
}
