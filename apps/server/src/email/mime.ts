// Zero-dependency bounded RFC-5322 / MIME parser for inbound email capture (#5725).
// Operates directly on Uint8Array so binary PDF/image attachments are never corrupted
// by UTF-8 decoding. Bounds recursion depth, boundary length, total part count,
// and attachment decode size to resist MIME bombs and Worker OOM.

const MAX_MIME_DEPTH = 10;
const MAX_MIME_PARTS = 64;
const MAX_BOUNDARY_BYTES = 70; // RFC 2046 §5.1.1

const ALLOWED_ATTACHMENT_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  // Allow octet-stream so legitimate PDF/PNG parts with generic MIME can be
  // magic-byte checked in the service layer (still strictly size-capped).
  "application/octet-stream",
]);

const latin1Decoder = new TextDecoder("iso-8859-1");

// Precomputed byte-level base64 lookup table (-1 = ignore/ws, -2 = pad '=', >=0 = 6-bit value).
const B64_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 26; i++) {
  B64_LUT[65 + i] = i; // A-Z
  B64_LUT[97 + i] = 26 + i; // a-z
}
for (let i = 0; i < 10; i++) B64_LUT[48 + i] = 52 + i; // 0-9
B64_LUT[43] = 62; // +
B64_LUT[47] = 63; // /
B64_LUT[61] = -2; // =

export type ParsedHeader = {
  name: string; // lowercase
  value: string; // unfolded raw value
};

export type ParsedAttachment = {
  filename: string | null;
  contentType: string; // lowercase bare mime type
  disposition: "attachment" | "inline";
  content: Uint8Array;
};

export type ParseMimeOptions = {
  /** Skip decoding attachments whose size exceeds this cap. */
  maxAttachmentBytes?: number;
  /** Stop collecting attachments once this many have been decoded. */
  maxAttachments?: number;
};

export type ParsedEmail = {
  headers: ParsedHeader[];
  authenticationResults: string[];
  subject: string;
  fromRaw: string;
  /** Raw `From:` header count (to reject missing or duplicate `From:` headers). */
  fromHeaderCount: number;
  /** All bare email addresses extracted from the `From:` header(s). */
  fromAddresses: string[];
  /** Convenience first address when strictly present. */
  fromAddress: string | null;
  toRaw: string;
  toAddresses: string[];
  date: string | null;
  messageId: string | null;
  text: string | null;
  html: string | null;
  attachments: ParsedAttachment[];
  skippedAttachments: number;
  truncatedParts: boolean;
};

function findHeaderBodySplit(bytes: Uint8Array): {
  headerEnd: number;
  bodyStart: number;
} {
  for (let i = 0; i < bytes.length; i++) {
    if (
      bytes[i] === 13 &&
      bytes[i + 1] === 10 &&
      bytes[i + 2] === 13 &&
      bytes[i + 3] === 10
    ) {
      return { headerEnd: i, bodyStart: i + 4 };
    }
    if (bytes[i] === 10 && bytes[i + 1] === 10) {
      return { headerEnd: i, bodyStart: i + 2 };
    }
  }
  return { headerEnd: bytes.length, bodyStart: bytes.length };
}

function parseHeaders(headerBytes: Uint8Array): ParsedHeader[] {
  const raw = latin1Decoder.decode(headerBytes);
  if (!raw) return [];
  const lines = raw.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded[unfolded.length - 1] =
        `${unfolded[unfolded.length - 1]} ${line.trim()}`;
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  const out: ParsedHeader[] = [];
  for (const line of unfolded) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name) out.push({ name, value });
  }
  return out;
}

function firstHeader(headers: ParsedHeader[], name: string): string | null {
  for (const h of headers) {
    if (h.name === name) return h.value;
  }
  return null;
}

function allHeaders(headers: ParsedHeader[], name: string): string[] {
  const out: string[] = [];
  for (const h of headers) {
    if (h.name === name) out.push(h.value);
  }
  return out;
}

