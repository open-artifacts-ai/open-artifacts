// Self-contained (no imports) so scripts/setup can run it under node's type
// stripping and @oa/provision can import it from @oa/shared.
// Same pattern as ids.ts isId (kept in sync by packages/shared tests).
const ID_RE = /^[1-9A-HJ-NP-Za-km-z]{16}$/;
const isId = (s: string) => ID_RE.test(s);

export type Tunable = {
  /** Why a value is invalid; undefined when it is fine. The empty value (clear) is always allowed. */
  check: (value: string) => string | undefined;
};

const ORIGIN =
  /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?::(\d{1,5}))?$/i;
const portOk = (p?: string) =>
  p === undefined || (Number(p) >= 1 && Number(p) <= 65535);
const originOk = (o: string) => {
  const m = ORIGIN.exec(o);
  return Boolean(m) && portOk(m?.[2]);
};
/** A bare hostname as it appears in a URL: lowercase labels, dots, optional IPv6 brackets. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/;
const hostOk = (h: string) => HOST.test(h);

const int =
  (min: number, max = Number.MAX_SAFE_INTEGER) =>
  (v: string) => {
    const n = /^[1-9]\d*$/.test(v) ? Number(v) : Number.NaN;
    if (!(n >= min && n <= max))
      return max === Number.MAX_SAFE_INTEGER
        ? `expected a positive integer`
        : `expected an integer from ${min} to ${max}`;
  };

/** The optional Worker vars setup keeps across deploys: one validator per name. */
export const TUNABLES: Record<string, Tunable> = {
  PUBLIC_HOME: {
    check: (v) => (v === "" || isId(v) ? undefined : "expected an artifact id"),
  },
  EMBED_ORIGINS: {
    check: (v) =>
      v === "" || v.split(",").every(originOk)
        ? undefined
        : "expected comma-separated https://host[:port] origins (port 1-65535; no paths, wildcards or spaces)",
  },
  // #3313: the custom-domain hosts the Worker answers with a site (the
  // Cloudflare Custom Domains attached to it). Hostnames only, no scheme.
  SITE_HOSTS: {
    check: (v) =>
      v === "" || v.split(",").every(hostOk)
        ? undefined
        : "expected comma-separated lowercase hostnames (no scheme, path, port or spaces)",
  },
  EMBED_ALLOW_SAME_SITE: {
    check: (v) => (v === "1" ? undefined : 'expected "1" (or empty to clear)'),
  },
  ANON_WRITES_PER_MIN: { check: int(1, 600) },
  DATA_DOC_BYTES: { check: int(1) },
  DATA_DAILY_WRITES: { check: int(1) },
  // Hosted free-plan caps (self-serve billing): unset means off.
  FREE_STORAGE_BYTES: { check: int(1) },
  FREE_DATA_DOCS: { check: int(1) },
  FREE_DATA_DAILY_WRITES: { check: int(1) },
  FREE_DATA_DAILY_WRITES_TOTAL: { check: int(1) },
  // #2458: hosted Team audit log window in days (0..400; 0 = Business-only).
  AUDIT_TEAM_WINDOW_DAYS: {
    check: (v) =>
      /^(?:0|[1-9]\d*)$/.test(v) && Number(v) <= 400
        ? undefined
        : "expected an integer from 0 to 400",
  },
  // #1008: OAuth provider store mode (kv, dual, d1). Kept across deploys so
  // installs migrated to dual or d1 never drop back to kv on --upgrade.
  OAUTH_STORE: {
    check: (v) =>
      v === "kv" || v === "dual" || v === "d1"
        ? undefined
        : 'expected "kv", "dual", or "d1" (or empty to clear)',
  },
  // #5463: optional Cloudflare AI Gateway ID preserved across oa:setup upgrades.
  AI_GATEWAY_ID: {
    check: (v) =>
      /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/i.test(v)
        ? undefined
        : "expected a gateway id (1-64 letters, digits, hyphens, or underscores; start and end with a letter or digit)",
  },
  // #4367: FLAG_OVERRIDES kept across deploys so a dashboard-set value
  // survives oa:setup --upgrade. Format: comma-separated key or key=value.
  FLAG_OVERRIDES: {
    check: (v) => {
      let count = 0;
      for (const part of v.split(",")) {
        const item = part.trim();
        if (!item) continue;
        count++;
        const eq = item.indexOf("=");
        const key = (eq === -1 ? item : item.slice(0, eq)).trim();
        if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)*$/i.test(key))
          return `invalid key ${JSON.stringify(key)}: expected dotted flag names like design.enabled`;
        if (eq !== -1) {
          const val = item.slice(eq + 1).trim();
          if (val !== "" && !/^(1|0|true|false|on|off|yes|no)$/i.test(val))
            return `invalid value ${JSON.stringify(val)} for ${key}: expected true/false (or 1/0, on/off, yes/no)`;
        }
      }
      if (count === 0)
        return "expected comma-separated flag names like labs.early_access";
    },
  },
};

/** The canonical form of a valid value: EMBED_ORIGINS gets lowercase hosts, no :443, no duplicates. */
export function normalizeVar(name: string, value: string): string {
  // #3313: lowercase, de-duplicated, trimmed: SITE_HOSTS is compared to a hostname.
  if (name === "SITE_HOSTS") {
    if (value === "") return value;
    const hosts = value
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    return [...new Set(hosts)].join(",");
  }
  if (name !== "EMBED_ORIGINS" || value === "") return value;
  const seen = new Set<string>();
  for (const o of value.split(",")) {
    const m = ORIGIN.exec(o);
    if (!m) return value;
    const port = m[2] === undefined ? "" : String(Number(m[2]));
    seen.add(
      `https://${(m[1] as string).toLowerCase()}${port && port !== "443" ? `:${port}` : ""}`,
    );
  }
  return [...seen].join(",");
}
