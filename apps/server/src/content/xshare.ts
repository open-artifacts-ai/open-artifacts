import { sharingOrigin as origin } from "@oa/auth-core/sharing";
import { CROSS_INSTANCE_SHARING_FLAG, isId } from "@oa/shared";
import { contentKey } from "../auth/keys.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin, contentOrigin } from "../http/errors.js";
import { loadFrame, loadFrameFile } from "../services/xshare-frame.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";

const TTL = 60;
const now = () => Math.floor(Date.now() / 1000);
const missing = () => new ApiError("not_found", "Not found");
function authorizeHost(env: Env) {
  const app = appOrigin(env);
  const content = contentOrigin(env);
  if (env.HOSTED !== "1" || !origin(app) || !origin(content) || app === content)
    throw missing();
  return { app, content };
}

// A different HKDF key from local content URLs, bound to this pair of hosts.
const transcript = (env: Env, body: string) =>
  [appOrigin(env), contentOrigin(env), "GET /xv1/", body].join("\n");

type Frame = Awaited<ReturnType<typeof loadFrame>>;

function claims(env: Env, uid: string, id: string, frame: Frame, exp: number) {
  if (
    !isId(uid) ||
    !isId(id) ||
    !origin(frame.issuer) ||
    frame.issuer === appOrigin(env) ||
    frame.issuer === contentOrigin(env) ||
    !Number.isSafeInteger(frame.epoch) ||
    frame.epoch < 0 ||
    !Number.isSafeInteger(frame.rev) ||
    frame.rev <= 0 ||
    !Number.isSafeInteger(frame.version) ||
    frame.version <= 0 ||
    typeof frame.network !== "boolean"
  )
    throw missing();
  return [
    uid,
    id,
    frame.epoch,
    frame.rev,
    frame.version,
    +frame.network,
    exp,
  ].join(".");
}

/** The app's session route has already authenticated uid. loadFrame performs
 * live checks on both installs before a capability can be issued. */
export async function frameUrl(
  env: Env,
  uid: string,
  id: string,
): Promise<string> {
  const { content } = authorizeHost(env);
  const frame = await loadFrame(env, uid, id);
  const body = claims(env, uid, id, frame, now() + TTL);
  const signature = await hmacSign(
    await contentKey(env, "oa:xshare-frame"),
    transcript(env, body),
  );
  return `${content}/xv1/${body}.${signature}`;
}

/** Apply last, even to errors. No grants to the public embed allowlist. */
export function frameHeaders(env: Env, h: Headers) {
  const app = appOrigin(env);
  h.set(
    "Content-Security-Policy",
    [
      "sandbox",
      "default-src 'none'",
      "script-src 'none'",
      "connect-src 'none'",
      "img-src data:",
      "font-src data:",
      "media-src data:",
      "style-src 'unsafe-inline'",
      "frame-src 'none'",
      "worker-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      `frame-ancestors ${origin(app) ? app : "'none'"}`,
    ].join("; "),
  );
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-DNS-Prefetch-Control", "off");
  h.set("Cache-Control", "private, no-store");
  h.set("X-Robots-Tag", "noindex, nofollow");
  h.delete("Access-Control-Allow-Origin");
  h.delete("Access-Control-Allow-Credentials");
  h.delete("Set-Cookie");
}

export async function serveFrame(
  env: Env,
  req: Request,
  ctx?: Pick<ExecutionContext, "waitUntil">,
) {
  const { content } = authorizeHost(env);
  const url = new URL(req.url);
  if (
    req.method !== "GET" ||
    req.headers.get("sec-fetch-dest") !== "iframe" ||
    url.origin !== content ||
    url.href !== content + url.pathname ||
    !url.pathname.startsWith("/xv1/")
  )
    throw missing();
  const ticket = url.pathname.slice("/xv1/".length);
  if (ticket.length > 180) throw missing();
  const fields = ticket.split(".");
  const signature = fields.pop();
  const [uid, id, , , , , expires] = fields;
  const exp = Number(expires);
  if (
    fields.length !== 7 ||
    !isId(uid) ||
    !isId(id) ||
    signature?.length !== 43 ||
    !Number.isSafeInteger(exp) ||
    exp <= now() ||
    exp > now() + TTL
  )
    throw missing();
  const body = fields.join(".");
  if (
    !(await hmacVerify(
      await contentKey(env, "oa:xshare-frame"),
      transcript(env, body),
      signature,
    ))
  )
    throw missing();
  const flags = await runtimeFlags(
    env,
    { id: uid, role: "guest", email: "" },
    ctx,
    { allowStale: false },
  );
  if (!flags[CROSS_INSTANCE_SHARING_FLAG]) throw missing();
  const frame = await loadFrame(env, uid, id);
  if (claims(env, uid, id, frame, exp) !== body) throw missing();

  const { renderStatic } = await import("./xshare-render.js");
  const html = await renderStatic(frame, async (path) => {
    if (now() >= exp) throw missing();
    // The file path is an exact manifest key. The service re-authorizes this
    // request, including the signed-in viewer, live consent and source ACL.
    return loadFrameFile(
      env,
      uid,
      id,
      frame.rev,
      frame.version,
      path,
      frame.network,
      frame.epoch,
    );
  });
  if (now() >= exp) throw missing();
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
