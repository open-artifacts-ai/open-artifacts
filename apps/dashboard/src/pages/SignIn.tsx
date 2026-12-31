import { AUTH, type InviteInfo } from "@oa/shared";
import { Link, useNavigate } from "@tanstack/react-router";
import { type MouseEvent, useCallback, useEffect, useState } from "react";
import { useAuthProviders } from "../api/auth";
import {
  type AuthProviders,
  SIGN_IN_PAGE,
  type SignInError,
  SignInErrorSchema,
  type SignInVia,
  SignInViaSchema,
} from "../api/contract";
import { PROVIDER_LABEL, ProviderGlyph } from "../auth/ProviderIcon";
import { safeNext } from "../auth/safeNext";
import {
  clearPostLoginHandoff,
  markPostLoginHandoff,
} from "../handoff/browser";
import { useDocumentTitle, useInstanceName } from "../layout/useDocumentTitle";
import {
  KeyIcon,
  Loading,
  MailIcon,
  Note,
  QuietShell,
  SplitShell,
} from "./auth/AuthShell";
import { NoAccessScreen } from "./auth/NoAccessScreen";
import { useInvite, useRefused } from "./auth/screens";
import { CodeSignIn } from "./CodeSignIn";
import { useCodeLink } from "./codeLink";

/**
 * OA Product (#2590 G2), word for word. (a) needs_code: Google couldn't
 * vouch for the shared address ({email} is the masked address the link
 * names); codes on, then off. (b) no_access from Google: they used another
 * account (no link, so no address).
 */
export const needsCode = (email: string) =>
  `Google couldn't confirm ${email}. We'll email a code to that address. After that, Google works.`;
/** #3087: provider-neutral needs_code copy when multiple or non-Google providers are enabled. */
export const NEEDS_CODE_NEUTRAL =
  "We couldn't confirm your sign-in automatically. Sign in once with an email code to link this account.";
/**
 * #3087: Apple "Hide my email" private relay needs the user's real invited
 * address so a login code can confirm and link their Apple account.
 */
export const appleRelayNotice = (maskedEmail: string) =>
  `Apple shared a private relay address (${maskedEmail}). Enter the email address your invite or share was sent to, and we'll email you a code to link your Apple account.`;
export const APPLE_RELAY_NO_CODES =
  "Apple shared a private relay address that doesn't match an account here, and email codes are off. Try signing in with another method or ask your admin.";
/**
 * OA Product: needs_code with codes off. The server sends no link then (no
 * cookie, so no address): this line, and Try another account.
 */
export const NEEDS_CODE_NO_CODES =
  "Google couldn't confirm that address. Ask whoever invited you or shared this page to use your Gmail or Google Workspace address.";
/** #3087: provider-neutral needs_code with codes off when non-Google providers are enabled. */
export const NEEDS_CODE_NO_CODES_NEUTRAL =
  "We couldn't confirm that address automatically, and email codes are off. Try signing in with another method or ask your admin.";
export const WRONG_ACCOUNT =
  "That Google account doesn't have access. Log in with the account for the address this page was shared with, or get a code at that address.";
/** OA Product: (b) with codes off. */
export const WRONG_ACCOUNT_NO_CODES =
  "That Google account doesn't have access. Log in with the account for the address this page was shared with.";
/** #3029: under the Google button on the plain sign-in page. */
export const INVITED_HELP =
  "Invited? Use the Google account your invite went to. Can't get in? Ask the person who invited you.";
/** #3179, #5959: the same hint when login codes are on too. */
export const INVITED_HELP_CODES =
  "Invited? Use the address your invite went to. Can't get in? Ask whoever invited you.";

/**
 * #2590 G2 (b) is for share recipients: the server can't tell them apart,
 * so a page link in `next` (/a/<id>) stands for it. Anything else keeps the
 * member line.
 */
