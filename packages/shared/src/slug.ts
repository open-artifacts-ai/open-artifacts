/** Maximum length of an artifact URL slug (#3997 Slice 2). */
export const SLUG_MAX_LENGTH = 64;

/** Fallback slug when a title contains no ASCII alphanumeric characters. */
export const SLUG_FALLBACK = "untitled";

/** Valid slug shape: lowercase ASCII alphanumeric segments separated by single hyphens. */
export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True when `value` is a valid normalized artifact slug (1..64 chars, `[a-z0-9-]`). */
export function isValidSlug(value: string): boolean {
  return (
    value.length >= 1 && value.length <= SLUG_MAX_LENGTH && SLUG_RE.test(value)
  );
}

/**
 * Derive a deterministic, URL-safe lowercase ASCII slug from an artifact title:
 * strips diacritics and symbols, collapses hyphens, truncates to 64 chars, and
 * falls back to `untitled` when empty.
 */
export function slugify(title: string): string {
  const normalized = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/g, "");
  return normalized || SLUG_FALLBACK;
}

/**
 * Append `-${suffix}` to `base`, truncating `base` if needed so the result
 * stays within `SLUG_MAX_LENGTH` and has no trailing/double hyphens.
 */
export function withSlugSuffix(base: string, suffix: string): string {
  const cleanSuffix = suffix
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, SLUG_MAX_LENGTH - 2);
  if (!cleanSuffix) return slugify(base);
  const maxBase = Math.max(1, SLUG_MAX_LENGTH - 1 - cleanSuffix.length);
  const cleanBase =
    slugify(base).slice(0, maxBase).replace(/-+$/g, "") ||
    SLUG_FALLBACK.slice(0, maxBase);
  return `${cleanBase}-${cleanSuffix}`;
}

/** Relative path for a slugged artifact URL: `/@<handle>/<slug>`. */
export function slugPath(handle: string, slug: string): string {
  return `/@${handle.toLowerCase()}/${slug}`;
}
