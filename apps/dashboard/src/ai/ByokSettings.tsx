import {
  AI_BYOK_FLAG,
  type ByokChallengeInput,
  type ByokProvider,
  type ByokProviderInfo,
  type ByokSettings as ByokSettingsData,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { Dialog } from "radix-ui";
import { useEffect, useId, useRef, useState } from "react";
import {
  BYOK_TERMS_COPY,
  byokErrorCopy,
  byokModelDisplayLabel,
  byokProviderShortLabel,
  byokQk,
  obtainByokPasskeyAssertion,
  removeByokSettings,
  saveByokSettings,
  useByokSettings,
  useByokTest,
} from "../api/byok";
import {
  libraryAssistantQk,
  useLibraryAvailability,
} from "../api/libraryAssistant";
import { useFlag } from "../api/useFlag";
import { AppLink } from "../library/AppLink";
import { Switch } from "../settings/spaces/Switch";

const CUSTOM_MODEL_SENTINEL = "__custom__";

type PendingConfirm =
  | {
      kind: "save";
      provider: ByokProvider;
      providerLabel: string;
      endpoint?: string;
      model: string;
      apiKey?: string;
      fallbackToOaCredits: boolean;
      revision: number;
    }
  | {
      kind: "policy";
      provider: ByokProvider;
      providerLabel: string;
      endpoint?: string;
      model: string;
      fallbackToOaCredits: boolean;
      revision: number;
    }
  | {
      kind: "remove";
      revision: number;
    };

type Notice = {
  tone: "ok" | "error";
  message: string;
  showReload?: boolean;
};

function isValidCustomBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^https:\/\/[^/\s]+/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * #5711 BYOK configuration section inside Settings -> Agents (`HostedAssistantSettingsCard`),
 * ported from approved Design of Record `m8V2hX6uv79qZEyh`.
 * Renders right under the identity row and above connectors.
 * Returns null (zero API requests) when `ai.byok` is off.
 */
export function ByokSettings({
  hosted,
  role,
  userId,
}: {
  hosted: boolean;
  role: "owner" | "admin" | "member" | "guest";
  userId: string;
}) {
  const flagOn = useFlag(AI_BYOK_FLAG);
  if (!flagOn || role === "guest") return null;
  if (role === "owner" || role === "admin") {
    return <ByokAdminSettings key={userId} hosted={hosted} userId={userId} />;
  }
  return <ByokMemberSummary key={userId} />;
}

function ByokMemberSummary() {
  const avail = useLibraryAvailability();
  const byok = avail?.byok;
  if (!byok) return null;
  const who = byokProviderShortLabel(byok.provider);
  const model = byokModelDisplayLabel(byok.provider, byok.model);
  return (
    <div className="oa-byok" data-byok-settings="member">
      <b className="oa-byok-title">Powered by workspace {who} key</b>
      <p className="oa-byok-copy">{model} · Managed by your workspace admin</p>
      <p className="oa-byok-copy">{BYOK_TERMS_COPY}</p>
    </div>
  );
}

function ByokAdminSettings({
  hosted,
  userId,
}: {
  hosted: boolean;
  userId: string;
}) {
  const qc = useQueryClient();
  const query = useByokSettings(true, userId);
  const testMutation = useByokTest();
  const fieldId = useId();

  const [editing, setEditing] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [provider, setProvider] = useState<ByokProvider>("anthropic");
  const [modelChoice, setModelChoice] = useState("");
  const [customModel, setCustomModel] = useState("");
  const [customEndpoint, setCustomEndpoint] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [fallbackDraft, setFallbackDraft] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [ceremony, setCeremony] = useState<
    "idle" | "starting" | "verifying" | "saving"
  >("idle");
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const resetTestRef = useRef(testMutation.reset);
  resetTestRef.current = testMutation.reset;

  const settings = query.data;

  // Sync saved fallback flag whenever fresh server data lands outside edit mode.
  const settingsRevision = settings?.revision;
  const settingsFallback = settings?.fallbackToOaCredits;
  useEffect(() => {
    if (settingsRevision === undefined || editing) return;
    setFallbackDraft(hosted ? Boolean(settingsFallback) : false);
  }, [settingsRevision, settingsFallback, editing, hosted]);

  // Clear write-only key material, mutation cache, and abort any in-flight passkey check on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      resetTestRef.current();
      setApiKey("");
    };
  }, []);

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: byokQk.settings(userId) });
    void qc.invalidateQueries({ queryKey: libraryAssistantQk });
  };

  const resetFormFromSettings = (data: ByokSettingsData, isRotate: boolean) => {
    const initialProvider: ByokProvider =
      data.configured && data.provider ? data.provider : "anthropic";
    const info =
      data.providers.find((p) => p.id === initialProvider) ?? data.providers[0];
    const matchingModel =
      data.configured &&
      data.model &&
      info?.models.some((m) => m.id === data.model)
        ? data.model
        : null;
    setRotating(isRotate);
    setProvider(initialProvider);
    if (info && info.models.length > 0) {
      if (data.configured && data.model && !matchingModel) {
        setModelChoice(CUSTOM_MODEL_SENTINEL);
        setCustomModel(data.model);
      } else {
        setModelChoice(matchingModel ?? info.models[0].id);
        setCustomModel("");
      }
    } else {
      setModelChoice(CUSTOM_MODEL_SENTINEL);
      setCustomModel(data.configured && data.model ? data.model : "");
    }
    setCustomEndpoint(
      initialProvider === "custom" && data.endpoint ? data.endpoint : "",
    );
    // Write-only: always start empty.
    setApiKey("");
    setFallbackDraft(hosted ? data.fallbackToOaCredits : false);
    setNotice(null);
    setEditing(true);
  };

  const closeForm = () => {
    setEditing(false);
    setRotating(false);
    setApiKey("");
    setNotice(null);
    testMutation.reset();
    if (settings) {
      setFallbackDraft(hosted ? settings.fallbackToOaCredits : false);
    }
  };

  const reloadSettings = async () => {
    setNotice(null);
    setApiKey("");
    testMutation.reset();
    const res = await query.refetch();
    if (res.data) {
      setNeedsRefresh(false);
      setEditing(false);
      setRotating(false);
      setFallbackDraft(hosted ? res.data.fallbackToOaCredits : false);
    }
  };

  if (query.isPending) {
    return (
      <div className="oa-byok" data-byok-settings="loading">
        <div role="status" className="oa-byok-copy">
          Checking workspace settings…
        </div>
      </div>
    );
  }

  if (query.isError || !settings) {
    return (
      <div className="oa-byok" data-byok-settings="error">
        <div role="alert" className="oa-byok-copy oa-byok-error">
          Couldn’t load workspace settings.
        </div>
        <div className="oa-byok-line">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void query.refetch()}
          >
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const { eligibility } = settings;
  const needsPaidPlan = hosted && eligibility.reason === "needs_paid_plan";
  const planInactive = hosted && eligibility.reason === "plan_inactive";
  const configured = settings.configured && settings.provider !== null;
  const activeProviderLabel =
    configured && settings.provider
      ? byokProviderShortLabel(settings.provider, settings)
      : "";
  const activeModelLabel =
    configured && settings.provider && settings.model
      ? byokModelDisplayLabel(settings.provider, settings.model, settings)
      : "";

  const currentProviderInfo: ByokProviderInfo | undefined =
    settings.providers.find((p) => p.id === provider) ?? settings.providers[0];
  const hasCuratedModels = (currentProviderInfo?.models.length ?? 0) > 0;
  const useCustomModel =
    !hasCuratedModels || modelChoice === CUSTOM_MODEL_SENTINEL;
  const resolvedModel = (useCustomModel ? customModel : modelChoice).trim();
  const trimmedEndpoint = customEndpoint.trim();
  const trimmedKey = apiKey.trim();

  const sameStoredTarget =
    configured &&
    settings.provider === provider &&
    (provider !== "custom" || settings.endpoint === trimmedEndpoint);
  const canSubmitWithoutKey = rotating && sameStoredTarget;
  const keyReady = trimmedKey.length >= 8 || canSubmitWithoutKey;

  const validateForm = (): string | null => {
    if (provider === "custom" && !isValidCustomBaseUrl(trimmedEndpoint)) {
      return "This address is blocked. Use a public HTTPS endpoint without redirects.";
    }
    if (!resolvedModel) {
      return "Enter a model ID.";
    }
    if (!trimmedKey && !canSubmitWithoutKey) {
      return configured
        ? "Enter the key again to change the provider or its address."
        : "Enter a key.";
    }
    if (trimmedKey && trimmedKey.length < 8) {
      return "Enter a valid API key.";
    }
    return null;
  };

  const handleTest = async (useForm: boolean) => {
    setNotice(null);
    if (useForm) {
      const err = validateForm();
      if (err) {
        setNotice({ tone: "error", message: err });
        return;
      }
      try {
        const result = await testMutation.mutateAsync(
          trimmedKey
            ? {
                apiKey: trimmedKey,
                provider,
                ...(provider === "custom" ? { endpoint: trimmedEndpoint } : {}),
                model: resolvedModel,
              }
            : { model: resolvedModel },
        );
        setNotice({
          tone: result.ok ? "ok" : "error",
          message: result.message,
        });
      } catch (e) {
        const copy = byokErrorCopy(e);
        setNotice({
          tone: "error",
          message: copy.message,
          showReload: copy.isConflict,
        });
      } finally {
        testMutation.reset();
      }
      return;
    }
    try {
      const result = await testMutation.mutateAsync({});
      setNotice({
        tone: result.ok ? "ok" : "error",
        message: result.message,
      });
    } catch (e) {
      const copy = byokErrorCopy(e);
      setNotice({
        tone: "error",
        message: copy.message,
        showReload: copy.isConflict,
      });
    } finally {
      testMutation.reset();
    }
  };

  const openSaveConfirm = () => {
    setNotice(null);
    const err = validateForm();
    if (err) {
      setNotice({ tone: "error", message: err });
      return;
    }
    setConfirm({
      kind: "save",
      provider,
      providerLabel: byokProviderShortLabel(provider, settings),
      ...(provider === "custom" ? { endpoint: trimmedEndpoint } : {}),
      model: resolvedModel,
      ...(trimmedKey ? { apiKey: trimmedKey } : {}),
      fallbackToOaCredits: hosted ? fallbackDraft : false,
      revision: settings.revision,
    });
  };

  const openPolicyConfirm = () => {
    if (!configured || !settings.provider || !settings.model) return;
    setNotice(null);
    setConfirm({
      kind: "policy",
      provider: settings.provider,
      providerLabel: activeProviderLabel,
      ...(settings.provider === "custom" && settings.endpoint
        ? { endpoint: settings.endpoint }
        : {}),
      model: settings.model,
      fallbackToOaCredits: hosted ? fallbackDraft : false,
      revision: settings.revision,
    });
  };

  const openRemoveConfirm = () => {
    setNotice(null);
    setConfirm({
      kind: "remove",
      revision: settings.revision,
    });
  };

  const dismissConfirm = () => {
    if (ceremony === "saving") return;
    if (ceremony !== "idle") {
      abortRef.current?.abort();
      abortRef.current = null;
      setCeremony("idle");
      if (confirm?.kind === "policy") {
        setFallbackDraft(hosted ? settings.fallbackToOaCredits : false);
      }
      setNotice({
        tone: "error",
        message: "Verification cancelled. Settings are unchanged.",
      });
    }
    setConfirm(null);
  };

  const runConfirmWithPasskey = async () => {
    if (!confirm || ceremony !== "idle") return;
    const action = confirm;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setCeremony("starting");

    const challengeInput: ByokChallengeInput =
      action.kind === "remove"
        ? { action: "remove", revision: action.revision }
        : {
            action: "save",
            provider: action.provider,
            ...(action.endpoint ? { endpoint: action.endpoint } : {}),
            model: action.model,
            ...(action.kind === "save" && action.apiKey
              ? { apiKey: action.apiKey }
              : {}),
            fallbackToOaCredits: action.fallbackToOaCredits,
            revision: action.revision,
          };

    const passkey = await obtainByokPasskeyAssertion(
      challengeInput,
      ctrl.signal,
      () => setCeremony("verifying"),
    );

    if (!passkey.ok) {
      abortRef.current = null;
      setCeremony("idle");
      setConfirm(null);
      setApiKey("");
      if (action.kind === "policy") {
        setFallbackDraft(hosted ? settings.fallbackToOaCredits : false);
      }
      setNotice({
        tone: "error",
        message: passkey.message,
        showReload: passkey.reason === "conflict",
      });
      return;
    }

    abortRef.current = null;
    setCeremony("saving");
    try {
      const next =
        action.kind === "remove"
          ? await removeByokSettings({
              revision: action.revision,
              assertion: passkey.assertion,
            })
          : await saveByokSettings({
              provider: action.provider,
              ...(action.endpoint ? { endpoint: action.endpoint } : {}),
              model: action.model,
              ...(action.kind === "save" && action.apiKey
                ? { apiKey: action.apiKey }
                : {}),
              fallbackToOaCredits: action.fallbackToOaCredits,
              revision: action.revision,
              assertion: passkey.assertion,
            });
      setCeremony("idle");
      setConfirm(null);
      setApiKey("");
      setEditing(false);
      setRotating(false);
      setNeedsRefresh(false);
      setFallbackDraft(hosted ? next.fallbackToOaCredits : false);
      qc.setQueryData(byokQk.settings(userId), next);
      void qc.invalidateQueries({ queryKey: libraryAssistantQk });
      setNotice({
        tone: "ok",
        message:
          action.kind === "remove"
            ? "Workspace key removed."
            : "Workspace settings saved.",
      });
    } catch (e) {
      setCeremony("idle");
      setConfirm(null);
      setApiKey("");
      if (action.kind === "policy") {
        setFallbackDraft(hosted ? settings.fallbackToOaCredits : false);
      }
      const copy = byokErrorCopy(e);
      if (copy.isUncertain) {
        setNeedsRefresh(true);
        invalidateAll();
      }
      setNotice({
        tone: "error",
        message: copy.message,
        showReload: copy.isConflict || copy.isUncertain,
      });
    }
  };

  const refreshBanner = needsRefresh ? (
    <div
      role="alert"
      className="oa-byok-status error"
      data-byok-reload-banner=""
    >
      <span>
        The last change may not have completed. Reload before trying again.
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="ml-2"
        disabled={query.isFetching}
        onClick={() => void reloadSettings()}
      >
        {query.isFetching ? "Reloading…" : "Reload"}
      </Button>
    </div>
  ) : null;

  const statusNotice = notice ? (
    <div
      role={notice.tone === "error" ? "alert" : "status"}
      className={`oa-byok-status ${notice.tone}`}
    >
      <span>{notice.message}</span>
      {notice.showReload && !needsRefresh && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-2"
          onClick={() => void reloadSettings()}
        >
          Reload
        </Button>
      )}
    </div>
  ) : null;

  const fallbackToggle = (disabled = false) =>
    hosted ? (
      <div className="oa-byok-switch-block">
        <div className="oa-byok-switch-row">
          <Switch
            id={`${fieldId}-fallback`}
            label="Use Open Artifacts credits if the provider rate limits requests or has an outage"
            checked={fallbackDraft}
            disabled={disabled}
            onChange={(next) => {
              setNotice(null);
              setFallbackDraft(next);
            }}
            describedBy={`${fieldId}-fallback-desc`}
          />
          <label
            htmlFor={`${fieldId}-fallback`}
            className="oa-byok-switch-label"
          >
            Use Open Artifacts credits if the provider rate limits requests or
            has an outage
          </label>
        </div>
        <p id={`${fieldId}-fallback-desc`} className="oa-byok-copy">
          Only for 429 or 5xx responses. This can spend workspace credits.
        </p>
      </div>
    ) : null;

  const dialogNode = (
    <Dialog.Root
      open={confirm !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && ceremony !== "saving") dismissConfirm();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="oa-byok-dialog-veil" />
        <Dialog.Content
          className="oa-byok-dialog"
          aria-label="Confirm change"
          onEscapeKeyDown={(e) => {
            if (ceremony !== "idle") e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (ceremony !== "idle") e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (ceremony !== "idle") e.preventDefault();
          }}
        >
          <div className="oa-byok-dialog-pad">
            <Dialog.Title className="oa-byok-heading">
              {confirm?.kind === "remove"
                ? "Remove workspace key?"
                : "Confirm workspace change"}
            </Dialog.Title>
            <Dialog.Description className="oa-byok-copy">
              {confirm?.kind === "remove"
                ? hosted
                  ? "Future requests will use Open Artifacts credits."
                  : "Future requests return to the installation default."
                : confirm
                  ? `${confirm.providerLabel} will serve all workspace members. ${confirm.fallbackToOaCredits ? "Fallback can spend Open Artifacts credits." : "Provider errors stop the request."}`
                  : ""}
            </Dialog.Description>
            {ceremony !== "idle" && (
              <div role="status" className="oa-byok-status ok">
                {ceremony === "starting"
                  ? "Starting passkey verification…"
                  : ceremony === "verifying"
                    ? "Waiting for your passkey…"
                    : confirm?.kind === "remove"
                      ? "Removing workspace key…"
                      : "Saving workspace settings…"}
              </div>
            )}
            <div className="oa-byok-line">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={ceremony === "starting" || ceremony === "saving"}
                onClick={dismissConfirm}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={ceremony !== "idle"}
                onClick={() => void runConfirmWithPasskey()}
              >
                {ceremony === "idle"
                  ? "Continue with passkey"
                  : ceremony === "saving"
                    ? confirm?.kind === "remove"
                      ? "Removing…"
                      : "Saving…"
                    : "Verifying…"}
              </Button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );

  // Free or trial hosted plan: ineligible for BYOK, offer Plan & Billing link.
  if (needsPaidPlan) {
    return (
      <div className="oa-byok" data-byok-settings="free">
        <b className="oa-byok-title">Open Artifacts credits</b>
        <p className="oa-byok-copy">
          {eligibility.tier === "solo"
            ? "Keep using your included credits. Using your own model key starts once your Solo plan is paid, after the free month."
            : "Keep using your included credits. A workspace key is available on Solo, Team and Business."}
        </p>
        <div className="oa-byok-line">
          <Button size="sm" variant="outline" asChild>
            <AppLink href="/settings/plan">Compare plans</AppLink>
          </Button>
        </div>
        {statusNotice}
      </div>
    );
  }

  // Hosted lapsed / payment-failed / suspended workspace: admins can still inspect & remove.
  if (planInactive) {
    return (
      <div className="oa-byok" data-byok-settings="inactive">
        {configured ? (
          <>
            <div className="oa-byok-line oa-byok-apart">
              <h3 className="oa-byok-heading">Workspace key</h3>
              <span className="oa-byok-cue">
                {activeProviderLabel}
                {settings.keyLast4 ? ` · •••• ${settings.keyLast4}` : ""}
              </span>
            </div>
            <b className="oa-byok-model">{activeModelLabel}</b>
          </>
        ) : (
          <b className="oa-byok-title">Open Artifacts credits</b>
        )}
        <div role="alert" className="oa-byok-status error">
          Using your own model key is paused until the plan is paid.
        </div>
        {refreshBanner}
        {statusNotice}
        <div className="oa-byok-line">
          <Button size="sm" variant="outline" asChild>
            <AppLink href="/settings/plan">Compare plans</AppLink>
          </Button>
          {configured && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={needsRefresh}
              onClick={openRemoveConfirm}
            >
              Remove key
            </Button>
          )}
        </div>
        {dialogNode}
      </div>
    );
  }

  // Setup or Rotate form.
  if (editing) {
    return (
      <div className="oa-byok" data-byok-settings="edit">
        <div className="oa-byok-line oa-byok-apart">
          <h3 className="oa-byok-heading">
            {rotating ? "Rotate workspace key" : "Bring your own key"}
          </h3>
          <span className="oa-byok-cue">One key for everyone</span>
        </div>
        <p className="oa-byok-copy">{BYOK_TERMS_COPY}</p>
        {!settings.storageReady && (
          <div role="alert" className="oa-byok-status error">
            This server cannot store a model key yet because encryption is not
            configured.
          </div>
        )}
        <div className="oa-byok-box">
          <div className="oa-byok-cols">
            <label className="oa-byok-field" htmlFor={`${fieldId}-provider`}>
              <span>Provider</span>
              <select
                id={`${fieldId}-provider`}
                value={provider}
                onChange={(e) => {
                  const nextProvider = e.target.value as ByokProvider;
                  const info = settings.providers.find(
                    (p) => p.id === nextProvider,
                  );
                  setProvider(nextProvider);
                  setModelChoice(
                    info && info.models.length > 0
                      ? info.models[0].id
                      : CUSTOM_MODEL_SENTINEL,
                  );
                  setCustomModel("");
                  setCustomEndpoint("");
                  // Clear write-only key when changing providers.
                  setApiKey("");
                  setNotice(null);
                }}
              >
                {settings.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {byokProviderShortLabel(p.id, settings)}
                  </option>
                ))}
              </select>
            </label>
            <label className="oa-byok-field" htmlFor={`${fieldId}-model`}>
              <span>Model</span>
              <select
                id={`${fieldId}-model`}
                value={useCustomModel ? CUSTOM_MODEL_SENTINEL : modelChoice}
                onChange={(e) => {
                  setModelChoice(e.target.value);
                  setNotice(null);
                }}
              >
                {currentProviderInfo?.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                <option value={CUSTOM_MODEL_SENTINEL}>Custom model ID</option>
              </select>
            </label>
          </div>
          {provider === "custom" && (
            <label className="oa-byok-field" htmlFor={`${fieldId}-endpoint`}>
              <span>Base URL</span>
              <input
                id={`${fieldId}-endpoint`}
                type="url"
                autoComplete="off"
                placeholder="https://api.example.org/v1"
                value={customEndpoint}
                onChange={(e) => {
                  setCustomEndpoint(e.target.value);
                  setNotice(null);
                }}
              />
            </label>
          )}
          {useCustomModel && (
            <label
              className="oa-byok-field"
              htmlFor={`${fieldId}-custom-model`}
            >
              <span>Model ID</span>
              <input
                id={`${fieldId}-custom-model`}
                type="text"
                autoComplete="off"
                placeholder="model-id"
                value={customModel}
                onChange={(e) => {
                  setCustomModel(e.target.value);
                  setNotice(null);
                }}
              />
            </label>
          )}
          <label className="oa-byok-field" htmlFor={`${fieldId}-api-key`}>
            <span>API key</span>
            <input
              id={`${fieldId}-api-key`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                canSubmitWithoutKey
                  ? "Leave blank to keep current key"
                  : "Enter API key"
              }
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setNotice(null);
              }}
            />
          </label>
          <p className="oa-byok-copy">
            Write only. After saving, only the last four characters are shown to
            admins.
          </p>
          {fallbackToggle(needsRefresh)}
        </div>
        <p className="oa-byok-copy">
          Testing sends one short request to the provider. Provider charges may
          apply.
        </p>
        {refreshBanner}
        {statusNotice}
        <div className="oa-byok-line">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!keyReady || testMutation.isPending || needsRefresh}
            onClick={() => void handleTest(true)}
          >
            {testMutation.isPending ? "Testing…" : "Test connection"}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!settings.storageReady || !keyReady || needsRefresh}
            onClick={openSaveConfirm}
          >
            Save with passkey
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={closeForm}>
            Cancel
          </Button>
        </div>
        {dialogNode}
      </div>
    );
  }

  // Active / connected state.
  if (configured) {
    const fallbackDirty =
      hosted && fallbackDraft !== settings.fallbackToOaCredits;
    return (
      <div className="oa-byok" data-byok-settings="connected">
        <div className="oa-byok-line oa-byok-apart">
          <h3 className="oa-byok-heading">Workspace key</h3>
          <span className="oa-byok-cue">
            {activeProviderLabel}
            {settings.keyLast4 ? ` · •••• ${settings.keyLast4}` : ""}
          </span>
        </div>
        <b className="oa-byok-model">{activeModelLabel}</b>
        <p className="oa-byok-copy">{BYOK_TERMS_COPY}</p>
        {fallbackToggle(needsRefresh)}
        <p className="oa-byok-copy">
          Testing sends one short request. Provider charges may apply.
        </p>
        {refreshBanner}
        {statusNotice}
        <div className="oa-byok-line">
          {fallbackDirty && (
            <Button
              type="button"
              size="sm"
              disabled={!settings.storageReady || needsRefresh}
              onClick={openPolicyConfirm}
            >
              Save with passkey
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={testMutation.isPending || needsRefresh}
            onClick={() => void handleTest(false)}
          >
            {testMutation.isPending ? "Testing…" : "Test connection"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!settings.storageReady || needsRefresh}
            onClick={() => resetFormFromSettings(settings, true)}
          >
            Rotate key
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={needsRefresh}
            onClick={openRemoveConfirm}
          >
            Remove key
          </Button>
        </div>
        {dialogNode}
      </div>
    );
  }

  // Default (eligible, no key configured yet).
  return (
    <div className="oa-byok" data-byok-settings="default">
      <div className="oa-byok-line oa-byok-apart">
        <b className="oa-byok-title">
          {hosted ? "Open Artifacts credits" : "Installation default"}
        </b>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!settings.storageReady || needsRefresh}
          onClick={() => resetFormFromSettings(settings, false)}
        >
          Bring your own key
        </Button>
      </div>
      {!settings.storageReady && (
        <div role="alert" className="oa-byok-status error">
          This server cannot store a model key yet because encryption is not
          configured.
        </div>
      )}
      {refreshBanner}
      {statusNotice}
      {dialogNode}
    </div>
  );
}