const isPageLink = (next: string) => /^\/a\/[^/?#]+/.test(next);
/**
 * OA Product (#2590 G2): needs_code without link=1, or a link that's gone
 * (404): the usual sign-in, with this line above it.
 */
export const NEEDS_CODE = "That took too long. Start again.";
/**
 * #3029 item 2: the dashboard had no route for the address asked (a
 * mistyped /invite/x, /connect, /docs). Copy checked by OA Product.
 */
export const DEAD_LINK =
  "That link doesn't go to a page here. Log in to go to your Library.";

/** Copy for a refused redirect sign-in. Unknown values never reach here. */
const errorCopy = (
  error: SignInError,
  name: string,
  domain?: string,
  via?: SignInVia,
) => {
  switch (error) {
    case "tenant":
      return domain
        ? `That Google account isn't part of ${name}. Use your ${domain} account.`
        : `That Google account isn't part of ${name}. Use your work Google account.`;
    case "identity_conflict":
      return via && via !== "google" && via !== "access"
        ? `This email is linked to a different ${PROVIDER_LABEL[via]} account. Ask your admin to reset the link.`
        : "This email is linked to a different Google account. Ask your admin to reset the link.";
    // `via` says which sign-in refused (#799, #3087); an older server sends neither.
    case "no_access":
      if (via === "access")
        return "Your organization's single sign-on didn't let you in. Ask your admin for access, then try again.";
      if (via === "google")
        return "This Google account doesn't have access here yet. Ask an admin to invite you, or log in with another Google account.";
      if (via === "microsoft" || via === "github" || via === "apple")
        return `This ${PROVIDER_LABEL[via]} account doesn't have access here yet. Ask an admin to invite you, or log in with another account.`;
      return "You don't have access here yet. Ask an admin to invite you, then try again.";
    case "expired":
      return "Login took too long. Try again.";
    case "needs_code":
      return NEEDS_CODE;
    default:
      return "Login didn't work. Try again.";
  }
};

/**
 * Arms post-login Desktop handoff only on plain same-tab clicks (never on
 * Ctrl/Cmd/Shift/Alt/middle-clicks that open a separate tab) and binds it to
 * the exact intended `next` destination.
 */
const armSameTabLogin =
  (next: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    ) {
      return;
    }
    markPostLoginHandoff(next);
  };

/**
 * A provider's start with `next` added to whatever query it already has
 * ("/auth/login?via=access" keeps `via`). Same-origin path out.
 */
const startHref = (start: string, next: string) => {
  const u = new URL(start, "https://oa.invalid");
  u.searchParams.set("next", next);
  return `${u.pathname}${u.search}`;
};

/**
 * Today's page: the self-hosted install and every Access-mode instance. An
 * older server (or one that cannot answer) lands here too.
 */
function AccessSignIn({
  error,
  next,
  deadLink,
}: {
  /** The raw ?error=; only "expired" has its own words here. */
  error?: string;
  next: string;
  /** #3029: the dashboard had no route for the address asked. */
  deadLink?: boolean;
}) {
  const name = useInstanceName();
  const failed = error !== undefined;
  return (
    <>
      <h1>Log in to {name}</h1>
      <p className="lead">Use your work email to open {name}.</p>
      {deadLink && !failed && <Note>{DEAD_LINK}</Note>}
      {error === "expired" ? (
        <Note tone="bad">Login took too long. Try again.</Note>
      ) : (
        failed && (
          <Note tone="bad">
            <b>Login didn't finish.</b>
            The login link expired or was cancelled. Try again.
          </Note>
        )
      )}
      <div className="stack">
        <a
          className="b pri"
          href={next === "/" ? AUTH.login : startHref(AUTH.login, next)}
          onClick={armSameTabLogin(next)}
        >
          <KeyIcon />
          Continue with single sign-on
        </a>
      </div>
      <p className="fine">
        You'll confirm your email with a one-time PIN or your organization's
        login.
      </p>
    </>
  );
}

/** A dead end the server refused with: removed, or no open seats. */
function Stopped({
  title,
  lead,
  next,
}: {
  title: string;
  lead: string;
  next: string;
}) {
  return (
    <>
      <h1>{title}</h1>
      <p className="lead">{lead}</p>
      <div className="stack">
        <Link to={SIGN_IN_PAGE as string} search={{ next }} className="b sec">
          Log in with another account
        </Link>
      </div>
    </>
  );
}