function decodeCharset(bytes: Uint8Array, charsetRaw?: string | null): string {
  const cs = (charsetRaw ?? "utf-8").trim().toLowerCase();
  const normalized =
    cs === "utf8" || cs === "us-ascii" || cs === "ascii"
      ? "utf-8"
      : cs === "latin1" || cs === "latin-1" || cs === "iso8859-1"
        ? "iso-8859-1"
        : cs;
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/**
 * Decode base64 directly from bytes into a pre-allocated Uint8Array (zero
 * intermediate string copies / atob peak). Returns `null` if decoded length
 * would exceed `maxBytes`.
 */
function decodeBase64Bytes(
  input: Uint8Array,
  maxBytes?: number,
): Uint8Array | null {
  const cap =
    maxBytes !== undefined
      ? Math.min(Math.floor((input.byteLength * 3) / 4) + 3, maxBytes + 1)
      : Math.floor((input.byteLength * 3) / 4) + 3;
  const out = new Uint8Array(Math.max(0, cap));
  let outLen = 0;
  let acc = 0;
  let bits = 0;

  for (let i = 0; i < input.byteLength; i++) {
    const code = input[i] as number;
    if (code >= 128) continue;
    const val = B64_LUT[code] as number;
    if (val === -2) break; // '=' padding
    if (val < 0) continue; // whitespace / non-base64
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (maxBytes !== undefined && outLen >= maxBytes) return null;
      out[outLen++] = (acc >>> bits) & 0xff;
    }
  }
  return out.subarray(0, outLen);
}

/** Fast conservative estimate of decoded base64 byte count (ignoring whitespace). */
function estimateBase64DecodedBytes(input: Uint8Array): number {
  let significant = 0;
  for (let i = 0; i < input.byteLength; i++) {
    const code = input[i] as number;
    if (code < 128 && (B64_LUT[code] as number) >= 0) significant++;
  }
  return Math.floor((significant * 3) / 4);
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/** Decode quoted-printable bytes using a pre-allocated Uint8Array. */
function decodeQuotedPrintableBytes(
  bytes: Uint8Array,
  underscoreAsSpace = false,
  maxBytes?: number,
): Uint8Array | null {
  const out = new Uint8Array(
    maxBytes !== undefined
      ? Math.min(bytes.byteLength, maxBytes)
      : bytes.byteLength,
  );
  let outLen = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (underscoreAsSpace && b === 95) {
      if (maxBytes !== undefined && outLen >= maxBytes) return null;
      out[outLen++] = 32;
      continue;
    }
    if (b === 61 /* = */) {
      if (bytes[i + 1] === 13 && bytes[i + 2] === 10) {
        i += 2;
        continue;
      }
      if (bytes[i + 1] === 10) {
        i += 1;
        continue;
      }
      const hi = hexVal(bytes[i + 1] ?? -1);
      const lo = hexVal(bytes[i + 2] ?? -1);
      if (hi >= 0 && lo >= 0) {
        if (maxBytes !== undefined && outLen >= maxBytes) return null;
        out[outLen++] = (hi << 4) | lo;
        i += 2;
        continue;
      }
    }
    if (maxBytes !== undefined && outLen >= maxBytes) return null;
    out[outLen++] = b;
  }
  return out.subarray(0, outLen);
}

function decodeTransferEncoding(
  body: Uint8Array,
  encodingRaw: string | null,
  maxBytes?: number,
): Uint8Array | null {
  const enc = (encodingRaw ?? "7bit").trim().toLowerCase();
  if (enc === "base64") {
    if (maxBytes !== undefined && estimateBase64DecodedBytes(body) > maxBytes) {
      return null;
    }
    return decodeBase64Bytes(body, maxBytes);
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintableBytes(body, false, maxBytes);
  }
  if (maxBytes !== undefined && body.byteLength > maxBytes) return null;
  return body;
}

const ENCODED_WORD_RE = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g;

