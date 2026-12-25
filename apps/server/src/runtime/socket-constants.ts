import { LIMITS } from "@oa/shared/limits";

/** Max socket lifetime: a revocation the server missed can't outlive a signed URL. */
export const SOCKET_TTL_MS = LIMITS.signedUrlTtlSec * 1000;
/** The alarm also closes sockets this close to their TTL, batching alarms (≤1/min). */
export const SOCKET_TTL_SLACK_MS = 60_000;
/**
 * Header carrying when the route's authorization ran (ms), required for
 * signed-in ("u:") actors: the accept path awaits UserPresence.touch with it,
 * and closes the socket 4403 when a revocation started at or after it.
 */
export const AUTHZ_AT_HEADER = "X-OA-Authz-At";
