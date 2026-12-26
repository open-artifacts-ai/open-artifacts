/** The two sign-in layouts and their shared pieces (#5959). */
import { brand } from "@oa/ui/brand";
import { type ReactNode, useEffect, useState } from "react";
import { Layers } from "./Layers";
import "./auth.css";

/**
 * Docs, and on the hosted product its Privacy and Terms. `hosted` is null
 * until the server says, so an unknown install never claims to be either.
 */
function Footer({ hosted }: { hosted: boolean | null }) {
  const link = (href: string, label: string) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
  return (
    <nav className="foot" aria-label="Open Artifacts">
      {link("https://docs.open-artifacts.com", "Docs")}
      {hosted && link("https://open-artifacts.com/privacy/", "Privacy")}
      {hosted && link("https://open-artifacts.com/terms/", "Terms")}
      {hosted !== null && (
        <span className="host">
          {hosted ? "Hosted by Open Artifacts" : "Self-hosted workspace"}
        </span>
      )}
    </nav>
  );
}

const Wordmark = () => (
  <>
    <img className="wm oa-lt" src={brand.logo} alt="" aria-hidden="true" />
    <img className="wm oa-dk" src={brand.logoDark} alt="" aria-hidden="true" />
  </>
);

/** Form tile beside the sky tile: logging in and accepting an invite. */
export function SplitShell({
  hosted,
  tall,
  children,
}: {
  hosted: boolean | null;
  /** A long form starts its heading 48px higher. */
  tall?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="oa-auth">
      <div className="tiles">
        <div className={tall ? "tile entry tall" : "tile entry"}>
          <Wordmark />
          <div className="body">{children}</div>
          <Footer hosted={hosted} />
        </div>
        <div className="tile sky">
          <div className="bend" />
          <img className="wm" src={brand.logoSky} alt="" aria-hidden="true" />
          <Layers />
          <p className="tag">
            The context, memory and communication layer for humans and agents.
          </p>
        </div>
      </div>
    </div>
  );
}

/** The mark's inner square shows the state of a dead end. */
function BigMark() {
  return (
    <svg className="big" viewBox="0 0 32 32" aria-hidden="true">
      <path
        className="fr"
        d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
      />
      <path
        className="ac"
        d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5z"
      />
      <rect className="st" x="11" y="11" width="10" height="10" rx="1.6" />
    </svg>
  );
}

/** One matte tile, no sky: every dead end. */
export function QuietShell({
  hosted,
  children,
}: {
  hosted: boolean | null;
  children: ReactNode;
}) {
  return (
    <div className="oa-auth">
      <div className="tiles quiet">
        <div className="tile q">
          <Wordmark />
          <div className="body">
            <BigMark />
            {children}
          </div>
          <Footer hosted={hosted} />
        </div>
      </div>
    </div>
  );
}

const Icon = ({ children }: { children: ReactNode }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);
export const InfoIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5M12 8h.01" />
  </Icon>
);
export const KeyIcon = () => (
  <Icon>
    <circle cx="7.5" cy="15.5" r="4.5" />
    <path d="m10.7 12.3 9.3-9.3M16 7l3 3" />
  </Icon>
);
export const MailIcon = () => (
  <Icon>
    <rect x="3" y="5" width="18" height="14" rx="3" />
    <path d="m4 8 8 5.5L20 8" />
  </Icon>
);

/** A note on the form: `bad` is announced at once, the others politely. */
export function Note({
  tone = "info",
  children,
}: {
  tone?: "info" | "bad";
  children: ReactNode;
}) {
  return (
    <div
      className={tone === "bad" ? "nt bad" : "nt"}
      role={tone === "bad" ? "alert" : "status"}
    >
      <InfoIcon />
      <span>{children}</span>
    </div>
  );
}

/** Shown only when the list of providers takes longer than 300ms. */
export function Loading() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 300);
    return () => clearTimeout(timer);
  }, []);
  if (!slow) return null;
  return (
    <div role="status" aria-label="Loading">
      <div className="sk" style={{ height: 38, width: "78%" }} />
      <div className="sk" style={{ height: 18, width: "92%", marginTop: 18 }} />
      <div
        className="sk"
        style={{ height: 48, borderRadius: 99, marginTop: 30 }}
      />
      <div
        className="sk"
        style={{ height: 48, borderRadius: 99, marginTop: 8 }}
      />
    </div>
  );
}