/**
 * Google signs the company in; emailed codes cover the trial and invited
 * guests (Design D8, option C). With Google on, the code steps live on their
 * own page, `?method=code`, reached from the guest row; `next` is already
 * through `safeNext` and every link here carries it.
 */
function HostedSignIn({
  providers,
  error,
  next,
  method,
  via,
  link,
  relay,
  deadLink,
}: {
  providers: AuthProviders;
  error: SignInError | null;
  /** #3029: `next` named a path with no route; it is already "/". */
  deadLink?: boolean;
  next: string;
  /** #2590 G2: needs_code came with link=1 (the server holds the address). */
  link?: boolean;
  /** #3087: Apple Hide My Email private relay (?relay=1). */
  relay?: boolean;
  method?: "code";
  /** Which sign-in refused a no_access. */
  via?: SignInVia;
}) {
  const name = useInstanceName();
  const [step, setStep] = useState<"email" | "code">("email");
  // #2590 G2 (b): "Email me a code" opens the code form.
  const [codeForm, setCodeForm] = useState(false);
  const onStep = useCallback((next: "email" | "code") => setStep(next), []);
  // A provider's start must be a same-origin path: a hostile one is dropped.
  const google = providers.providers.find(
    (p): p is Extract<typeof p, { id: "google" }> =>
      p.id === "google" && safeNext(p.start) === p.start,
  );
  const microsoft = providers.providers.find(
    (p): p is Extract<typeof p, { id: "microsoft" }> =>
      p.id === "microsoft" && safeNext(p.start) === p.start,
  );
  const github = providers.providers.find(
    (p): p is Extract<typeof p, { id: "github" }> =>
      p.id === "github" && safeNext(p.start) === p.start,
  );
  const apple = providers.providers.find(
    (p): p is Extract<typeof p, { id: "apple" }> =>
      p.id === "apple" && safeNext(p.start) === p.start,
  );
  const access = providers.providers.find(
    (p): p is Extract<typeof p, { id: "access" }> =>
      p.id === "access" && safeNext(p.start) === p.start,
  );
  const email = providers.providers.find((p) => p.id === "email");
  const oauthProviders = [google, microsoft, github, apple].filter(
    (p): p is NonNullable<typeof p> => p !== undefined,
  );
  const extraOAuth = [microsoft, github, apple].filter(
    (p): p is NonNullable<typeof p> => p !== undefined,
  );
  // #2590 G2: the masked address the link names (PROVISIONAL, codeLink.ts).
  const navigate = useNavigate();
  // Link-only callbacks use the same continuation for every unlinked subject.
  // Older callbacks and Google also supply the needs_code error.
  const linkStep = error === "needs_code" || (link === true && error === null);
  const wantLink = linkStep && link === true && !!email;
  const linkQuery = useCodeLink(wantLink);
  const linked = wantLink ? linkQuery : null;
  // No link any more (404): start over, at the sign-in page.
  const startOver = useCallback(
    () =>
      void navigate({
        to: SIGN_IN_PAGE as string,
        search: { next } as never,
        replace: true,
      }),
    [navigate, next],
  );
  // The link is gone (404) or can't be read: the usual page, with "That took
  // too long. Start again." above it (needs_code without link=1).
  const linkGone = wantLink && (linkQuery.data === null || linkQuery.isError);
  useEffect(() => {
    if (linkGone)
      void navigate({
        to: SIGN_IN_PAGE as string,
        search: { error: error ?? "failed", next } as never,
        replace: true,
      });
  }, [linkGone, navigate, next, error]);
  const domain = google?.domains[0];
  const googleHref = google ? startHref(google.start, next) : undefined;
  const banner = error ? (
    <Note tone="bad">{errorCopy(error, name, domain, via)}</Note>
  ) : (
    deadLink && <Note>{DEAD_LINK}</Note>
  );
  const heading = <h1>Log in to {name}</h1>;
  const buttonCount = oauthProviders.length + (access ? 1 : 0);
  const accessButton = (primary: boolean) =>
    access && (
      <a
        className={primary ? "b pri" : "b sec"}
        href={startHref(access.start, next)}
        onClick={armSameTabLogin(next)}
      >
        <KeyIcon />
        Continue with single sign-on
      </a>
    );
  const providerButton = (
    p: (typeof oauthProviders)[number],
    primary: boolean,
    label = `Continue with ${PROVIDER_LABEL[p.id]}`,
  ) => (
    <a
      key={p.id}
      className={primary ? "b pri" : "b sec"}
      href={startHref(p.start, next)}
      onClick={armSameTabLogin(next)}
    >
      <ProviderGlyph provider={p.id} />
      <span>{label}</span>
    </a>
  );

  // Access only: one button.
  if (oauthProviders.length === 0 && !email && access)
    return (
      <>
        {heading}
        <p className="lead">Use your work email to open {name}.</p>
        {banner}
        <div className="stack">{accessButton(true)}</div>
        <p className="fine">
          You'll confirm your email with a one-time PIN or your organization's
          login.
        </p>
      </>
    );

  if (oauthProviders.length === 0 && !email)
    return (
      <>
        {heading}
        <p className="lead">Login isn't set up yet. Ask your admin.</p>
      </>
    );

  // Trial: no OAuth providers yet, so codes are the main way in.
  if (oauthProviders.length === 0 && email)
    return (
      <>
        {step === "email" && (
          <>
            {heading}
            <p className="lead">
              Use the address your invite or link was sent to.
            </p>
            {banner}
          </>
        )}
        <CodeSignIn
          next={next}
          turnstileSiteKey={email.turnstileSiteKey}
          onStep={onStep}
        />
        {step === "email" && access && (
          <div className="stack" style={{ marginTop: 8 }}>
            {accessButton(false)}
          </div>
        )}
        {step === "email" && (
          <p className="fine">
            Codes go to work addresses and invited guests. Once your admin
            connects Google, you'll log in with Google.
          </p>
        )}
      </>
    );

  const guests = email?.guests ? email : undefined;

  // #2590 G2 (a): Google couldn't confirm the shared address (needs_code,
  // link=1): the masked address the server holds, and a code for it when
  // codes are on; with codes off, only what to ask for.
  // #2590 G2 (a) with codes off: no link, no address (OA Product).
  if (linkStep && !email) {
    const googleOnly = Boolean(googleHref) && extraOAuth.length === 0;
    return (
      <>
        {heading}
        <Note>
          {relay
            ? APPLE_RELAY_NO_CODES
            : googleOnly
              ? NEEDS_CODE_NO_CODES
              : NEEDS_CODE_NO_CODES_NEUTRAL}
        </Note>
        {/* Design: a quiet way to try again with Google when Google-only; otherwise all enabled providers + back link so never a dead end. */}
        {googleOnly && googleHref ? (
          <div className="stack">
            <a
              className="b sec"
              href={googleHref}
              onClick={armSameTabLogin(next)}
            >
              Try another account
            </a>
          </div>
        ) : (
          <>
            <div className="stack">
              {oauthProviders.map((p) => providerButton(p, false))}
              {accessButton(false)}
            </div>
            <p className="fine">
              <Link
                to={SIGN_IN_PAGE as string}
                search={{ next }}
                className="lk"
              >
                <span aria-hidden="true">‹ </span>Back to sign in
              </Link>
            </p>
          </>
        )}
      </>
    );
  }

  if (linked) {
    const isRelay = linked.data?.relay === true;
    const linkNotice = linked.data
      ? isRelay
        ? appleRelayNotice(linked.data.maskedEmail)
        : linked.data.provider === "google"
          ? needsCode(linked.data.maskedEmail)
          : linked.data.provider
            ? `${PROVIDER_LABEL[linked.data.provider]} couldn't confirm ${linked.data.maskedEmail}. We'll email a code to that address. After that, ${PROVIDER_LABEL[linked.data.provider]} works.`
            : google && extraOAuth.length === 0
              ? needsCode(linked.data.maskedEmail)
              : NEEDS_CODE_NEUTRAL
      : null;
    return (
      <>
        {step === "email" && heading}
        {linked.data && email ? (
          <>
            {step === "email" && linkNotice && <Note>{linkNotice}</Note>}
            <CodeSignIn
              next={next}
              turnstileSiteKey={email.turnstileSiteKey}
              googleHref={googleHref}
              onStep={onStep}
              link={{
                maskedEmail: linked.data.maskedEmail,
                ...(isRelay ? { relay: true } : {}),
              }}
              onStartOver={startOver}
              submitLabel="Email me a code"
            />
            {step === "email" && (
              <p className="fine">
                <Link
                  to={SIGN_IN_PAGE as string}
                  search={{ next }}
                  className="lk"
                >
                  Try another account
                </Link>
              </p>
            )}
          </>
        ) : (
          // Pending, or gone/unreadable and on its way to the usual page.
          <p aria-busy="true" />
        )}
      </>
    );
  }

  // #2590 G2 (b): Google said no_access, they used another account. Try
  // another, or get a code at the shared address (no link: an empty field).
  if (error === "no_access" && via === "google" && google && isPageLink(next))
    return (
      <>
        {step === "email" && (
          <>
            {heading}
            <Note>{email ? WRONG_ACCOUNT : WRONG_ACCOUNT_NO_CODES}</Note>
          </>
        )}
        {codeForm && email ? (
          <CodeSignIn
            next={next}
            turnstileSiteKey={email.turnstileSiteKey}
            googleHref={googleHref}
            onStep={onStep}
            submitLabel="Email me a code"
          />
        ) : (
          <div className="stack">
            <a
              className="b pri"
              href={googleHref}
              onClick={armSameTabLogin(next)}
            >
              Try another account
            </a>
            {email && (
              <button
                type="button"
                className="b sec"
                onClick={() => setCodeForm(true)}
              >
                <MailIcon />
                Email me a code
              </button>
            )}
          </div>
        )}
      </>
    );

  // The guest code page: email step, then the code step.
  if (guests && method === "code")
    return (
      <>
        {step === "email" && (
          <>
            <h1>Get a login code</h1>
            <p className="lead">
              Use the address your invite or link was sent to.
            </p>
            {banner}
          </>
        )}
        <CodeSignIn
          next={next}
          turnstileSiteKey={guests.turnstileSiteKey}
          googleHref={googleHref}
          onStep={onStep}
        />
        {step === "email" &&
          (googleHref ? (
            <p className="fine">
              {domain
                ? `Have a Google account at ${domain}?`
                : "Have a work Google account?"}{" "}
              <a
                href={googleHref}
                className="lk"
                onClick={armSameTabLogin(next)}
              >
                Continue with Google
              </a>
              .
            </p>
          ) : (
            <p className="fine">
              <Link
                to={SIGN_IN_PAGE as string}
                search={{ next }}
                className="lk"
              >
                Choose another way to log in
              </Link>
            </p>
          ))}
      </>
    );

  // #3029: a refused Google account on the plain page gets the same
  // "Try another account" action the share-link page has (same Google start).
  const wrongGoogle = error === "no_access" && via === "google";

  // Google and/or Microsoft/GitHub/Apple (#3087), plus login codes when
  // they're on (#3179): codes are a normal way in for members, never a
  // guest-only path.
  const googleAccount = domain
    ? `your ${domain} Google account`
    : "your Google account";
  const codeLink = (
    <Link
      to={SIGN_IN_PAGE as string}
      search={{ method: "code", next }}
      className="b sec"
    >
      <MailIcon />
      Email me a code
    </Link>
  );
  const subtitle =
    google && buttonCount === 1
      ? guests
        ? `Use ${googleAccount} or a login code.`
        : `Use ${googleAccount}.`
      : "Choose how to log in.";
  return (
    <>
      {heading}
      <p className="lead">{subtitle}</p>
      {banner}
      <div className="stack">
        {oauthProviders.map((p, index) =>
          providerButton(
            p,
            index === 0,
            p.id === "google" && wrongGoogle
              ? "Try another account"
              : undefined,
          ),
        )}
        {accessButton(oauthProviders.length === 0)}
        {guests && buttonCount === 1 && codeLink}
      </div>
      {guests && buttonCount > 1 && (
        <>
          <div className="or">or</div>
          <div className="stack">{codeLink}</div>
        </>
      )}
      {/* #3029: only the plain page, not a share link or a refusal; the long
          list of providers has no room for it (#5959 design). */}
      {google && buttonCount === 1 && !error && !isPageLink(next) && (
        <p data-invited-help="" className="fine">
          {guests ? INVITED_HELP_CODES : INVITED_HELP}
        </p>
      )}
    </>
  );
}

