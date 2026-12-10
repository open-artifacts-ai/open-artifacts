import "./styles/chrome.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { ChromeDesktopApi } from "../preload/chrome-bridge.ts";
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
      <DesktopApp bridge={window.oaDesktop} />
    </StrictMode>,
  );
}
