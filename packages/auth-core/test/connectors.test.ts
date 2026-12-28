import { describe, expect, it } from "vitest";
import {
  ALLOWED_EXTRA_AUTHORIZE_PARAMS,
  brokerConnectorRedeemRequest,
  brokerConnectorRefreshRequest,
  brokerConnectorStatusRequest,
  CONNECTOR_OAUTH_SPECS,
  connectorBrokerPaths,
  connectorBrokerStateDomain,
  GOOGLE_AUTHORIZE_URL,
  GOOGLE_TOKEN_URL,
  isStaticOAuthConnectorPreset,
  STATIC_OAUTH_CONNECTOR_PRESETS,
  safeExtraAuthorizeParams,
} from "../src/index.js";

const SIGNING_KEY = Buffer.concat([
  Buffer.from("302e020100300506032b657004220420", "hex"),
  Buffer.alloc(32, 5),
]).toString("base64url");

describe("static OAuth connector specs", () => {
  it("lists GitHub, Slack, and the three Google Workspace presets", () => {
    expect(STATIC_OAUTH_CONNECTOR_PRESETS).toEqual([
      "github",
      "slack",
      "google-drive",
      "gmail",
      "google-calendar",
    ]);
    for (const preset of STATIC_OAUTH_CONNECTOR_PRESETS) {
      expect(isStaticOAuthConnectorPreset(preset)).toBe(true);
    }
    for (const other of [
      "linear",
      "notion",
      "sentry",
      "figma",
      "",
      null,
      undefined,
    ]) {
      expect(isStaticOAuthConnectorPreset(other)).toBe(false);
    }
  });

  it("configures Google Drive, Gmail, and Google Calendar with official MCP endpoints, shared credentials, read/write scopes, and offline consent params", () => {
    const drive = CONNECTOR_OAUTH_SPECS["google-drive"];
    expect(drive.name).toBe("Google Drive");
    expect(drive.serverUrl).toBe("https://drivemcp.googleapis.com/mcp/v1");
    expect(drive.authorizeUrl).toBe(GOOGLE_AUTHORIZE_URL);
    expect(drive.tokenUrl).toBe(GOOGLE_TOKEN_URL);
    expect(drive.scopes).toBe(
      "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file",
    );

    const gmail = CONNECTOR_OAUTH_SPECS.gmail;
    expect(gmail.name).toBe("Gmail");
    expect(gmail.serverUrl).toBe("https://gmailmcp.googleapis.com/mcp/v1");
    expect(gmail.authorizeUrl).toBe(GOOGLE_AUTHORIZE_URL);
    expect(gmail.tokenUrl).toBe(GOOGLE_TOKEN_URL);
    expect(gmail.scopes).toBe(
      "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.compose",
    );

    const calendar = CONNECTOR_OAUTH_SPECS["google-calendar"];
    expect(calendar.name).toBe("Google Calendar");
    expect(calendar.serverUrl).toBe(
      "https://calendarmcp.googleapis.com/mcp/v1",
    );
    expect(calendar.authorizeUrl).toBe(GOOGLE_AUTHORIZE_URL);
    expect(calendar.tokenUrl).toBe(GOOGLE_TOKEN_URL);
    expect(calendar.scopes).toBe(
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events",
    );

    for (const preset of [
      "google-drive",
      "gmail",
      "google-calendar",
    ] as const) {
      const spec = CONNECTOR_OAUTH_SPECS[preset];
      expect(spec.clientIdVar).toBe("GOOGLE_MCP_CLIENT_ID");
      expect(spec.clientSecretVar).toBe("GOOGLE_MCP_CLIENT_SECRET");
      expect(spec.extraAuthorizeParams).toEqual({
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
      });
    }
  });

  it("assigns distinct state domains and signed broker paths per preset", async () => {
    const domains = new Set(
      STATIC_OAUTH_CONNECTOR_PRESETS.map((p) => connectorBrokerStateDomain(p)),
    );
    expect(domains.size).toBe(STATIC_OAUTH_CONNECTOR_PRESETS.length);

    const signer = {
      url: "https://auth.open-artifacts.app",
      installId: "i6066abcdefg",
      signingKey: SIGNING_KEY,
    };
    for (const preset of [
      "google-drive",
      "gmail",
      "google-calendar",
    ] as const) {
      const paths = connectorBrokerPaths(preset);
      const redeem = await brokerConnectorRedeemRequest(signer, preset, {
        code: "c1",
        verifier: "v".repeat(43),
        nonce: "n1",
        bstate: "st1",
      });
      expect(new URL(redeem.url).pathname).toBe(paths.redeem);
      const refresh = await brokerConnectorRefreshRequest(signer, preset, {
        refreshToken: "rt1",
      });
      expect(new URL(refresh.url).pathname).toBe(paths.refresh);
      const status = await brokerConnectorStatusRequest(signer, preset);
      expect(new URL(status.url).pathname).toBe(paths.status);
    }
  });

  it("strictly allowlists extraAuthorizeParams and rejects all security-critical OAuth parameter collisions", () => {
    expect(ALLOWED_EXTRA_AUTHORIZE_PARAMS).toEqual([
      "access_type",
      "prompt",
      "include_granted_scopes",
    ]);

    expect(
      safeExtraAuthorizeParams({
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        client_id: "attacker-client",
        redirect_uri: "https://evil.example/cb",
        state: "forged-state",
        code_challenge: "forged-challenge",
        code_challenge_method: "plain",
        response_type: "token",
        scope: "https://www.googleapis.com/auth/drive",
        login_hint: "victim@example.com",
      }),
    ).toEqual({
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    });

    expect(
      safeExtraAuthorizeParams({
        access_type: "",
        prompt: undefined,
      }),
    ).toEqual({});
    expect(safeExtraAuthorizeParams(undefined)).toEqual({});
  });
});
