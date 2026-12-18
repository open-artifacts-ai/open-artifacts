// Only these outcomes may cross IPC. Keep the provider's error and callback
// parameters in main, and never rely on Electron's serialized error messages.
const reasons = ["timeout", "denied", "cancelled", "expired"] as const;
export type SignInFailure = (typeof reasons)[number];

export class SignInError extends Error {
  readonly reason: SignInFailure;

  constructor(reason: SignInFailure) {
    super(`Sign-in failed: ${reason}`);
    this.reason = reason;
  }
}

export function signInFailure(result: unknown): SignInFailure | "error" | null {
  if (!result || typeof result !== "object" || !("ok" in result))
    return "error";
  if (result.ok === true) return null;
  if (result.ok === false && "reason" in result)
    return reasons.find((reason) => result.reason === reason) ?? "error";
  return "error";
}
