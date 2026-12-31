import { type FormEvent, useEffect, useRef, useState } from "react";
import { requestCode, verifyCode } from "../api/auth";
import { ApiClientError } from "../api/client";
import {
  CODE_POLICY,
  type CodeRateLimitedDetails,
  type CodeRequest,
  normalizeCode,
} from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import { safeNext } from "../auth/safeNext";
import { markPostLoginHandoff } from "../handoff/browser";
import { useInstanceName } from "../layout/useDocumentTitle";
import { InfoIcon, MailIcon } from "./auth/AuthShell";
import { requestLinkedCode } from "./codeLink";
import { Turnstile, type TurnstileHandle } from "./Turnstile";

/** The server's `codeLength` when it is an integer in 4..12, else `CODE_POLICY.length`. */
export const codeLengthOf = (length: number): number =>
  Number.isInteger(length) && length >= 4 && length <= 12
    ? length
    : CODE_POLICY.length;

/**
 * A code is complete when `normalizeCode` leaves exactly `length` digits.
 * The length is validated before it reaches the pattern.
 */
export const isCompleteCode = (raw: string, length: number): boolean =>
  new RegExp(`^\\d{${codeLengthOf(length)}}$`).test(normalizeCode(raw));

/** A 429's Retry-After, clamped to 1 s..1 h so the hold timer stays in range. */
const clampRetry = (seconds: number) =>
  Math.min(3600, Math.max(1, Number.isFinite(seconds) ? seconds : 3600));

