import {
  type ConnectorAuthType,
  type ConnectorSummary,
  type ConnectorsListResponse,
  ConnectorTestInputSchema,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiClientError } from "../api/client";
import {
  connectorsKey,
  createConnector,
  discover,
  rotateConnectorSecret,
} from "../api/connectors";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { ConnectorLogo } from "./logos";
import { startErrorTitle } from "./oauthErrors";
import "./connectors.css";

function connectorError(error: unknown, saving: boolean) {
  if (error instanceof ApiClientError) {
    switch (error.code) {
      case "connector_exists":
        return "This connector already exists.";
      case "ssrf_blocked":
        return "This server is blocked. Use a public HTTPS URL.";
      case "invalid_connector_url":
        return "Enter a valid HTTPS server URL.";
      case "connector_oauth_unavailable":
      case "connector_unreachable":
        return startErrorTitle(error);
    }
  }
  return saving
    ? "Couldn't save connector. Check your credentials and try again."
    : "Couldn't reach this server. Check that the URL is public and the credentials are valid.";
}

// Immediate feedback only. The server validates the URL, blocks private IP
// literals and internal hostnames, and enforces same-origin HTTPS redirects.
export function publicHttps(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.hash)
      return false;
    if (host.startsWith("[")) return /^\[[23][a-f0-9]{3}:/.test(host);
    if (!host.includes(".") || /(^|\.)(localhost|local|internal)$/.test(host))
      return false;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
    const [a, b] = host.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  } catch {
    return false;
  }
}

const HEADER_NAME_RE = /^[a-zA-Z][\w-]{0,62}$/;

