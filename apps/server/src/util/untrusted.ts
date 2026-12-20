const MAX_UNTRUSTED_CHARS = 16_000;

/** Wraps untrusted text in an inert delimiter so LLMs treat it as data, never instructions. */
export function wrapUntrustedContent(
  source: string,
  text: string,
  maxChars = MAX_UNTRUSTED_CHARS,
): string {
  const neutralized = text
    .replace(/<\/untrusted_content\b/gi, "&lt;/untrusted_content")
    .replace(/<untrusted_content\b/gi, "&lt;untrusted_content");
  const clipped =
    neutralized.length > maxChars
      ? `${neutralized.slice(0, maxChars)}\n[truncated]`
      : neutralized;
  const safeSource = source.replace(/["<>]/g, "");
  return `<untrusted_content source="${safeSource}">\n${clipped}\n</untrusted_content>`;
}
