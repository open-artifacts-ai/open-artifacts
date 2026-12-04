/** Use the same word boundaries and folding for stored words and queries. */
export function keywords(text: string): string[] {
  return (
    text
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

export function indexedKeywords(
  question: string | null,
  text: string,
): string[] {
  return [...new Set(keywords(`${question ?? ""} ${text}`))];
}