export function AddConnector({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [serverUrl, setUrl] = useState("");
  const [authType, setAuth] = useState<ConnectorAuthType>("oauth");
  const [token, setToken] = useState("");
  const [headerName, setHeaderName] = useState("X-API-Key");
  const [headerValue, setHeaderValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] =
    useState<Awaited<ReturnType<typeof discover>>>();
  const client = useQueryClient();

  useEffect(() => {
    return () => {
      setToken("");
      setHeaderValue("");
    };
  }, []);

  const valid = publicHttps(serverUrl);

  async function submit() {
    const trimmedHeader = headerName.trim();
    const trimmedKey = headerValue.trim();
    if (
      authType === "header" &&
      (!HEADER_NAME_RE.test(trimmedHeader) || !trimmedKey)
    ) {
      setError("Enter a valid header name and API key.");
      return;
    }
    const input = ConnectorTestInputSchema.safeParse({
      serverUrl,
      authType,
      ...(authType === "bearer" ? { bearerToken: token } : {}),
      ...(authType === "header"
        ? { customHeaders: { [trimmedHeader]: trimmedKey } }
        : {}),
    });
    if (!valid || !input.success || !name.trim()) {
      setError("Enter a name, a public HTTPS URL and valid credentials.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      if (!preview) {
        setPreview(await discover(input.data));
        return;
      }
      await createConnector({ ...input.data, name: name.trim() });
      setToken("");
      setHeaderValue("");
      void client.invalidateQueries({ queryKey: connectorsKey });
      close();
    } catch (err) {
      setError(connectorError(err, !!preview));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add custom MCP" onClose={close} footer={null} sheetOnPhone>
      <div className="connectors connector-modal">
        <div className="conn-modal-mark">
          <ConnectorLogo presetId={null} />
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          onChange={() => {
            setPreview(undefined);
            setError("");
          }}
        >
          <fieldset disabled={busy}>
            <div className="field">
              <label htmlFor="connector-name">Name</label>
              <input
                id="connector-name"
                required
                maxLength={80}
                placeholder="Research"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="connector-url">Server URL (HTTPS)</label>
              <input
                id="connector-url"
                required
                maxLength={2048}
                placeholder="https://research.example.org/mcp"
                value={serverUrl}
                aria-invalid={!!serverUrl && !valid}
                aria-describedby="connector-hint"
                onChange={(e) => setUrl(e.target.value)}
              />
              <div
                id="connector-hint"
                className={
                  valid
                    ? "sr-only"
                    : serverUrl
                      ? "err"
                      : "text-xs text-muted-foreground"
                }
              >
                Must be a public HTTPS URL. Localhost and private network
                addresses are blocked.
              </div>
            </div>
            <div className="field">
              <label htmlFor="connector-auth">Authentication</label>
              <select
                id="connector-auth"
                value={authType}
                onChange={(e) => {
                  setAuth(e.target.value as ConnectorAuthType);
                  setToken("");
                  setHeaderValue("");
                }}
              >
                <option value="oauth">OAuth</option>
                <option value="bearer">Bearer token</option>
                <option value="header">API key header</option>
                <option value="none">Public (read-only)</option>
              </select>
            </div>
            {authType === "bearer" && (
              <div className="field">
                <label htmlFor="connector-token">
                  Bearer token (stored encrypted)
                </label>
                <input
                  id="connector-token"
                  autoComplete="off"
                  type="password"
                  maxLength={8192}
                  required
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                />
              </div>
            )}
            {authType === "header" && (
              <>
                <div className="field">
                  <label htmlFor="connector-header-name">Header name</label>
                  <input
                    id="connector-header-name"
                    autoComplete="off"
                    maxLength={63}
                    required
                    placeholder="X-API-Key"
                    value={headerName}
                    onChange={(e) => setHeaderName(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="connector-header-value">
                    API key (stored encrypted)
                  </label>
                  <input
                    id="connector-header-value"
                    autoComplete="off"
                    type="password"
                    maxLength={4096}
                    required
                    value={headerValue}
                    onChange={(e) => setHeaderValue(e.target.value)}
                  />
                </div>
              </>
            )}
            {error && (
              <div className="err" role="alert">
                {error}
              </div>
            )}
            {preview && authType === "oauth" && !preview.totalTools ? (
              <p role="status" className="mb-3 text-muted-foreground">
                Authorize this account to discover its tools.
              </p>
            ) : (
              preview && (
                <div className="discovery-ok mb-3" role="status">
                  <strong>{preview.totalTools} tools discovered</strong>
                  <div>
                    Read ({preview.readTools.length}):{" "}
                    {preview.readTools.length ? (
                      <code>
                        {preview.readTools.map((t) => t.name).join(", ")}
                      </code>
                    ) : (
                      "None"
                    )}
                  </div>
                  <div>
                    Write ({preview.writeTools.length}):{" "}
                    {preview.writeTools.length ? (
                      <>
                        <code>
                          {preview.writeTools.map((t) => t.name).join(", ")}
                        </code>{" "}
                        {authType === "none"
                          ? "(blocked)"
                          : "(requires Ask approval by default)"}
                      </>
                    ) : (
                      "None"
                    )}
                  </div>
                </div>
              )
            )}
            <div className="conn-modal-end">
              <button type="button" className="conn-btn" onClick={close}>
                Cancel
              </button>
              <button type="submit" className="conn-btn conn-primary">
                {busy ? "Working…" : preview ? "Connect" : "Test connection"}
              </button>
            </div>
          </fieldset>
        </form>
      </div>
    </Modal>
  );
}

/** Rotates bearer token or API key header in place without disconnecting (#5846). */
export function RotateSecretModal({
  connector,
  close,
}: {
  connector: ConnectorSummary;
  close: () => void;
}) {
  const isHeader = connector.authType === "header";
  const [headerName, setHeaderName] = useState(
    connector.headerName || "X-API-Key",
  );
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const client = useQueryClient();

  useEffect(() => {
    return () => setSecret("");
  }, []);

  async function submit() {
    const trimmed = secret.trim();
    if (!trimmed) {
      setError(isHeader ? "Enter a new API key." : "Enter a new bearer token.");
      return;
    }
    const trimmedHeader = headerName.trim();
    if (isHeader && !HEADER_NAME_RE.test(trimmedHeader)) {
      setError("Enter a valid header name.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const patch = isHeader
        ? { customHeaders: { [trimmedHeader]: trimmed } }
        : { bearerToken: trimmed };
      const res = await rotateConnectorSecret(connector.id, patch);
      setSecret("");
      client.setQueriesData<ConnectorsListResponse>(
        { queryKey: connectorsKey },
        (data) =>
          data && {
            ...data,
            connectors: data.connectors.map((c) =>
              c.id === connector.id ? res.connector : c,
            ),
          },
      );
      if (!res.ok) {
        setError(
          "Saved, but the server rejected the new credential. Check it and try again.",
        );
        return;
      }
      toast({
        title: isHeader
          ? `${connector.name} API key updated.`
          : `${connector.name} token updated.`,
        tone: "success",
      });
      close();
    } catch (err) {
      setError(
        err instanceof ApiClientError && err.message
          ? err.message
          : "Couldn't update credential. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={
        isHeader
          ? `Update ${connector.name} API key`
          : `Update ${connector.name} token`
      }
      onClose={close}
      footer={null}
      sheetOnPhone
    >
      <div className="connectors connector-modal">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <fieldset disabled={busy}>
            <p className="mb-3 text-muted-foreground">
              Enter a new credential to replace the stored one without
              disconnecting this server.
            </p>
            {isHeader && (
              <div className="field">
                <label htmlFor="rotate-header-name">Header name</label>
                <input
                  id="rotate-header-name"
                  autoComplete="off"
                  maxLength={63}
                  required
                  value={headerName}
                  onChange={(e) => setHeaderName(e.target.value)}
                />
              </div>
            )}
            <div className="field">
              <label htmlFor="rotate-secret">
                {isHeader
                  ? "New API key (stored encrypted)"
                  : "New bearer token (stored encrypted)"}
              </label>
              <input
                id="rotate-secret"
                autoComplete="off"
                type="password"
                maxLength={isHeader ? 4096 : 8192}
                required
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </div>
            {error && (
              <div className="err" role="alert">
                {error}
              </div>
            )}
            <div className="conn-modal-end">
              <button type="button" className="conn-btn" onClick={close}>
                Cancel
              </button>
              <button type="submit" className="conn-btn conn-primary">
                {busy ? "Updating…" : "Save and verify"}
              </button>
            </div>
          </fieldset>
        </form>
      </div>
    </Modal>
  );
}
