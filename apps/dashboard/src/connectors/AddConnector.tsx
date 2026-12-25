import {
  type ConnectorAuthType,
  type ConnectorCatalogItem,
  ConnectorTestInputSchema,
} from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiClientError } from "../api/client";
import {
  connectorsKey,
  createConnector,
  discover,
  useConnectorOAuth,
} from "../api/connectors";
import { Modal } from "../layout/Modal";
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
    }
  }
  return saving
    ? "Couldn't save connector. Check your credentials and try again."
    : "Couldn't reach this server. Check that the URL is public and the credentials are valid.";
}

// Immediate feedback only. The server verifies DNS and redirects.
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

// A preset this workspace can't connect says why instead of failing on click.
const blurb = (p: ConnectorCatalogItem) =>
  p.available === false
    ? (p.unavailableReason ?? p.description)
    : p.description;

type Tab = "directory" | "custom";
export function AddConnector({
  initial,
  catalog,
  close,
}: {
  initial: Tab;
  catalog: ConnectorCatalogItem[];
  close: () => void;
}) {
  const [tab, setTab] = useState(initial);
  const [search, setSearch] = useState("");
  const oauth = useConnectorOAuth();
  const matches = catalog.filter((p) =>
    p.name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  return (
    <Modal title="Add connector" onClose={close} footer={null} sheetOnPhone>
      <div className="connectors connector-modal">
        <div className="oa-line-tabs">
          {(["directory", "custom"] as const).map((t) => (
            <button
              type="button"
              className={tab === t ? "oa-line-tab current" : "oa-line-tab"}
              aria-pressed={tab === t}
              key={t}
              onClick={() => setTab(t)}
            >
              {t === "custom" ? "Custom MCP" : "Directory"}
            </button>
          ))}
          <span className={tab === "directory" ? "pill blue" : "pill"}>
            {tab === "custom" ? "Streamable HTTP / SSE" : "1-click OAuth 2.1"}
          </span>
        </div>
        {tab === "custom" ? (
          <CustomConnector close={close} />
        ) : (
          <>
            <div className="field">
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search connectors (Linear, Slack, Sentry, Figma...)"
                aria-label="Search connectors"
              />
            </div>
            <div className="oa-rows">
              {matches.map((p) => (
                <div className="oa-row" key={p.presetId}>
                  <div className="oa-row-ident">
                    <div className="conn-mark">{p.mark}</div>
                    <div className="conn-text">
                      <div className="conn-name">{p.name}</div>
                      <div
                        className={
                          p.available === false
                            ? "conn-sub conn-sub-wrap"
                            : "conn-sub"
                        }
                        title={blurb(p)}
                      >
                        {blurb(p)}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Connect ${p.name}`}
                    disabled={oauth.isPending || p.available === false}
                    className="btn primary sm"
                    onClick={() => oauth.mutate({ presetId: p.presetId })}
                  >
                    Connect
                  </button>
                </div>
              ))}
              {!matches.length && "No connectors found."}
            </div>
            <p className="mt-3 text-[11.5px] text-muted-foreground">
              Personal connector: uses your own account and defaults to{" "}
              <strong>Ask to write</strong>.
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}

function CustomConnector({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [serverUrl, setUrl] = useState("");
  const [authType, setAuth] = useState<ConnectorAuthType>("oauth");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] =
    useState<Awaited<ReturnType<typeof discover>>>();
  const client = useQueryClient();
  const valid = publicHttps(serverUrl);
  async function submit() {
    const input = ConnectorTestInputSchema.safeParse({
      serverUrl,
      authType,
      ...(authType === "bearer" ? { bearerToken: token } : {}),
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
      void client.invalidateQueries({ queryKey: connectorsKey });
      close();
    } catch (error) {
      setError(connectorError(error, !!preview));
    } finally {
      setBusy(false);
    }
  }
  return (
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
            Must be a public HTTPS URL. Localhost and private network addresses
            are blocked.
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
            }}
          >
            <option value="oauth">OAuth 2.1 (auto-discover)</option>
            <option value="bearer">Bearer token / API key</option>
            <option value="none">None (public read-only)</option>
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
        {error && (
          <div className="err" role="alert">
            {error}
          </div>
        )}
        {preview && authType === "oauth" && !preview.totalTools ? (
          <p role="status" className="mb-3">
            Authorize this account to discover its tools.
          </p>
        ) : (
          preview && (
            <div className="discovery-ok mb-3" role="status">
              <strong>{preview.totalTools} tools discovered</strong>
              <div>
                Read ({preview.readTools.length}):{" "}
                {preview.readTools.length ? (
                  <code>{preview.readTools.map((t) => t.name).join(", ")}</code>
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
        <button type="submit" className="btn primary sm">
          {busy
            ? "Working…"
            : preview
              ? "Save connector"
              : "Test & discover tools"}
        </button>
      </fieldset>
    </form>
  );
}