/** Decode RFC-2047 encoded words in header values (e.g. `=?UTF-8?Q?...?=`). */
export function decodeEncodedWords(input: string): string {
  if (!input.includes("=?")) return input;
  // RFC 2047 §6.2: linear whitespace between adjacent encoded words is ignored.
  const collapsed = input.replace(/(\?=)\s+(=\?)/g, "$1$2");
  return collapsed.replace(
    ENCODED_WORD_RE,
    (full, charset: string, enc: string, text: string) => {
      try {
        const lower = enc.toLowerCase();
        const encoded = new TextEncoder().encode(text);
        const bytes =
          lower === "b"
            ? decodeBase64Bytes(encoded)
            : decodeQuotedPrintableBytes(encoded, true);
        if (!bytes) return full;
        return decodeCharset(bytes, charset);
      } catch {
        return full;
      }
    },
  );
}

type HeaderParams = {
  value: string;
  params: Map<string, string>;
};

/** Parse a structured MIME header like `multipart/mixed; boundary="abc"`. */
function parseParameterizedHeader(raw: string): HeaderParams {
  const params = new Map<string, string>();
  const segments: string[] = [];
  let cur = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());

  const value = (segments[0] ?? "").trim().toLowerCase();
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i] as string;
    const eq = seg.indexOf("=");
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim().toLowerCase();
    let val = seg.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    params.set(key, val);
  }
  return { value, params };
}

function decodeRfc2231Value(raw: string): string {
  const first = raw.indexOf("'");
  const second = first >= 0 ? raw.indexOf("'", first + 1) : -1;
  if (first >= 0 && second >= 0) {
    const charset = raw.slice(0, first) || "utf-8";
    const encoded = raw.slice(second + 1);
    const bytes = new Uint8Array(encoded.length);
    let outLen = 0;
    for (let i = 0; i < encoded.length; i++) {
      if (encoded[i] === "%") {
        const hi = hexVal(encoded.charCodeAt(i + 1));
        const lo = hexVal(encoded.charCodeAt(i + 2));
        if (hi >= 0 && lo >= 0) {
          bytes[outLen++] = (hi << 4) | lo;
          i += 2;
          continue;
        }
      }
      bytes[outLen++] = encoded.charCodeAt(i) & 0xff;
    }
    return decodeCharset(bytes.subarray(0, outLen), charset);
  }
  return raw;
}

function extractFilename(
  ct: HeaderParams,
  cd: HeaderParams | null,
): string | null {
  const raw =
    cd?.params.get("filename*") ??
    cd?.params.get("filename") ??
    ct.params.get("name*") ??
    ct.params.get("name") ??
    null;
  if (!raw) return null;
  if (
    cd?.params.has("filename*") ||
    (!cd?.params.has("filename") && ct.params.has("name*"))
  ) {
    return decodeRfc2231Value(raw).trim() || null;
  }
  return decodeEncodedWords(raw).trim() || null;
}

/** Match `--boundary` strictly at a line start (index 0 or immediately after `\n`). */
function findBoundaryAtLineStart(
  haystack: Uint8Array,
  marker: Uint8Array,
  from = 0,
): number {
  const end = haystack.length - marker.length;
  outer: for (let i = from; i <= end; i++) {
    if (i !== 0 && haystack[i - 1] !== 10 /* \n */) continue;
    for (let j = 0; j < marker.length; j++) {
      if (haystack[i + j] !== marker[j]) continue outer;
    }
    // RFC 2046: boundary line ends with optional `--`, optional LWSP, then CRLF/LF/EOF.
    let k = i + marker.length;
    const closing = haystack[k] === 45 && haystack[k + 1] === 45;
    if (closing) k += 2;
    while (haystack[k] === 32 || haystack[k] === 9) k++;
    if (
      k === haystack.length ||
      haystack[k] === 10 ||
      (haystack[k] === 13 && haystack[k + 1] === 10)
    ) {
      return i;
    }
  }
  return -1;
}

