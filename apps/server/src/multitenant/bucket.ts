import { b64urlDecode, b64urlEncode } from "../util/crypto.js";

export function tenantBucket(
  bucket: R2Bucket,
  installId: string,
  secret: string,
): R2Bucket {
  const root = `${installId}/`;
  function key(path: string) {
    if (
      typeof path !== "string" ||
      path.startsWith("/") ||
      path.includes("\\") ||
      path.includes("\0") ||
      path.split("/").some((part) => part === ".." || part === ".")
    )
      throw new Error("Invalid workspace path");
    return root + path;
  }
  function relative(path: string) {
    if (!path.startsWith(root)) throw new Error("Foreign workspace object");
    return path.slice(root.length);
  }
  // R2Object methods and accessors require a native receiver.
  function object<T extends R2Object | null>(value: T): T {
    if (!value) return value;
    const name = relative(value.key);
    return new Proxy(value, {
      get(target, p) {
        if (p === "key") return name;
        const v = Reflect.get(target, p, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }
  function multipart(upload: R2MultipartUpload): R2MultipartUpload {
    return {
      key: relative(upload.key),
      uploadId: upload.uploadId,
      uploadPart: (...args) => upload.uploadPart(...args),
      abort: () => upload.abort(),
      complete: async (parts) => object(await upload.complete(parts)),
    };
  }
  // A native cursor can contain a physical key. Seal it for this workspace
  // so even a client that decodes the token cannot inspect or swap prefixes.
  const encoder = new TextEncoder();
  let cursorKey: CryptoKey | undefined;
  async function encryptionKey() {
    if (cursorKey) return cursorKey;
    const material = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      "HKDF",
      false,
      ["deriveKey"],
    );
    cursorKey = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode(installId),
        info: encoder.encode("oa:r2-cursor:v1"),
      },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    return cursorKey;
  }
  async function pack(cursor: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await encryptionKey(),
      encoder.encode(cursor),
    );
    return b64urlEncode(new Uint8Array([...iv, ...new Uint8Array(data)]));
  }
  async function unpack(token: string) {
    const data = b64urlDecode(token);
    if (!data || data.length < 28 || b64urlEncode(data) !== token)
      throw new Error("Invalid workspace cursor");
    try {
      const raw = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: data.subarray(0, 12) },
        await encryptionKey(),
        data.subarray(12),
      );
      return new TextDecoder().decode(raw);
    } catch {
      throw new Error("Invalid workspace cursor");
    }
  }
  return {
    head: async (path) => object(await bucket.head(key(path))),
    get: async (path, options) => object(await bucket.get(key(path), options)),
    put: async (path, body, options) =>
      object(await bucket.put(key(path), body, options)),
    delete: async (paths) =>
      bucket.delete(Array.isArray(paths) ? paths.map(key) : key(paths)),
    createMultipartUpload: async (path, options) =>
      multipart(await bucket.createMultipartUpload(key(path), options)),
    resumeMultipartUpload: (path, id) =>
      multipart(bucket.resumeMultipartUpload(key(path), id)),
    async list(options = {}) {
      const result = await bucket.list({
        ...options,
        prefix: key(options.prefix ?? ""),
        startAfter:
          options.startAfter === undefined
            ? undefined
            : key(options.startAfter),
        cursor: options.cursor ? await unpack(options.cursor) : undefined,
      });
      const page = {
        objects: result.objects.map(object),
        delimitedPrefixes: result.delimitedPrefixes.map(relative),
      };
      if (!result.truncated) return { ...page, truncated: false };
      return { ...page, truncated: true, cursor: await pack(result.cursor) };
    },
  };
}
