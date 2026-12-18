import "./styles/chrome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import type { FindBridge } from "../preload/find.ts";
import type { TrayBridge } from "../preload/tray.ts";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { FindBar } from "./components/FindBar.tsx";
import { TrayApp } from "./components/TrayPopover.tsx";
import { DesktopApp } from "./DesktopApp.tsx";

declare global {
  interface Window {
    oaDesktop?: ChromeDesktopApi;
    oaFind?: FindBridge;
    oaTray?: TrayBridge;
  }
}

const mount = document.getElementById("root");
if (mount) {
  if (window.oaFind) document.documentElement.classList.add("oa-find-root");
  createRoot(mount).render(
    <StrictMode>
      <ErrorBoundary>
        {window.oaFind ? (
          <FindBar bridge={window.oaFind} />
        ) : window.oaTray ? (
          <TrayApp bridge={window.oaTray} />
        ) : (
          <DesktopApp bridge={window.oaDesktop} />
        )}
      </ErrorBoundary>
    </StrictMode>,
  );
}