/**
 * A named invite (#5958, dq3Yp4PywsnN2wrB v8): the providers that admit the
 * invited address, out of those this instance offers. Once a code is pending
 * the code step has the whole tile.
 */
function Invited({
  invite,
  token,
  providers,
  next,
}: {
  invite: Extract<InviteInfo, { status: "active" }>;
  token: string;
  providers: AuthProviders;
  next: string;
}) {
  const navigate = useNavigate();
  const [step, setStep] = useState<"email" | "code">("email");
  const onStep = useCallback((s: "email" | "code") => setStep(s), []);
  // #5958: "use a different email" exits invite mode (strips ?invite=) and
  // opens the standard email-code input while preserving safe `next`.
  const onStartOver = useCallback(
    () =>
      void navigate({
        to: SIGN_IN_PAGE as string,
        search: { method: "code", next } as never,
        replace: true,
      }),
    [navigate, next],
  );
  const google = providers.providers.find(
    (p): p is Extract<typeof p, { id: "google" }> =>
      p.id === "google" &&
      safeNext(p.start) === p.start &&
      invite.methods.includes("google"),
  );
  const email = providers.providers.find(
    (p): p is Extract<typeof p, { id: "email" }> =>
      p.id === "email" && invite.methods.includes("email"),
  );
  return (
    <>
      {step === "email" && (
        <>
          <h1>
            {invite.inviter} invited you to {invite.workspace}
          </h1>
          <p className="lead">
            Join the pages, decisions and notes {invite.workspace} shares with
            its agents.
          </p>
          {google && (
            <div className="stack">
              <a
                className="b pri"
                href={startHref(google.start, next)}
                onClick={armSameTabLogin(next)}
              >
                <ProviderGlyph provider="google" />
                <span>Join with Google</span>
              </a>
            </div>
          )}
        </>
      )}
      {email && (
        <CodeSignIn
          next={next}
          turnstileSiteKey={email.turnstileSiteKey}
          onStep={onStep}
          onStartOver={onStartOver}
          invite={token}
          secondary={google !== undefined}
        />
      )}
      {step === "email" && (
        <p className="fine">
          Use <b>{invite.maskedEmail}</b>, the address this invite was sent to.
        </p>
      )}
    </>
  );
}

