import "./styles/chrome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { DesktopApp } from "./DesktopApp.tsx";

declare global {
  interface Window {
    oaDesktop?: ChromeDesktopApi;
  }
}

const mount = document.getElementById("root");
if (mount) {
  createRoot(mount).render(
    <StrictMode>
      <ErrorBoundary>
        <DesktopApp bridge={window.oaDesktop} />
      </ErrorBoundary>
    </StrictMode>,
  );
}
