import { b64urlDecode } from "../util/crypto.js";

// DER prefix of a PKCS#8 Ed25519 private key (RFC 8410); 16 + 32 bytes.
const PKCS8_ED25519 = [
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04,
  0x22, 0x04, 0x20,
];

/** A PKCS#8 Ed25519 private key (base64url): the broker signing key's shape. */
export function isEd25519Pkcs8(v: string): boolean {
  const raw = b64urlDecode(v);
  return (
    raw !== null &&
    raw.length === PKCS8_ED25519.length + 32 &&
    PKCS8_ED25519.every((b, i) => raw[i] === b)
  );
}
