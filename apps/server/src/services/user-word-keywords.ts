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

// Query-only expansion keeps stored terms, guest masking and old projections
// intact. Keep an all-stopword query searchable (e.g. "IT" or "NOT").
const QUESTION_WORDS = new Set(
  "a about an and are as at be been by can could did do does first for from had has have how i in into is it my of on or our should that the their this to was we were what when where which who why will with would you your".split(
    " ",
  ),
);

// Expand common English inflections into exact index probes. In particular,
// don't turn an interior "pin" into an unrestricted prefix like "pineapple".
function inflections(term: string): string[] {
  if (!/^[a-z]{3,}$/.test(term)) return [term];
  let base = term;
  if (/.(ies|ied)$/.test(term)) base = `${term.slice(0, -3)}y`;
  else if (/(?:ches|shes|sses|xes|zes)$/.test(term)) base = term.slice(0, -2);
  else if (/[^sui]s$/.test(term)) base = term.slice(0, -1);
  else if (/.{3,}(ed|ing)$/.test(term)) {
    base = term.replace(/(ed|ing)$/, "").replace(/([bdgmnprt])\1$/, "$1");
  }
  if (base.length < 3) return [term];
  const forms = new Set([term, base]);
  forms.add(base + (/(ch|sh|s|x|z)$/.test(base) ? "es" : "s"));
  if (/[^aeiou]y$/.test(base)) {
    forms.add(`${base.slice(0, -1)}ies`);
    forms.add(`${base.slice(0, -1)}ied`);
  }
  const root = base.replace(/([^e])e$/, "$1");
  forms.add(`${root}ed`);
  forms.add(`${root}ing`);
  if (base !== term && /(ed|ing)$/.test(term)) forms.add(`${base}e`);
  if (/[^aeiou][aeiou][bdgmnprt]$/.test(base)) {
    forms.add(`${base + base.at(-1)}ed`);
    forms.add(`${base + base.at(-1)}ing`);
  }
  return [...forms];
}

export function queryKeywords(query: string) {
  const tokens = keywords(query);
  const content = tokens.filter((t) => !QUESTION_WORDS.has(t));
  const terms = [...new Set(content.length ? content : tokens)].slice(0, 16);
  return terms.map((term) => ({
    forms: inflections(term),
    prefix: term === tokens.at(-1) && !/^\d+$/.test(term) ? term : undefined,
  }));
}
