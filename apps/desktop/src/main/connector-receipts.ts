import type { ConnectorId } from "@oa/desktop-core";
import type { DetectedConnector } from "./connector-executor.ts";
import type { DesktopRuntime } from "./desktop-runtime.ts";

// A failed registration used to leave a marker in the file that the
// server could never verify. Only write it after the server echoes it.
export function registeredAttempt(
  raw: unknown,
  origin: string,
  id: ConnectorId,
  attempt: string,
) {
  return (
    !!raw &&
    typeof raw === "object" &&
    "origin" in raw &&
    raw.origin === origin &&
    "connections" in raw &&
    Array.isArray(raw.connections) &&
    raw.connections.some(
      (r) => r?.client === id && r.attempt === attempt && r.state === "added",
    )
  );
}

// Only main sees attempt ids. Treat the response as untrusted and never
// promote a row on the strength of the local config or a different receipt.
export function receiptStatus(
  raw: unknown,
  origin: string,
  id: ConnectorId,
  attempt: string,
): DetectedConnector["status"] | undefined {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("origin" in raw) ||
    raw.origin !== origin ||
    !("connections" in raw) ||
    !Array.isArray(raw.connections)
  )
    return;
  const row = raw.connections.find(
    (r) => r?.client === id && r.attempt === attempt,
  );
  switch (row?.state) {
    case "verified":
      return "connected";
    case "checking":
    case "auth":
    case "wrong":
    case "timeout":
      return row.state;
    default:
      return undefined;
  }
}

export function receiptProof(
  raw: unknown,
  origin: string,
  id: ConnectorId,
  attempt: string,
) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("origin" in raw) ||
    raw.origin !== origin ||
    !("connections" in raw) ||
    !Array.isArray(raw.connections)
  )
    return;
  const proof = raw.connections.find(
    (r) => r?.client === id && r.attempt === attempt,
  )?.proof;
  if (!proof || typeof proof.delivered !== "boolean") return;
  const artifactId =
    typeof proof.artifactId === "string" &&
    /^[1-9A-HJ-NP-Za-km-z]{16}$/.test(proof.artifactId)
      ? (proof.artifactId as string)
      : undefined;
  return { artifactId, delivered: !!artifactId && proof.delivered };
}

// One background read for all apps. Never put the network in the
// critical path of opening the workspace. Discard replies across sign-ins,
// reconfiguration and explicit retries.
export class ConnectorReceipts {
  private session: AbortSignal | null = null;
  private key = "";
  private result: unknown;
  private sequence = 0;
  private timer?: NodeJS.Timeout;
  constructor(private readonly change: () => void) {}
  private readonly onAbort = () => this.reset();
  reset() {
    this.sequence++;
    this.session?.removeEventListener("abort", this.onAbort);
    this.session = null;
    clearTimeout(this.timer);
    this.key = "";
    this.result = undefined;
  }
  missing(
    origin: string,
    id: ConnectorId,
    attempt: string,
    value = this.result,
  ) {
    return (
      !!value &&
      typeof value === "object" &&
      "origin" in value &&
      value.origin === origin &&
      "connections" in value &&
      Array.isArray(value.connections) &&
      !value.connections.some(
        (row) => row?.client === id && row.attempt === attempt,
      )
    );
  }
  apply(
    runtime: Pick<DesktopRuntime, "connectorSession" | "connectionQuery">,
    origin: string,
    rows: DetectedConnector[],
  ) {
    const session = runtime.connectorSession();
    const active = rows.filter((row) => row.attempt);
    const key = JSON.stringify([origin, active.map((r) => [r.id, r.attempt])]);
    if (this.session !== session || this.key !== key) {
      this.reset();
      if (session && !session.aborted && active.length) {
        this.session = session;
        session.addEventListener("abort", this.onAbort, { once: true });
        this.key = key;
        const sequence = this.sequence;
        let unchanged = 0;
        const poll = async () => {
          if (
            sequence !== this.sequence ||
            runtime.connectorSession() !== session
          )
            return;
          const result = await runtime
            .connectionQuery(origin)
            .catch(() => undefined);
          if (
            sequence !== this.sequence ||
            runtime.connectorSession() !== session
          )
            return;
          const states = (value: unknown) =>
            active.map(
              (r) =>
                r.attempt &&
                (receiptStatus(value, origin, r.id, r.attempt) ??
                  (value && this.missing(origin, r.id, r.attempt, value)
                    ? "missing"
                    : undefined)),
            );
          const next = states(result);
          const previous = states(this.result);
          const proofs = (value: unknown) =>
            active.map((r) =>
              r.attempt
                ? receiptProof(value, origin, r.id, r.attempt)
                : undefined,
            );
          const updated = proofs(result);
          const proving = updated.some((proof) => proof && !proof.delivered);
          const changed =
            next.some((s, i) => s !== previous[i]) ||
            JSON.stringify(updated) !== JSON.stringify(proofs(this.result));
          this.result = result;
          unchanged = changed ? 0 : unchanged + 1;
          if (changed) this.change();
          this.timer = setTimeout(
            () => void poll(),
            proving || next.includes("checking")
              ? 900
              : unchanged >= 12 || next.every((s) => s === "connected")
                ? 60000
                : 5000,
          );
          this.timer.unref();
        };
        void poll();
      }
    }
    return rows.map(
      ({
        attempt,
        desktopManaged: _managed,
        sharedAdapter: _shared,
        stamp: _stamp,
        exact: _exact,
        ...row
      }) => ({
        ...row,
        ...(row.localVerified && attempt
          ? { proof: receiptProof(this.result, origin, row.id, attempt) }
          : {}),
        status:
          row.localVerified &&
          row.status === "restart_needed" &&
          attempt &&
          receiptStatus(this.result, origin, row.id, attempt) === "connected"
            ? ("connected" as const)
            : row.status,
      }),
    );
  }
}
