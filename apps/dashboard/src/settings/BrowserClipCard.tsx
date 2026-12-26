// #6011: Browser clip settings card under Settings > Connections.
// Design of Record: https://hq.open-artifacts.app/a/V53doTD9rLQuRqfF (v1).
// Strictly gated behind Quonfig flag `capture.chrome_extension` (default false):
// when off (or for guests / capped / PAT callers), renders nothing and issues
// zero API calls. Unlike the Save-from-URL offer and + New row, this card stays
// visible on every browser (showing "another browser" copy off Chrome desktop)
// and stays visible even after dismissing the Save-from-URL offer.

import { CHROME_EXTENSION_STORE_URL } from "@oa/shared";
import { useMemo } from "react";
import {
  useCanUseChromeExtensionStatus,
  useChromeExtensionStatus,
} from "../api/chromeExtension";
import { ApiClientError } from "../api/client";
import {
  BrowserClipIcon,
  ExternalLinkIcon,
} from "../capture/ChromeExtensionIcons";
import { canRunChromeExtension } from "../capture/chromeExtensionBrowser";
import "./emailCapture.css";

export function BrowserClipCard() {
  const canUse = useCanUseChromeExtensionStatus();
  if (!canUse) return null;
  return <BrowserClipPanel />;
}

function BrowserClipPanel() {
  const query = useChromeExtensionStatus(true);
  const isChromeDesktop = useMemo(() => canRunChromeExtension(), []);

  if (
    query.error instanceof ApiClientError &&
    (query.error.status === 404 || query.error.status === 403)
  ) {
    return null;
  }

  const status = query.data;
  const view: "added" | "get" | "other" | null = status
    ? status.connected
      ? "added"
      : isChromeDesktop
        ? "get"
        : "other"
    : null;

  return (
    <section
      className="oa-email-capture"
      aria-labelledby="oa-browser-clip-h"
      data-testid="browser-clip-card"
    >
      <div className="oa-email-capture-card">
        <div className="oa-email-capture-head">
          <i className="oa-email-capture-seal" aria-hidden="true">
            <BrowserClipIcon size={17} />
          </i>
          <h2 id="oa-browser-clip-h">Browser clip</h2>
        </div>

        {query.isPending && (
          <div className="oa-email-capture-rule">
            <p role="status" className="oa-email-capture-loading">
              Loading browser clip settings...
            </p>
          </div>
        )}

        {query.isError && (
          <div className="oa-email-capture-rule">
            <div className="oa-email-capture-error" role="alert">
              Couldn't load browser clip settings.
            </div>
            <div className="oa-email-capture-retry">
              <button
                type="button"
                className="oa-email-capture-btn"
                onClick={() => void query.refetch()}
              >
                Retry
              </button>
            </div>
          </div>
        )}

        {view && (
          <div className="oa-email-capture-rule">
            <div className="oa-email-capture-line">
              <span className="oa-email-capture-label">
                {view === "added"
                  ? "Added to Chrome"
                  : "Save pages from Chrome"}
              </span>
              {view === "get" && (
                <a
                  href={CHROME_EXTENSION_STORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="oa-email-capture-btn"
                >
                  <ExternalLinkIcon size={14} />
                  Get the extension
                </a>
              )}
            </div>
            <p className="oa-email-capture-copy">
              {view === "added"
                ? "Press Alt+Shift+O on any page, or right-click and choose Save page to Open Artifacts. Only you can read what you save."
                : view === "get"
                  ? "Clip a page, a selection or a screenshot, even when the page needs your sign-in. Only you can read what you save."
                  : "The extension works in Chrome and browsers that run Chrome extensions, on a computer."}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