function splitMultipart(
  body: Uint8Array,
  boundary: string,
  maxParts: number,
): { parts: Uint8Array[]; truncated: boolean } {
  const boundaryBytes = new TextEncoder().encode(boundary);
  if (
    boundaryBytes.byteLength === 0 ||
    boundaryBytes.byteLength > MAX_BOUNDARY_BYTES
  ) {
    return { parts: [], truncated: false };
  }
  const marker = new Uint8Array(2 + boundaryBytes.byteLength);
  marker[0] = 45;
  marker[1] = 45;
  marker.set(boundaryBytes, 2);

  const parts: Uint8Array[] = [];
  let truncated = false;
  let pos = findBoundaryAtLineStart(body, marker, 0);
  while (pos >= 0) {
    let after = pos + marker.length;
    if (body[after] === 45 && body[after + 1] === 45) break;
    while (body[after] === 32 || body[after] === 9) after++;
    if (body[after] === 13 && body[after + 1] === 10) after += 2;
    else if (body[after] === 10) after += 1;

    const next = findBoundaryAtLineStart(body, marker, after);
    if (next < 0) break;

    if (parts.length >= maxParts) {
      truncated = true;
      break;
    }

    let partEnd = next;
    if (body[partEnd - 2] === 13 && body[partEnd - 1] === 10) partEnd -= 2;
    else if (body[partEnd - 1] === 10) partEnd -= 1;

    if (partEnd >= after) {
      parts.push(body.subarray(after, partEnd));
    }
    pos = next;
  }
  return { parts, truncated };
}

/**
 * Strip RFC 5322 quoted strings and parenthesized comments so a display name
 * like `"Fake <alice@example.com>" <attacker@evil.com>` cannot spoof `<addr>`.
 */
function stripQuotedAndComments(input: string): string {
  let out = "";
  let inQuotes = false;
  let commentDepth = 0;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inQuotes || commentDepth > 0)) {
      escaped = true;
      continue;
    }
    if (commentDepth === 0 && ch === '"') {
      inQuotes = !inQuotes;
      out += " ";
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        commentDepth++;
        out += " ";
        continue;
      }
      if (ch === ")" && commentDepth > 0) {
        commentDepth--;
        out += " ";
        continue;
      }
    }
    if (!inQuotes && commentDepth === 0) {
      out += ch;
    }
  }
  return out;
}

/** Extract bare email addresses from a header like `Alice <a@x.com>, b@y.com`. */
export function extractEmailAddresses(raw: string): string[] {
  const decoded = decodeEncodedWords(raw);
  const segments: string[] = [];
  let cur = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < decoded.length; i++) {
    const ch = decoded[i] as string;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === "," && !inQuotes) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());

  const out: string[] = [];
  for (const seg of segments) {
    // Strip quoted display names & comments BEFORE matching <...> so
    // `"Fake <alice@example.com>" <attacker@evil.com>` resolves to attacker@evil.com.
    const unquoted = stripQuotedAndComments(seg).trim();
    const angle = /<([^<>@\s]+@[^<>@\s]+)>/.exec(unquoted);
    if (angle?.[1]) {
      out.push(angle[1].trim());
      continue;
    }
    const bare = /^([^\s<>",;:@]+@[^\s<>",;:@]+)$/.exec(unquoted);
    if (bare?.[1]) {
      out.push(bare[1].trim());
      continue;
    }
    const fallback = /([^\s<>",;:@]+@[^\s<>",;:@]+)/.exec(unquoted);
    if (fallback?.[1]) out.push(fallback[1].trim());
  }
  return out;
}