/**
 * `/sign-in`. `error` is a refused redirect sign-in: it is parsed against the
 * known list (an unknown value shows the "failed" copy and is never rendered).
 * `next` is where the person was going and only travels through `safeNext`.
 */
export function SignIn({
  error,
  next,
  method,
  via,
  link,
  relay,
  dead,
  invite,
}: {
  /** #5958: ?invite=, the signed token from an invite email. */
  invite?: string;
  /** #3029: ?dead=1, the dashboard had no route for the address asked. */
  dead?: boolean;
  error?: string;
  next?: string;
  method?: string;
  via?: string;
  /** #2590 G2: ?link=1, the server holds a refused guest's address. */
  link?: boolean;
  /** #3087: ?relay=1, Apple Hide My Email private relay link flow. */
  relay?: boolean;
}) {
  useDocumentTitle("Log in");
  // Visiting or returning to /sign-in without finishing login must never clear
  // a tab's "Continue in browser" choice or leave a stale post-login handoff armed.
  useEffect(() => {
    clearPostLoginHandoff();
    const onPageShow = () => clearPostLoginHandoff();
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
  const providers = useAuthProviders();
  const parsed =
    error !== undefined ? SignInErrorSchema.safeParse(error) : null;
  const shownError = parsed ? (parsed.success ? parsed.data : "failed") : null;
  const parsedVia = via !== undefined ? SignInViaSchema.safeParse(via) : null;
  const safeVia = parsedVia?.success ? parsedVia.data : undefined;
  // #3029: the dashboard itself sent an anonymous visitor here from a path it
  // has no route for (?dead=1); server redirects never carry the flag. A
  // `next` wins: dead=1 beside one is not ours, so it is ignored.
  const deadLink = dead === true && !next;
  const name = useInstanceName();
  const to = safeNext(next);
  // #2590 G2 (b): a share link's refused Google account keeps its code option.
  const shareRefusal = via === "google" && isPageLink(to);
  const invited = useInvite(shownError === null ? invite : undefined);
  const refused = useRefused(shownError === "no_access" && !shareRefusal);
  const access = (hosted: boolean) => (
    <SplitShell hosted={hosted}>
      <AccessSignIn error={error} next={to} deadLink={deadLink} />
    </SplitShell>
  );
  if (!providers.data)
    // An older server or a network failure: today's page. Still asking: a
    // skeleton, never a claim about the mode that may change in a moment.
    return providers.isError ? (
      access(false)
    ) : (
      <SplitShell hosted={null}>
        <Loading />
      </SplitShell>
    );
  const data = providers.data;
  // Direct mode covers hosted and self-hosted installs alike; an older server
  // doesn't say which, so claim neither. An older server's Access mode is
  // self-hosted, as before.
  const hosted =
    data.mode === "access" ? (data.hosted ?? false) : (data.hosted ?? null);
  if (shownError === "invite_expired")
    return (
      <SplitShell hosted={hosted}>
        <Stopped
          title="This invite has expired"
          lead={`Ask whoever invited you to ${name} to send a new one.`}
          next={to}
        />
      </SplitShell>
    );
  if (invited.isLoading)
    return (
      <SplitShell hosted={hosted}>
        <Loading />
      </SplitShell>
    );
  if (invite !== undefined && invited.data?.status === "expired")
    return (
      <SplitShell hosted={hosted}>
        <Stopped
          title="This invite has expired"
          lead={`Ask whoever invited you to ${invited.data.workspace} to send a new one.`}
          next={to}
        />
      </SplitShell>
    );
  // Active Access-only invites intentionally fall back to AccessSignIn because
  // DoR dq3Yp4PywsnN2wrB v8 `invite-team` draws Google + email code only.
  if (data.mode === "access") return access(data.hosted ?? false);
  if (shownError === "removed" || shownError === "seat_limit")
    return (
      <QuietShell hosted={hosted}>
        {shownError === "removed" ? (
          <Stopped
            title={`Your access to ${name} was removed`}
            lead="Ask your admin if this is a mistake."
            next={to}
          />
        ) : (
          <Stopped
            title={`${name} isn't taking new members right now`}
            lead="Ask an owner or admin for an invite."
            next={to}
          />
        )}
      </QuietShell>
    );
  if (refused.isLoading)
    return (
      <SplitShell hosted={hosted}>
        <Loading />
      </SplitShell>
    );
  if (shownError === "no_access" && !shareRefusal && refused.data)
    return (
      <QuietShell hosted={hosted}>
        <NoAccessScreen
          name={name}
          email={refused.data.email}
          action={
            <Link
              to={SIGN_IN_PAGE as string}
              search={{ next: to }}
              className="b pri"
            >
              Try another account
            </Link>
          }
        />
      </QuietShell>
    );
  if (invite !== undefined && invited.data?.status === "active")
    return (
      <SplitShell hosted={hosted}>
        <Invited
          invite={invited.data}
          token={invite}
          providers={data}
          next={to}
        />
      </SplitShell>
    );
  const buttons = data.providers.filter((p) => p.id !== "email").length;
  return (
    <SplitShell hosted={hosted} tall={buttons > 2}>
      <HostedSignIn
        providers={data}
        error={shownError}
        next={to}
        deadLink={deadLink}
        method={method === "code" ? "code" : undefined}
        via={safeVia}
        link={link}
        relay={relay}
      />
    </SplitShell>
  );
}
