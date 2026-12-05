import { ApiError } from "../http/errors.js";

/** Seconds in a "[retry:N]" the DO put on a rate_limited message. */
const RETRY = /\s*\[retry:(\d+)\]$/;

/** A DO call, its errors as ApiError; a 429 carries Retry-After. */
export async function storeCall<T>(fn: () => Promise<T>): Promise<T> {
  const { runtimeCall } = await import("../runtime/do.js");
  try {
    return await runtimeCall(fn);
  } catch (e) {
    if (e instanceof ApiError && e.code === "rate_limited") {
      const m = RETRY.exec(e.message);
      if (m)
        throw new ApiError(
          "rate_limited",
          e.message.replace(RETRY, ""),
          e.details,
          { "retry-after": m[1] as string },
        );
    }
    throw e;
  }
}
