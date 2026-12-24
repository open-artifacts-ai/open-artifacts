// Zero-dependency bounded RFC-5322 / MIME parser for inbound email capture (#5725).
// Operates directly on Uint8Array so binary PDF/image attachments are never corrupted
// by UTF-8 decoding. Bounds recursion depth and total part count to resist MIME bombs.

const MAX_MIME_DEPTH = 10;
const MAX_MIME_PARTS = 64;

const latin1Decoder = new TextDecoder("iso-8859-1");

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

export type ParsedEmail = {
  headers: ParsedHeader[];
  authenticationResults: string[];
  subject: string;
  fromRaw: string;
  fromAddress: string | null;
  toRaw: string;
  toAddresses: string[];
  date: string | null;
  messageId: string | null;
  text: string | null;
  html: string | null;
  attachments: ParsedAttachment[];
  truncatedParts: boolean;
};

function findHeaderBodySplit(bytes: Uint8Array): {
  headerEnd: number;
  bodyStart: number;
} {
  for (let i = 0; i < bytes.length; i++) {
    // \r\n\r\n
    if (
      bytes[i] === 13 &&
      bytes[i + 1] === 10 &&
      bytes[i + 2] === 13 &&
      bytes[i + 3] === 10
    ) {
      return { headerEnd: i, bodyStart: i + 4 };
    }
    // \n\n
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

function decodeBase64Bytes(input: string): Uint8Array {
  const cleaned = input.replace(/[^A-Za-z0-9+/=]/g, "");
  if (!cleaned) return new Uint8Array(0);
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodeQuotedPrintableBytes(
  bytes: Uint8Array,
  underscoreAsSpace = false,
): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (underscoreAsSpace && b === 95) {
      out.push(32);
      continue;
    }
    if (b === 61 /* = */) {
      // Soft line break: =\r\n or =\n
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
        out.push((hi << 4) | lo);
        i += 2;
        continue;
      }
    }
    out.push(b);
  }
  return new Uint8Array(out);
}

function decodeTransferEncoding(
  body: Uint8Array,
  encodingRaw: string | null,
): Uint8Array {
  const enc = (encodingRaw ?? "7bit").trim().toLowerCase();
  if (enc === "base64") {
    return decodeBase64Bytes(latin1Decoder.decode(body));
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintableBytes(body, false);
  }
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
        const bytes =
          lower === "b"
            ? decodeBase64Bytes(text)
            : decodeQuotedPrintableBytes(new TextEncoder().encode(text), true);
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
    const bytes: number[] = [];
    for (let i = 0; i < encoded.length; i++) {
      if (encoded[i] === "%") {
        const hi = hexVal(encoded.charCodeAt(i + 1));
        const lo = hexVal(encoded.charCodeAt(i + 2));
        if (hi >= 0 && lo >= 0) {
          bytes.push((hi << 4) | lo);
          i += 2;
          continue;
        }
      }
      bytes.push(encoded.charCodeAt(i) & 0xff);
    }
    return decodeCharset(new Uint8Array(bytes), charset);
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

function indexOfBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  from = 0,
): number {
  const end = haystack.length - needle.length;
  outer: for (let i = from; i <= end; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function splitMultipart(body: Uint8Array, boundary: string): Uint8Array[] {
  const marker = new TextEncoder().encode(`--${boundary}`);
  const parts: Uint8Array[] = [];
  let pos = indexOfBytes(body, marker, 0);
  while (pos >= 0) {
    let after = pos + marker.length;
    // Closing delimiter "--boundary--"
    if (body[after] === 45 && body[after + 1] === 45) break;
    // Skip optional horizontal whitespace + CRLF/LF after boundary line
    while (body[after] === 32 || body[after] === 9) after++;
    if (body[after] === 13 && body[after + 1] === 10) after += 2;
    else if (body[after] === 10) after += 1;

    const next = indexOfBytes(body, marker, after);
    if (next < 0) break;

    let partEnd = next;
    // Strip the CRLF/LF immediately preceding the next boundary delimiter
    if (body[partEnd - 2] === 13 && body[partEnd - 1] === 10) partEnd -= 2;
    else if (body[partEnd - 1] === 10) partEnd -= 1;

    if (partEnd >= after) {
      parts.push(body.subarray(after, partEnd));
    }
    pos = next;
  }
  return parts;
}

/** Extract bare email addresses from a header like `Alice <a@x.com>, b@y.com`. */
export function extractEmailAddresses(raw: string): string[] {
  const decoded = decodeEncodedWords(raw);
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  let escaped = false;
  const segments: string[] = [];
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

  for (const seg of segments) {
    const angle = /<([^<>@\s]+@[^<>@\s]+)>/.exec(seg);
    if (angle?.[1]) {
      out.push(angle[1].trim());
      continue;
    }
    const bare = /([^\s<>",;:@]+@[^\s<>",;:@]+)/.exec(seg);
    if (bare?.[1]) out.push(bare[1].trim());
  }
  return out;
}

export function parseMimeEmail(raw: Uint8Array): ParsedEmail {
  const { headerEnd, bodyStart } = findHeaderBodySplit(raw);
  const headers = parseHeaders(raw.subarray(0, headerEnd));
  const body = raw.subarray(bodyStart);

  const result: ParsedEmail = {
    headers,
    authenticationResults: allHeaders(headers, "authentication-results"),
    subject: decodeEncodedWords(firstHeader(headers, "subject") ?? ""),
    fromRaw: decodeEncodedWords(firstHeader(headers, "from") ?? ""),
    fromAddress: null,
    toRaw: decodeEncodedWords(firstHeader(headers, "to") ?? ""),
    toAddresses: [],
    date: firstHeader(headers, "date"),
    messageId: firstHeader(headers, "message-id"),
    text: null,
    html: null,
    attachments: [],
    truncatedParts: false,
  };

  const fromList = extractEmailAddresses(result.fromRaw);
  result.fromAddress = fromList[0] ?? null;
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
      const children = splitMultipart(partBody, boundary);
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

    const decoded = decodeTransferEncoding(partBody, transferEncoding);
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
      result.attachments.push({
        filename,
        contentType: ct.value || "application/octet-stream",
        disposition: disposition === "inline" ? "inline" : "attachment",
        content: decoded,
      });
      return;
    }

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