/** Control, delimiter and bidi characters: an address the field never accepts. */
const unsafeChar = (c: string) => {
  const n = c.charCodeAt(0);
  return (
    n <= 0x1f ||
    n === 0x7f ||
    (n >= 0x200b && n <= 0x200f) ||
    (n >= 0x202a && n <= 0x202e) ||
    (n >= 0x2066 && n <= 0x2069)
  );
};
const EMAIL =
  /^[^\s@,;:"<>()[\]\\]+@[^\s@,;:"<>()[\]\\]+\.[^\s@,;:"<>()[\]\\]{2,}$/;

/** What the field says before any request: a shape, never whether the address is known. */
const emailProblem = (raw: string): string | null =>
  raw.length > 254 || [...raw].some(unsafeChar) || !EMAIL.test(raw)
    ? "Enter a valid email address."
    : null;

/** "0000 0000": the field's own hint, in the two groups the code is drawn in. */
const picture = (length: number) => {
  const half = Math.ceil(length / 2);
  return `${"0".repeat(half)} ${"0".repeat(length - half)}`;
};

/** What was typed or pasted, as digits in two groups. */
const grouped = (raw: string, length: number) => {
  const digits = normalizeCode(raw).replace(/\D/g, "").slice(0, length);
  const half = Math.ceil(length / 2);
  return digits.length > half
    ? `${digits.slice(0, half)} ${digits.slice(half)}`
    : digits;
};

const PENDING_FALLBACK = "Couldn't send the code. Try again.";
const CODE_FALLBACK = "That code didn't work. Check it and try again.";
/** Design D8: generic copy, no lock state; Retry-After only holds the buttons. */
const TOO_MANY_CODES =
  "Too many codes for this address. Wait a bit, then try again.";
const TOO_MANY_TRIES = "Too many tries. Wait a bit, then request a new code.";
const CODE_EXPIRED = "Too many tries, or the code expired. Request a new code.";

/**
 * 503 from a code route: emailed codes are off (`code_unavailable`). The code
 * isn't in the shared enum yet, so the client reads it as `internal`; the
 * status is what counts.
 */
const codesOff = (e: unknown) =>
  e instanceof ApiClientError && e.status === 503 && e.code !== "cpu_limit";

/** `details.reason` on 401 from the code verify route (`CodeVerifyFailureDetails`); the UI shows no try counts. */
type VerifyFailure = "invalid_code" | "expired" | "no_pending" | "seat_limit";

const verifyFailure = (details: unknown): VerifyFailure | null => {
  if (!details || typeof details !== "object") return null;
  const { reason } = details as { reason?: unknown };
  return reason === "invalid_code" ||
    reason === "expired" ||
    reason === "no_pending" ||
    reason === "seat_limit"
    ? reason
    : null;
};

/** `details` on 429 from the code routes (`CodeRateLimitedDetails`). */
const rateLimited = (details: unknown): CodeRateLimitedDetails | null => {
  if (!details || typeof details !== "object") return null;
  const { retryAfter, scope } = details as {
    retryAfter?: unknown;
    scope?: unknown;
  };
  return typeof retryAfter === "number" && (scope === "email" || scope === "ip")
    ? { retryAfter, scope }
    : null;
};

/** Where the code request left us: the address, and the policy the server applied. */
type Pending = {
  email: string;
  maskedEmail: string;
  expiresIn: number;
  resendAfter: number;
  codeLength: number;
};

/** #2580: a new person at the login domains, past the join's seat limit (OA Product's words). */
export const SEAT_LIMIT = (name: string) =>
  `${name} isn't taking new members by itself right now. Ask an owner or admin for an invite.`;

/**
 * The emailed-code steps: the address, then the 8-digit code. `next` is
 * already safe (SignIn ran it through `safeNext`) and travels on the request;
 * the address that signs in is the one in the URL the server hands back, never
 * the prop. Every refusal has one copy, and none of it says whether an address
 * can sign in.
 */
export function CodeSignIn({
  next,
  turnstileSiteKey,
  googleHref,
  onStep,
  link,
  onStartOver,
  submitLabel,
  invite,
  secondary,
}: {
  /** Already through `safeNext`. */
  next: string;
  /** Cloudflare's key; no key, no widget and no token. */
  turnstileSiteKey?: string;
  /** Where "Continue with Google" goes, when Google is on: the codes-off copy points there. */
  googleHref?: string;
  /** "code" once a code is pending: the page swaps its heading and hides Back and the footnote. */
  onStep?: (step: "email" | "code") => void;
  /**
   * #2590 G2: a guest Google (or Microsoft/GitHub/Apple, #3087) turned away.
   * The address is the server's (the oa_glink cookie); the page shows it masked
   * and asks for a code with { link: true }, never the address itself — except
   * for Apple "Hide my email" (`relay: true`), where the user enters their real
   * invited address to confirm.
   */
  link?: { maskedEmail: string; relay?: boolean };
  /** "Use a different email" leaves the page (the link mode has no field). */
  onStartOver?: () => void;
  /** The send button's words, when the page names them. */
  submitLabel?: string;
  /** #5958: the invite link's token; the server holds the address, as for `link`. */
  invite?: string;
  /** The send button sits under another main action (mail icon, not dark). */
  secondary?: boolean;
}) {
  const instance = useInstanceName();
  const [pending, setPending] = useState<Pending | null>(null);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<"email" | "code" | null>(null);
  const clearError = () => {
    setError(null);
    setErrorField(null);
  };
  const showError = (msg: string, field: "email" | "code" | null = null) => {
    setError(msg);
    setErrorField(field);
  };
  /** A 429's reason, shown as an inline warning for as long as the buttons are held. */
  const [notice, setNotice] = useState<string | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(0);
  /** A 429's Retry-After: every send and verify button holds until then. */
  const [held, setHeld] = useState(false);
  /** When the resend button enables (ms since epoch), so a slow tick cannot drift. */
  const resendAt = useRef(0);
  const widget = useRef<TurnstileHandle>(null);
  const emailField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onStep?.(pending ? "code" : "email");
    // Gone with the step still "code" would leave the page's heading hidden.
    return () => onStep?.("email");
  }, [pending, onStep]);

  // The resend countdown the server set on the last request.
  const counting = resendIn > 0;
  useEffect(() => {
    if (!counting) return;
    const timer = setInterval(
      () =>
        setResendIn(
          Math.max(0, Math.ceil((resendAt.current - Date.now()) / 1000)),
        ),
      250,
    );
    return () => clearInterval(timer);
  }, [counting]);

  const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(holdTimer.current), []);

  /** Holds every send and verify button with its reason; both clear, silently, after Retry-After. */
  const hold = (seconds: number, reason: string) => {
    clearTimeout(holdTimer.current);
    clearError();
    setNotice(reason);
    setHeld(true);
    holdTimer.current = setTimeout(() => {
      setHeld(false);
      setNotice(null);
    }, clampRetry(seconds) * 1000);
  };

  /** A token is single-use: drop it and reset the widget after every request. */
  const spendToken = () => {
    setToken(null);
    widget.current?.reset();
  };

  const send = async (address: string) => {
    clearError();
    setSlotError(null);
    setBusy(true);
    const body: CodeRequest = {
      email: address,
      // Already safe; the guard again so this request never depends on the caller.
      next: safeNext(next),
      ...(token ? { turnstileToken: token } : {}),
    };
    try {
      const res = invite
        ? await requestCode({
            invite,
            next: body.next ?? "/",
            ...(token ? { turnstileToken: token } : {}),
          })
        : link
          ? await requestLinkedCode({
              next: body.next ?? "/",
              ...(link.relay ? { email: address } : {}),
              ...(token ? { turnstileToken: token } : {}),
            })
          : await requestCode(body);
      spendToken();
      setPending({
        email: address,
        maskedEmail: res.maskedEmail,
        expiresIn: res.expiresIn,
        resendAfter: res.resendAfter,
        codeLength: codeLengthOf(res.codeLength),
      });
      setCode("");
      resendAt.current = Date.now() + res.resendAfter * 1000;
      setResendIn(res.resendAfter);
    } catch (e) {
      spendToken();
      const limit = e instanceof ApiClientError ? rateLimited(e.details) : null;
      if (limit)
        hold(
          limit.retryAfter,
          limit.scope === "ip" ? TOO_MANY_TRIES : TOO_MANY_CODES,
        );
      else if (
        codesOff(e) ||
        (e instanceof ApiClientError && e.code === "not_found")
      )
        showError(googleHref ? CODES_OFF_GOOGLE : CODES_OFF);
      else if (e instanceof ApiClientError && e.code === "turnstile_required")
        setSlotError(errorCopy(e, PENDING_FALLBACK));
      else if (
        e instanceof ApiClientError &&
        e.code === "bad_request" &&
        fieldOf(e.details) === "email"
      )
        showError("Enter a valid email address.", "email");
      else showError(errorCopy(e, PENDING_FALLBACK));
    } finally {
      setBusy(false);
    }
  };

  const onSubmitEmail = (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    const problem = emailProblem(address);
    if (problem) showError(problem, "email");
    else clearError();
    setSlotError(null);
    if (problem || held) return;
    void send(address);
  };

  const onSubmitCode = async (event: FormEvent) => {
    event.preventDefault();
    if (!pending || held) return;
    clearError();
    if (!isCompleteCode(code, pending.codeLength)) {
      showError(`Enter all ${pending.codeLength} digits.`, "code");
      return;
    }
    setBusy(true);
    try {
      const verified = await verifyCode(normalizeCode(code));
      const destination = safeNext(verified.next);
      markPostLoginHandoff(destination);
      // The server's address, through the same guard: a hostile `next` never leaves the app.
      location.assign(destination);
    } catch (e) {
      const failure =
        e instanceof ApiClientError ? verifyFailure(e.details) : null;
      const limit = e instanceof ApiClientError ? rateLimited(e.details) : null;
      if (codesOff(e)) {
        // Codes went off mid-flow: the email step says so, Google stays a way in.
        backToEmail();
        showError(googleHref ? CODES_OFF_GOOGLE : CODES_OFF);
        return;
      }
      if (e instanceof ApiClientError && e.status === 401 && failure) {
        if (failure === "no_pending") {
          // No (or a stale) request in this browser: back to the address, kept.
          backToEmail();
          showError("Start again: enter your email to get a code.");
          return;
        }
        if (failure === "seat_limit") {
          // #2580: the join is full; a new code won't help, an invite will.
          backToEmail();
          showError(SEAT_LIMIT(instance));
          return;
        }
        setCode("");
        showError(
          failure === "expired" ? CODE_EXPIRED : CODE_FALLBACK, // Design: no try counts
          "code",
        );
        return;
      }
      if (limit) {
        hold(limit.retryAfter, TOO_MANY_TRIES);
        return;
      }
      showError(errorCopy(e, CODE_FALLBACK));
    } finally {
      setBusy(false);
    }
  };

  /** The address step again, with the typed address kept. */
  const backToEmail = () => {
    focusEmailRef.current = true;
    setPending(null);
    setCode("");
    resendAt.current = 0;
    setResendIn(0);
  };

  const resend = () => {
    if (!pending || busy || held) return;
    void send(pending.email);
  };

  const focusEmailRef = useRef(false);
  useEffect(() => {
    if (!pending && focusEmailRef.current) {
      focusEmailRef.current = false;
      emailField.current?.focus();
    }
  }, [pending]);

  const startOver = () => {
    if (onStartOver) return onStartOver();
    backToEmail();
    clearError();
    setSlotError(null);
  };

  // One slot per request step (the widget remounts with each step, a fresh token each time).
  // Absent when empty, so a note above keeps its 16px to the button (.nt + .stack).
  const slot = (turnstileSiteKey || slotError) && (
    <div className="slot">
      {turnstileSiteKey && (
        <Turnstile ref={widget} siteKey={turnstileSiteKey} onToken={setToken} />
      )}
      {slotError && <p role="alert">{slotError}</p>}
    </div>
  );

  if (pending) {
    const minutes = Math.round(pending.expiresIn / 60);
    const article = [8, 11].includes(pending.codeLength) ? "an" : "a";
    const different = (label: string) => (
      <button type="button" className="lk" onClick={startOver}>
        {label}
      </button>
    );
    return (
      <>
        <h1>Check your email</h1>
        <p className="lead">
          If {pending.maskedEmail} can log in here, we sent it {article}{" "}
          {pending.codeLength}-digit code. It works for {minutes} minutes.
        </p>
        <form onSubmit={onSubmitCode} noValidate aria-busy={busy || undefined}>
          <div className="f">
            <label htmlFor="signin-code">Code</label>
            <div className={`in code${errorField === "code" ? " err" : ""}`}>
              <input
                id="signin-code"
                name="code"
                value={code}
                onChange={(e) =>
                  setCode(grouped(e.target.value, pending.codeLength))
                }
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder={picture(pending.codeLength)}
                // biome-ignore lint/a11y/noAutofocus: the step's only field
                autoFocus
                spellCheck={false}
                disabled={held}
                aria-invalid={errorField === "code" ? true : undefined}
                aria-describedby={
                  errorField === "code" ? "signin-code-error" : undefined
                }
              />
            </div>
          </div>
          {error && (
            <p id="signin-code-error" className="hp bad" role="alert">
              <InfoIcon />
              {error}
            </p>
          )}
          {notice && <HeldNotice>{notice}</HeldNotice>}
          {slot}
          <div className="stack">
            <button
              type="submit"
              className={busy ? "b pri busy" : "b pri"}
              disabled={busy || held}
              aria-describedby={notice ? HELD_ID : undefined}
            >
              {busy && <span className="spin" aria-hidden="true" />}
              <span>{busy ? "Logging in" : "Log in"}</span>
            </button>
          </div>
        </form>
        {held ? (
          <p className="fine">{different("Use a different email")}</p>
        ) : (
          <p className="fine">
            No email? Check spam.{" "}
            {resendIn > 0 ? (
              // Plain text while the timer runs: nothing to click yet.
              <span>Resend in {resendIn}s</span>
            ) : (
              <button
                type="button"
                className="lk"
                onClick={resend}
                disabled={busy}
              >
                Resend code
              </button>
            )}{" "}
            or {different("use a different email")}.
          </p>
        )}
      </>
    );
  }

  const sendButton = (label: string) => (
    <div className={secondary ? "stack next" : "stack"}>
      <button
        type="submit"
        className={`b ${secondary ? "sec" : "pri"}${busy ? " busy" : ""}`}
        disabled={busy || held}
        aria-describedby={notice ? HELD_ID : undefined}
      >
        {busy && <span className="spin" aria-hidden="true" />}
        {secondary && !busy && <MailIcon />}
        <span>{label}</span>
      </button>
    </div>
  );

  // #2590 G2: the address is the server's; show it, send for it.
  // Apple "Hide my email" (`link.relay`) falls through to the email input form
  // below so the user can enter their real invited email address (#3087).
  if (invite || (link && !link.relay))
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send("");
        }}
        noValidate
        aria-busy={busy || undefined}
      >
        {error && (
          <p className="hp bad" role="alert">
            <InfoIcon />
            {error}
          </p>
        )}
        {notice && <HeldNotice>{notice}</HeldNotice>}
        {slot}
        {sendButton(submitLabel ?? "Email me a code")}
      </form>
    );

  return (
    <form onSubmit={onSubmitEmail} noValidate aria-busy={busy || undefined}>
      <div className="f">
        <label htmlFor="signin-email">Email</label>
        <div className={`in${errorField === "email" ? " err" : ""}`}>
          <input
            id="signin-email"
            name="email"
            type="email"
            ref={emailField}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="email"
            placeholder="you@company.com"
            aria-invalid={errorField === "email" ? true : undefined}
            aria-describedby={
              errorField === "email" ? "signin-email-error" : undefined
            }
            spellCheck={false}
          />
        </div>
      </div>
      {error && (
        <p id="signin-email-error" className="hp bad" role="alert">
          <InfoIcon />
          {error}
        </p>
      )}
      {notice && <HeldNotice>{notice}</HeldNotice>}
      {slot}
      {sendButton(submitLabel ?? "Email me a code")}
    </form>
  );
}

/** Codes are off on this instance: the copy depends on whether Google is a way in. */
const CODES_OFF =
  "Login by email code isn't available right now. Ask your admin for help.";
const CODES_OFF_GOOGLE =
  "Login by email code isn't available right now. Use Continue with Google, or ask your admin.";

/** `details.field`, when the server named one. */
function fieldOf(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const field = (details as { field?: unknown }).field;
  return typeof field === "string" ? field : null;
}

const HELD_ID = "signin-held";

/** The inline warning for a 429: why the button is disabled, announced politely. */
function HeldNotice({ children }: { children: string }) {
  return (
    <p
      id={HELD_ID}
      className="nt warn"
      role="status"
      aria-live="polite"
      data-tone="warning"
    >
      <InfoIcon />
      <span>{children}</span>
    </p>
  );
}
