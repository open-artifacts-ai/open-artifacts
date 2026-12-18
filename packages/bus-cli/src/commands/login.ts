import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  canonicalAddress,
  instanceAt,
  instanceFile,
  listInstances,
  markLoginActive,
  renewInstance,
} from "@oa/bus-daemon";
import {
  BUS_CMD,
  BUS_ROUTES,
  DeviceCodeRequestSchema,
  DeviceCodeResponseSchema,
  DeviceTokenRequestSchema,
  DeviceTokenResponseSchema,
  newMachineLabel,
  verificationUriMatches,
} from "@oa/bus-protocol";
import { type Deps, realDeps } from "../deps.ts";
import { originOf } from "../machine.ts";
import { defaultMachineLabel } from "../machine-label.ts";

/** What install renders as the transcript; without it, login prints plain lines. */
export type LoginEvents = {
  /** A /bus/device attempt failed and another follows after `waitMs`. */
  retrying: (e: {
    attempt: number;
    total: number;
    waitMs: number;
    error: string;
  }) => void;
  /** The code is ready; `opened` is false when the browser did not start. */
  code: (e: {
    url: string;
    userCode: string;
    expiresIn: number;
    opened: boolean;
    noOpen: boolean;
  }) => void;
  /** A poll answered (true) or failed to reach the hub (false). */
  poll: (ok: boolean) => void;
};

type LoginArgs = {
  hub: string;
  home: string;
  /** Sent as machine_label and stored as the machine's label; defaults to the friendly machine name. */
  label?: string;
  noOpen?: boolean;
  /** Waits between /bus/device attempts (transcript state 6: 2, 4, 8 s). Default: one attempt. */
  codeRetryMs?: number[];
  events?: Partial<LoginEvents>;
  /** Install continues with main's adapters and service, so it cannot renew a secondary. */
  mainOnly?: boolean;
  /** Added instances refuse redirects and save their key outside machine.json. */
  noRedirect?: boolean;
  save?: (r: { hub: string; label: string; machineToken: string }) => void;
  /** For the default label (macOS scutil); platform is for tests. */
  platform?: NodeJS.Platform;
} & Pick<Deps, "fetch" | "openBrowser" | "sleep" | "now"> &
  Partial<Pick<Deps, "print" | "exec">>;

/** A login that ended in one of the transcript's failure states. */
export class LoginFailed extends Error {
  constructor(
    readonly kind: "denied" | "expired" | "unreachable",
    message: string,
    readonly detail: {
      userCode?: string;
      attempts?: number;
      error?: string;
    } = {},
  ) {
    super(message);
  }
}

const CODE_TIMEOUT_MS = 10_000;

/** The muted tail of the unreachable line: a Node error code, `timeout`, or `HTTP 502`. */
export function errorTail(e: unknown): string {
  const err = e as { name?: string; code?: string; cause?: { code?: string } };
  if (err?.name === "TimeoutError" || err?.name === "AbortError")
    return "timeout";
  return err?.cause?.code ?? err?.code ?? "network error";
}

export type LoginResult = {
  machineToken: string;
  label: string;
  hub: string;
  home: string;
  /** When renewing an added instance, the actual destination of its key. */
  instanceFile?: string;
};

/** A 3xx answer when adding or renewing an instance. */
export class RedirectRefused extends Error {}

const POLL_MAX_BACKOFF_MS = 30_000;

const normalizeHub = (hub: string) => hub.replace(/\/+$/, "");

export class DifferentMain extends Error {}

/** Match an added address (including its path) before falling back to main's origin. */
function loginTarget(home: string, hub: string) {
  const instances = listInstances(home);
  const address = canonicalAddress(hub);
  if (address) {
    const match = instanceAt(address, instances);
    if (match) return { ...match, hub: address };
  }
  const main = instances.find((i) => i.main);
  if (main?.hub) {
    if (originOf(main.hub) !== originOf(hub))
      throw new DifferentMain("Main is already set to a different instance.");
    return main;
  }
  // listInstances leaves unreadable addresses blank. Never treat one as a fresh install.
  if (lstatSync(join(home, "machine.json"), { throwIfNoEntry: false }))
    throw new Error("Cannot verify the main address in machine.json.");
  if (instances.some((i) => !i.main && !i.hub))
    throw new Error("Cannot verify the addresses of the added instances.");
  return undefined;
}

/**
 * Exactly the instance's approval page, `<origin>/bus/approve`, with no code
 * in it (RFC 8628 section 5.4); anything else is never opened or shown. The
 * person types the code this terminal shows.
 */
function checkVerificationUri(uri: string, hub: string): string {
  if (!verificationUriMatches(uri, hub))
    throw new Error(
      "bus/device returned a verification_uri that is not the instance's approval page",
    );
  return uri;
}

function writeMachineFile(home: string, hub: string, body: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const tmp = join(home, `.machine.json.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, body);
  } catch (e) {
    closeSync(fd);
    unlinkSync(tmp);
    throw e;
  }
  closeSync(fd);
  try {
    chmodSync(tmp, 0o600);
    // Approval may take minutes. Recheck the destination and never replace a
    // concurrent first login between the check and the write.
    const target = loginTarget(home, hub);
    const file = join(home, "machine.json");
    if (target) {
      if (!target.main) throw new Error("The login destination changed.");
      renameSync(tmp, file);
      return;
    }
    linkSync(tmp, file);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  unlinkSync(tmp);
}

async function post(
  hub: string,
  fetch: Deps["fetch"],
  path: string,
  body: unknown,
  signal?: AbortSignal,
  noRedirect?: boolean,
): Promise<Response> {
  const res = await fetch(`${hub}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
    ...(noRedirect ? { redirect: "manual" as const } : {}),
  });
  if (
    noRedirect &&
    (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
  )
    throw new RedirectRefused(
      "the address redirected somewhere else; nothing was saved",
    );
  return res;
}

