// Decoders may tolerate missing terminators or render only the first
// frame. Check the container's boundaries before asking it to decode pixels.
function pngContainer(bytes: Uint8Array, view: DataView) {
  let hasData = false;
  for (
    let offset = 8, chunks = 0;
    offset + 12 <= bytes.length && chunks < 4096;
    chunks++
  ) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const end = offset + length + 12;
    if (end > bytes.length) return false;
    if (offset === 8 && (type !== 0x49484452 || length !== 13)) return false; // IHDR
    if (offset !== 8 && type === 0x49484452) return false; // duplicate IHDR
    if (type === 0x6163544c) return false; // acTL, animated PNG
    if (type === 0x49444154 && length) hasData = true; // IDAT
    if (type === 0x49454e44)
      return hasData && length === 0 && end === bytes.length; // IEND
    offset = end;
  }
  return false;
}

function jpegContainer(bytes: Uint8Array, view: DataView) {
  let scan = false;
  let hasScan = false;
  let segments = 0;
  for (let offset = 2; offset < bytes.length; ) {
    if (scan) {
      offset = bytes.indexOf(0xff, offset);
      if (offset < 0) return false;
    }
    if (bytes[offset++] !== 0xff) return false;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) continue;
    if (++segments > 4096) return false;
    if (marker === 0xd9) return hasScan; // EOI
    if (marker === 0x01) continue; // TEM
    if (!marker || marker === 0xd8 || offset + 2 > bytes.length) return false;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) return false;
    scan = marker === 0xda; // SOS
    hasScan ||= scan;
    offset += length;
  }
  return false;
}

function webpContainer(bytes: Uint8Array, view: DataView) {
  if (bytes.length < 20 || view.getUint32(4, true) + 8 !== bytes.length)
    return false;
  let hasData = false;
  let offset = 12;
  for (let chunks = 0; offset + 8 <= bytes.length && chunks < 4096; chunks++) {
    const type = view.getUint32(offset);
    const length = view.getUint32(offset + 4, true);
    const end = offset + 8 + length + (length & 1);
    if (end > bytes.length) return false;
    // VP8X animation flag, ANIM, ANMF
    if (
      (type === 0x56503858 && (length !== 10 || bytes[offset + 8] & 2)) ||
      type === 0x414e494d ||
      type === 0x414e4d46
    )
      return false;
    if ((type === 0x56503820 || type === 0x5650384c) && length) hasData = true; // VP8 / VP8L
    offset = end;
  }
  return hasData && offset === bytes.length;
}

/** Cheap framing check before decoding. The caller verifies the MIME signature. */
export function hasCompleteDesignImage(
  bytes: Uint8Array,
  type: string,
): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "image/png") return pngContainer(bytes, view);
  if (type === "image/jpeg") return jpegContainer(bytes, view);
  return type === "image/webp" && webpContainer(bytes, view);
}
