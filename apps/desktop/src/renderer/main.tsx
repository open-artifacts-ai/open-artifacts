import "./styles/chrome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import type { TrayBridge } from "../preload/tray.ts";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { TrayApp } from "./components/TrayPopover.tsx";
import { DesktopApp } from "./DesktopApp.tsx";

declare global {
  interface Window {
    oaDesktop?: ChromeDesktopApi;
    oaTray?: TrayBridge;
  }
}

const mount = document.getElementById("root");
if (mount) {
  createRoot(mount).render(
    <StrictMode>
      <ErrorBoundary>
        {window.oaTray ? (
          <TrayApp bridge={window.oaTray} />
        ) : (
          <DesktopApp bridge={window.oaDesktop} />
        )}
      </ErrorBoundary>
    </StrictMode>,
  );
}