/** POST /bus/device, retried on a network error, a timeout or a 5xx. */
async function requestCode(
  args: LoginArgs,
  hub: string,
  label: string,
): Promise<Response> {
  const waits = args.codeRetryMs ?? [];
  const total = waits.length + 1;
  const body = DeviceCodeRequestSchema.parse({ machine_label: label });
  for (let attempt = 1; ; attempt++) {
    let error: string;
    try {
      const res = await post(
        hub,
        args.fetch,
        BUS_ROUTES.device,
        body,
        AbortSignal.timeout(CODE_TIMEOUT_MS),
        args.noRedirect,
      );
      if (res.status < 500 || total === 1) return res;
      error = `HTTP ${res.status}`;
    } catch (e) {
      if (e instanceof RedirectRefused || total === 1) throw e;
      error = errorTail(e);
    }
    const waitMs = waits[attempt - 1];
    if (waitMs === undefined)
      throw new LoginFailed(
        "unreachable",
        `could not reach ${hub} after ${total} attempts: ${error}`,
        { attempts: total, error },
      );
    args.events?.retrying?.({ attempt, total, waitMs, error });
    await args.sleep(waitMs);
  }
}

/** While it waits for an approval, an update keeps its hands off (#2552). */
export async function login(args: LoginArgs): Promise<LoginResult> {
  // 'add' already selected a new name and owns its exclusive save.
  const target = args.save ? undefined : loginTarget(args.home, args.hub);
  const done = markLoginActive(args.home);
  try {
    if (!target || target.main) return await loginInner(args);
    if (args.mainOnly)
      throw new Error(
        `Use ${BUS_CMD} login --instance <url> to renew an added instance.`,
      );
    const result = await loginInner({
      ...args,
      hub: target.hub,
      noRedirect: true,
      save: ({ hub, label, machineToken }) =>
        renewInstance(
          {
            name: target.name,
            hub,
            label,
            machine_id: "",
            machine_token: machineToken,
          },
          args.home,
        ),
    });
    return { ...result, instanceFile: instanceFile(target.name, args.home) };
  } finally {
    done();
  }
}

async function loginInner(args: LoginArgs): Promise<LoginResult> {
  const print = args.print ?? realDeps.print;
  const hub = normalizeHub(args.hub);
  const label = newMachineLabel(
    args.label ??
      (await defaultMachineLabel({
        exec: args.exec ?? realDeps.exec,
        platform: args.platform,
      })),
  );
  const codeRes = await requestCode(args, hub, label);
  if (!codeRes.ok) {
    throw new Error(
      `bus/device failed: ${codeRes.status} ${(await codeRes.text()).slice(0, 200)}`,
    );
  }
  const device = DeviceCodeResponseSchema.parse(await codeRes.json());
  const url = checkVerificationUri(device.verification_uri, hub);

  const events = args.events;
  if (!events?.code)
    print(
      `Open ${url} and type this code to approve this machine: ${device.user_code}`,
    );
  const opened = args.noOpen ? false : await args.openBrowser(url);
  events?.code?.({
    url,
    userCode: device.user_code,
    expiresIn: device.expires_in,
    opened,
    noOpen: Boolean(args.noOpen),
  });

  const deadline = args.now() + device.expires_in * 1000;
  const baseMs = device.interval * 1000;
  // Bounds the loop even if the clock misbehaves.
  const maxPolls = Math.ceil(device.expires_in / device.interval) * 2;
  let waitMs = baseMs;
  for (let n = 0; n < maxPolls && args.now() < deadline; n++) {
    await args.sleep(waitMs);
    let res: Response;
    try {
      res = await post(
        hub,
        args.fetch,
        BUS_ROUTES.deviceToken,
        DeviceTokenRequestSchema.parse({ device_code: device.device_code }),
        undefined,
        args.noRedirect,
      );
    } catch (e) {
      if (e instanceof RedirectRefused) throw e;
      events?.poll?.(false);
      continue; // transient network error
    }
    if (res.status === 429) {
      waitMs = Math.min(waitMs * 2, POLL_MAX_BACKOFF_MS);
      continue;
    }
    if (res.status >= 500) {
      events?.poll?.(false);
      continue;
    }
    events?.poll?.(true);
    waitMs = baseMs;
    if (!res.ok) {
      throw new Error(
        `bus/device/token failed: ${res.status} ${(await res.text()).slice(0, 200)}`,
      );
    }
    const poll = DeviceTokenResponseSchema.parse(await res.json());
    switch (poll.status) {
      case "pending":
        continue;
      case "denied":
        throw new LoginFailed(
          "denied",
          "login denied: the approval was rejected",
        );
      case "expired":
        throw new LoginFailed(
          "expired",
          "device code expired; run the same command again",
          { userCode: device.user_code },
        );
      case "approved": {
        if (args.save)
          args.save({ hub, label, machineToken: poll.machine_token });
        else {
          writeMachineFile(
            args.home,
            hub,
            `${JSON.stringify({ hub, label, machine_token: poll.machine_token }, null, 2)}\n`,
          );
          // Approved again: the daemon's revoked marker no longer holds.
          rmSync(join(args.home, "revoked"), { force: true });
        }
        if (!events?.code) print(`Approved this machine as ${label}.`);
        return {
          machineToken: poll.machine_token,
          label,
          hub,
          home: args.home,
        };
      }
    }
  }
  throw new LoginFailed(
    "expired",
    "device approval timed out; run the same command again",
    { userCode: device.user_code },
  );
}