export function parseMimeEmail(
  raw: Uint8Array,
  opts: ParseMimeOptions = {},
): ParsedEmail {
  const { headerEnd, bodyStart } = findHeaderBodySplit(raw);
  const headers = parseHeaders(raw.subarray(0, headerEnd));
  const body = raw.subarray(bodyStart);

  const fromHeaderValues = allHeaders(headers, "from");
  const fromAddresses = fromHeaderValues.flatMap((v) =>
    extractEmailAddresses(v),
  );
  const fromRawDecoded =
    fromHeaderValues.length > 0
      ? decodeEncodedWords(fromHeaderValues[0] as string)
      : "";

  const result: ParsedEmail = {
    headers,
    authenticationResults: allHeaders(headers, "authentication-results"),
    subject: decodeEncodedWords(firstHeader(headers, "subject") ?? ""),
    fromRaw: fromRawDecoded,
    fromHeaderCount: fromHeaderValues.length,
    fromAddresses,
    fromAddress: fromAddresses[0] ?? null,
    toRaw: decodeEncodedWords(firstHeader(headers, "to") ?? ""),
    toAddresses: [],
    date: firstHeader(headers, "date"),
    messageId: firstHeader(headers, "message-id"),
    text: null,
    html: null,
    attachments: [],
    skippedAttachments: 0,
    truncatedParts: false,
  };

  result.toAddresses = extractEmailAddresses(result.toRaw);

  let seenParts = 0;

  const walk = (
    partHeaders: ParsedHeader[],
    partBody: Uint8Array,
    depth: number,
  ) => {
    if (depth > MAX_MIME_DEPTH || seenParts >= MAX_MIME_PARTS) {
      result.truncatedParts = true;
      return;
    }
    seenParts++;

    const ctRaw =
      firstHeader(partHeaders, "content-type") ?? "text/plain; charset=utf-8";
    const ct = parseParameterizedHeader(ctRaw);
    const cdRaw = firstHeader(partHeaders, "content-disposition");
    const cd = cdRaw ? parseParameterizedHeader(cdRaw) : null;
    const transferEncoding = firstHeader(
      partHeaders,
      "content-transfer-encoding",
    );

    if (ct.value.startsWith("multipart/")) {
      const boundary = ct.params.get("boundary");
      if (!boundary) return;
      const remaining = MAX_MIME_PARTS - seenParts;
      if (remaining <= 0) {
        result.truncatedParts = true;
        return;
      }
      const { parts: children, truncated } = splitMultipart(
        partBody,
        boundary,
        remaining,
      );
      if (truncated) result.truncatedParts = true;
      for (const childBytes of children) {
        const split = findHeaderBodySplit(childBytes);
        const childHeaders = parseHeaders(
          childBytes.subarray(0, split.headerEnd),
        );
        const childBody = childBytes.subarray(split.bodyStart);
        walk(childHeaders, childBody, depth + 1);
      }
      return;
    }

    const filename = extractFilename(ct, cd);
    const disposition =
      cd?.value === "attachment"
        ? "attachment"
        : cd?.value === "inline"
          ? "inline"
          : null;

    const isExplicitAttachment =
      disposition === "attachment" ||
      (disposition === "inline" && filename !== null) ||
      (ct.value !== "text/plain" && ct.value !== "text/html");

    if (isExplicitAttachment) {
      // Skip disallowed MIME types and excess/oversized attachments BEFORE
      // decoding base64 or quoted-printable to protect Worker memory & CPU.
      if (
        !ALLOWED_ATTACHMENT_TYPES.has(ct.value) ||
        (opts.maxAttachments !== undefined &&
          result.attachments.length >= opts.maxAttachments)
      ) {
        result.skippedAttachments++;
        return;
      }
      const decoded = decodeTransferEncoding(
        partBody,
        transferEncoding,
        opts.maxAttachmentBytes,
      );
      if (!decoded || decoded.byteLength === 0) {
        result.skippedAttachments++;
        return;
      }
      result.attachments.push({
        filename,
        contentType: ct.value || "application/octet-stream",
        disposition: disposition === "inline" ? "inline" : "attachment",
        content: decoded,
      });
      return;
    }

    const decoded = decodeTransferEncoding(partBody, transferEncoding);
    if (!decoded) return;
    const charset = ct.params.get("charset");
    if (ct.value === "text/plain") {
      if (result.text === null) result.text = decodeCharset(decoded, charset);
      return;
    }
    if (ct.value === "text/html") {
      if (result.html === null) result.html = decodeCharset(decoded, charset);
    }
  };

  walk(headers, body, 0);
  return result;
}
