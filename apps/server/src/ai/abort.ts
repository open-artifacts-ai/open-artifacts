/**
 * Deterministic abort & timeout primitives for bounded server-side AI turns (#6029).
 * Uses explicit `setTimeout` + `AbortController` (never `AbortSignal.timeout`) so
 * both production timers and Vitest fake timers control deadlines deterministically.
 */

export class TurnTimeoutError extends Error {
  constructor(message = "This took too long to finish. Your message is kept.") {
    super(message);
    this.name = "TurnTimeoutError";
  }
}

export class TurnCancelledError extends Error {
  constructor(message = "Turn cancelled.") {
    super(message);
    this.name = "TurnCancelledError";
  }
}

export function isTurnAbortError(
  err: unknown,
): err is TurnTimeoutError | TurnCancelledError {
  return err instanceof TurnTimeoutError || err instanceof TurnCancelledError;
}

export function abortErrorOf(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new TurnCancelledError();
}

/**
 * Derives a child `AbortSignal` that aborts when either `parent` aborts or
 * `timeoutMs` elapses. Always invoke `cleanup()` in a `finally` block.
 */
export function createStepSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(
        parent?.reason instanceof Error
          ? parent.reason
          : new TurnCancelledError(),
      );
    }
  };

  if (parent) {
    if (parent.aborted) {
      onParentAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener("abort", onParentAbort, { once: true });
  }

  if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
    timer = setTimeout(
      () => {
        if (!controller.signal.aborted) {
          controller.abort(new TurnTimeoutError());
        }
      },
      Math.max(0, timeoutMs),
    );
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}

/**
 * Races `promise` against `signal`. When `signal` wins, swallows any eventual
 * rejection of the abandoned `promise` so workerd never sees an unhandled
 * rejection, and immediately rejects with `abortErrorOf(signal)`.
 */
export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortErrorOf(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      // Absorb late rejections from the abandoned work.
      promise.catch(() => {});
      reject(abortErrorOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(abortErrorOf(signal));
          return;
        }
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(abortErrorOf(signal));
          return;
        }
        reject(err);
      },
    );
  });
}
