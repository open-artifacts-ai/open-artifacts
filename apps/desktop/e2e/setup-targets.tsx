import "../src/renderer/styles/chrome.css";
import { createRoot } from "react-dom/client";
import { ConnectorsPanel } from "../src/renderer/components/ConnectorsPanel.tsx";
import { OnboardingConnectView } from "../src/renderer/components/OnboardingConnectView.tsx";

const params = new URLSearchParams(location.search);
const props = {
  os: "mac",
  theme: "light",
  connectors: params.has("empty")
    ? []
    : [
        {
          id: "cursor",
          displayName: "Cursor",
          status: "installed",
          detected: true,
          configPath: null,
        } as const,
      ],
  guided: params.has("guided") ? ["pi" as const] : [],
  onConnect: () => undefined,
  onRedetect: () => {},
  mcpUrl: "https://example.test/mcp",
} as const;
const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    params.has("onboarding") ? (
      <OnboardingConnectView
        {...props}
        workspaceHost="example.test"
        onOpenWorkspace={() => {}}
        onCopyMcpUrl={() => {}}
      />
    ) : (
      <div style={{ height: "100vh", overflow: "auto" }}>
        <ConnectorsPanel {...props} />
      </div>
    ),
  );
