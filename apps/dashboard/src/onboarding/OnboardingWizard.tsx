import {
  type AnimalId,
  type AssistantAvatar,
  type AssistantIdentityPatch,
  commentHref,
  DesktopHandoffResponseSchema,
  getOnboardingStartersForRole,
  HOSTED_AI_AGENT_HANDLE,
  type Me,
  MemberInviteSchema,
  normalizeAssistantHandleInput,
  ONBOARDING_COMPANY_SIZE_LABELS,
  ONBOARDING_COMPANY_SIZES,
  ONBOARDING_ROLE_LABELS,
  ONBOARDING_ROLES,
  ONBOARDING_USE_CASE_LABELS,
  ONBOARDING_USE_CASES,
  type OnboardingCompanySize,
  type OnboardingRole,
  type OnboardingStarterSummary,
  type OnboardingUseCase,
  type OnboardingWizardPatch,
  type OnboardingWizardState,
  type OnboardingWizardStep,
  onboardingHandleSuggestionsForRole,
  R,
  toStarterSummary,
  validateAssistantHandleFormat,
  viewerPath,
} from "@oa/shared";
import { useNavigate } from "@tanstack/react-router";
import {
  type ChangeEvent,
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ASSISTANT_PICKER_ANIMALS,
  ASSISTANT_PRESENCE_COLORS,
  HostedAiMark,
} from "../ai/HostedAiBits";
import {
  assistantIdentityErrorCopy,
  DEFAULT_ASSISTANT_IDENTITY,
  useAssistantIdentity,
  useAssistantPersonalizationOn,
  useCheckAssistantHandle,
  useUpdateAssistantIdentity,
  useUploadAssistantAvatar,
  validateAvatarFile,
} from "../api/assistantIdentity";
import { api } from "../api/client";
import { useOnboardingEvents } from "../api/onboardingEvents";
import {
  onboardingWizardErrorCopy,
  useCreateOnboardingStarter,
  usePatchOnboardingWizard,
} from "../api/onboardingWizard";
import { useInviteMember } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { AppLink } from "../library/AppLink";
import { useDesktopDownloadTarget } from "../library/DesktopFirstOnboarding";
import { isEmbeddedDesktopApp } from "../library/desktopPlatform";
import { AnimalIcon } from "../viewer/presence/animals";
import "./onboardingWizard.css";

const STEP_META: readonly {
  step: OnboardingWizardStep;
  label: string;
  eta: string;
}[] = [
  { step: 1, label: "Identity", eta: "About 10 seconds" },
  { step: 2, label: "Background", eta: "About 15 seconds" },
  { step: 3, label: "Assistant", eta: "About 20 seconds" },
  { step: 4, label: "AI Apps", eta: "About 25 seconds" },
  { step: 5, label: "First Artifact", eta: "About 30 seconds" },
];

/** Six Studio swatches matching DoR ym57BifJ9t6VBs4M v3 mapped to ASSISTANT_PRESENCE_COLORS indices. */
const WIZARD_SWATCHES: readonly {
  id: string;
  name: string;
  colorIndex: number;
  hex: string;
}[] = [
  {
    id: "cobalt",
    name: "Cobalt",
    colorIndex: 2,
    hex: ASSISTANT_PRESENCE_COLORS[2],
  },
  {
    id: "coral",
    name: "Coral",
    colorIndex: 7,
    hex: ASSISTANT_PRESENCE_COLORS[7],
  },
  {
    id: "teal",
    name: "Teal",
    colorIndex: 0,
    hex: ASSISTANT_PRESENCE_COLORS[0],
  },
  {
    id: "amber",
    name: "Amber",
    colorIndex: 6,
    hex: ASSISTANT_PRESENCE_COLORS[6],
  },
  {
    id: "plum",
    name: "Plum",
    colorIndex: 5,
    hex: ASSISTANT_PRESENCE_COLORS[5],
  },
  {
    id: "indigo",
    name: "Slate",
    colorIndex: 4,
    hex: ASSISTANT_PRESENCE_COLORS[4],
  },
];

const DOWNLOAD_FALLBACK_URL = "https://open-artifacts.com/download/";

function firstNameOf(name: string): string {
  const clean = name.trim();
  return clean.split(/\s+/)[0] || "you";
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "OA";
  return (
    (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? parts[0]?.[1] ?? "")
  ).toUpperCase();
}

function slugifyOrg(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "workspace"
  );
}

function mergeCompleted(
  existing: readonly OnboardingWizardStep[],
  step: OnboardingWizardStep,
): OnboardingWizardStep[] {
  return [...new Set([...existing, step])].sort((a, b) => a - b);
}

function openProtocolUrl(href: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.click();
}

function copyClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  return Promise.resolve(false);
}

export interface OnboardingWizardProps {
  me: Me;
  wizard: OnboardingWizardState;
  /** Error preserved by mounted parent across optimistic dismiss/rollback. */
  externalError?: string | null;
  onExternalError?: (msg: string | null) => void;
  /** Optional refetch callback (e.g. when returning from native Desktop Screen 4). */
  onRefresh?: () => void;
}

interface DesktopHandoffParams {
  readonly nextStep: 3 | 5;
  readonly bgMemoryParam: string | null;
  readonly skipped: boolean;
}

function readDesktopHandoffParams(): DesktopHandoffParams | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  const rawStep = params.get("wizardStep");
  if (rawStep !== "3" && rawStep !== "5") return null;
  return {
    nextStep: Number(rawStep) as 3 | 5,
    bgMemoryParam: params.get("bgMemory"),
    skipped: params.get("skipped") === "1",
  };
}

export function OnboardingWizard({
  me,
  wizard,
  externalError,
  onExternalError,
  onRefresh,
}: OnboardingWizardProps) {
  useDocumentTitle("Set up your workspace");
  const navigate = useNavigate();
  const track = useOnboardingEvents();
  const patchMut = usePatchOnboardingWizard(me.user.id);
  const starterMut = useCreateOnboardingStarter(me.user.id);
  const inviteMut = useInviteMember();
  const navGenRef = useRef(0);

  const hosted = me.instance.hosted === true;
  const isDesktop = isEmbeddedDesktopApp();
  const desktopAppEnabled = useFlag("desktop.app");
  const desktopTarget = useDesktopDownloadTarget(!isDesktop);

  // Assistant personalization (#6108)
  const persEnabled = useAssistantPersonalizationOn();
  const { query: asstQ } = useAssistantIdentity(persEnabled);
  const savedAsst = asstQ.data ?? DEFAULT_ASSISTANT_IDENTITY;
  const updateAsstMut = useUpdateAssistantIdentity(me.user.id);
  const uploadAsstMut = useUploadAssistantAvatar(me.user.id);

  // Consume Desktop Screen 4 handoff query params (`/?wizardStep=3|5&bgMemory=1|0`)
  // synchronously on mount so initial `step` never briefly renders Step 4 and
  // automatic native Step 4 open stays suppressed across return & 503 rollback.
  const initialHandoffRef = useRef<DesktopHandoffParams | null>(
    readDesktopHandoffParams(),
  );
  const suppressAutoOpenStep4Ref = useRef(initialHandoffRef.current !== null);

  // Active step synced with server `currentStep` changes
  const [step, setStep] = useState<OnboardingWizardStep>(
    () => initialHandoffRef.current?.nextStep ?? wizard.currentStep,
  );
  const prevServerStepRef = useRef<OnboardingWizardStep>(wizard.currentStep);
  useEffect(() => {
    if (wizard.currentStep !== prevServerStepRef.current) {
      prevServerStepRef.current = wizard.currentStep;
      setStep(wizard.currentStep);
    }
  }, [wizard.currentStep]);

  const consumedHandoffRef = useRef(false);
  useEffect(() => {
    if (consumedHandoffRef.current || typeof window === "undefined") return;
    const handoff = initialHandoffRef.current ?? readDesktopHandoffParams();
    if (!handoff) return;
    consumedHandoffRef.current = true;
    suppressAutoOpenStep4Ref.current = true;
    const params = new URLSearchParams(window.location.search);
    params.delete("wizardStep");
    params.delete("bgMemory");
    params.delete("skipped");
    const qs = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`,
    );
    const patch: OnboardingWizardPatch = {
      currentStep: handoff.nextStep,
      ...(handoff.nextStep === 5 && !handoff.skipped
        ? { completedSteps: mergeCompleted(wizard.completedSteps, 4) }
        : {}),
      ...(handoff.bgMemoryParam === "1"
        ? { bgMemoryOptIn: true }
        : handoff.bgMemoryParam === "0"
          ? { bgMemoryOptIn: false }
          : {}),
    };
    setStep(handoff.nextStep);
    onExternalError?.(null);
    void patchMut.mutateAsync(patch).catch((err) => {
      suppressAutoOpenStep4Ref.current = true;
      setStep(wizard.currentStep);
      onExternalError?.(onboardingWizardErrorCopy(err));
    });
  }, [onExternalError, patchMut, wizard.completedSteps, wizard.currentStep]);

  // Screen 1 local drafts
  const [orgDraft, setOrgDraft] = useState(wizard.orgName);
  const [nameDraft, setNameDraft] = useState(
    wizard.displayName || me.user.name || me.suggestedName || "",
  );
  const [s1Error, setS1Error] = useState<string | null>(null);
  const orgInputId = useId();
  const nameInputId = useId();

  // Screen 2 local drafts
  const [useCase, setUseCase] = useState<OnboardingUseCase | null>(
    wizard.useCase,
  );
  const [role, setRole] = useState<OnboardingRole | null>(wizard.role);
  const [companySize, setCompanySize] = useState<OnboardingCompanySize | null>(
    wizard.companySize,
  );
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteFeedback, setInviteFeedback] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [s2Error, setS2Error] = useState<string | null>(null);

  // Screen 3 local drafts
  const handleInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [handleDraft, setHandleDraft] = useState(savedAsst.handle ?? "");
  const [avatarTab, setAvatarTab] = useState<"animal" | "upload">(
    savedAsst.avatar.kind === "upload" ? "upload" : "animal",
  );
  const [animal, setAnimal] = useState<AnimalId>(
    savedAsst.avatar.kind === "animal"
      ? (savedAsst.avatar.animal as AnimalId)
      : "fox",
  );
  const [colorIdx, setColorIdx] = useState<number>(
    savedAsst.avatar.kind === "animal" ? savedAsst.avatar.color : 2,
  );
  const [animalTouched, setAnimalTouched] = useState(false);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(
    null,
  );
  const [s3Error, setS3Error] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const hydratedAsstRef = useRef(Boolean(asstQ.data));

  useEffect(() => {
    if (!asstQ.data || hydratedAsstRef.current) return;
    hydratedAsstRef.current = true;
    setHandleDraft(asstQ.data.handle ?? "");
    if (asstQ.data.avatar.kind === "upload") {
      setAvatarTab("upload");
    } else if (asstQ.data.avatar.kind === "animal") {
      setAvatarTab("animal");
      setAnimal(asstQ.data.avatar.animal as AnimalId);
      setColorIdx(asstQ.data.avatar.color);
    }
  }, [asstQ.data]);

  useEffect(() => {
    return () => {
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl);
    };
  }, [pendingPreviewUrl]);

  // Screen 4 state
  const [mcpCopied, setMcpCopied] = useState(false);
  const [openingDesktop, setOpeningDesktop] = useState(false);
  const [s4Error, setS4Error] = useState<string | null>(null);
  const desktopBridgeOpenedStep4 = useRef(false);

  // Screen 5 state
  const initialBrowseRole: OnboardingRole =
    role ?? wizard.role ?? "engineering";
  const [browseRole, setBrowseRole] =
    useState<OnboardingRole>(initialBrowseRole);
  const startersByRole = useMemo(() => {
    const map = new Map<OnboardingRole, OnboardingStarterSummary[]>();
    for (const r of ONBOARDING_ROLES) {
      const fromServer = wizard.allStarters.filter((s) => s.role === r);
      map.set(
        r,
        fromServer.length > 0
          ? fromServer
          : getOnboardingStartersForRole(r).map(toStarterSummary),
      );
    }
    return map;
  }, [wizard.allStarters]);

  const activeTemplates = startersByRole.get(browseRole) ?? [];
  const [selectedTplId, setSelectedTplId] = useState<string>(
    activeTemplates[0]?.id ?? "adr",
  );
  const [s5Error, setS5Error] = useState<string | null>(null);

  // Keep selected template valid when browseRole switches
  useEffect(() => {
    const list = startersByRole.get(browseRole) ?? [];
    if (list.length > 0 && !list.some((t) => t.id === selectedTplId)) {
      setSelectedTplId(list[0]?.id ?? "adr");
    }
  }, [browseRole, selectedTplId, startersByRole]);

  // Telemetry: emit step viewed once per step change
  const lastTrackedStep = useRef<OnboardingWizardStep | null>(null);
  useEffect(() => {
    if (lastTrackedStep.current === step) return;
    lastTrackedStep.current = step;
    track?.({ event: "onboarding_wizard_step_viewed", step });
  }, [step, track]);

  // Desktop Screen 4 handoff: invoke native Desktop ConnectorSetup + background memory view when entering Step 4 inside Electron Desktop
  useEffect(() => {
    if (!isDesktop || step !== 4) {
      desktopBridgeOpenedStep4.current = false;
      return;
    }
    if (suppressAutoOpenStep4Ref.current) {
      return;
    }
    const bridge = window.oaDesktop as
      | {
          openOnboardingConnect?: () => Promise<void>;
        }
      | undefined;
    if (bridge?.openOnboardingConnect && !desktopBridgeOpenedStep4.current) {
      desktopBridgeOpenedStep4.current = true;
      void bridge.openOnboardingConnect().catch(() => {});
    }
  }, [isDesktop, step]);

  // Refresh wizard state on focus when inside Desktop (e.g. returning from native Screen 4)
  useEffect(() => {
    if (!isDesktop || !onRefresh) return;
    const onFocus = () => onRefresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isDesktop, onRefresh]);

  // Derived Screen 3 Assistant values
  const roleSuggestions = useMemo(
    () => [...onboardingHandleSuggestionsForRole(role ?? wizard.role)],
    [role, wizard.role],
  );
  const cleanDraftHandle = normalizeAssistantHandleInput(handleDraft);
  const handleCheck = useCheckAssistantHandle(
    handleDraft,
    persEnabled && step === 3 && asstQ.isSuccess,
    savedAsst.handle,
  );
  const localFmt = cleanDraftHandle
    ? validateAssistantHandleFormat(cleanDraftHandle)
    : null;
  const effectiveHandleDisplay = (() => {
    if (cleanDraftHandle && localFmt?.ok && handleCheck.status !== "invalid") {
      return cleanDraftHandle;
    }
    if (savedAsst.handle) return savedAsst.handle;
    return HOSTED_AI_AGENT_HANDLE.replace(/^@/, "");
  })();
  const previewAvatar: AssistantAvatar = (() => {
    if (avatarTab === "upload") {
      if (pendingPreviewUrl) {
        return { kind: "upload", url: pendingPreviewUrl, version: 1 };
      }
      if (savedAsst.avatar.kind === "upload") return savedAsst.avatar;
      return { kind: "animal", animal, color: colorIdx };
    }
    return { kind: "animal", animal, color: colorIdx };
  })();

  // Persisted handle shown on Screens 4 & 5 so skipped drafts never leak.
  const savedHandleDisplay =
    savedAsst.handle || HOSTED_AI_AGENT_HANDLE.replace(/^@/, "");

  const isHandleError =
    (localFmt !== null && !localFmt.ok) ||
    handleCheck.status === "invalid" ||
    handleCheck.status === "error";
  const isHandleOk =
    cleanDraftHandle !== "" &&
    localFmt?.ok === true &&
    !isHandleError &&
    (!persEnabled ||
      handleCheck.status === "available" ||
      handleCheck.status === "unchanged");

  const handleStatusMessage = (() => {
    if (!persEnabled) {
      return "Assistant personalization is not enabled on this workspace. Using default @Assistant.";
    }
    if (!cleanDraftHandle) {
      return "Using default @Assistant. Pick a suggestion or enter 2 to 24 characters.";
    }
    if (localFmt && !localFmt.ok) return localFmt.message;
    if (persEnabled && asstQ.isSuccess) return handleCheck.message;
    return `@${cleanDraftHandle} looks good. @Assistant always works as a fallback alias.`;
  })();

  // Derived topbar display values
  const topWsName = orgDraft.trim() || wizard.orgName || me.instance.name;
  const topUserName =
    nameDraft.trim() || wizard.displayName || me.user.name || "";
  const stepMeta = STEP_META[step - 1] ?? STEP_META[0];
  const mcpUrl =
    me.instance.mcpUrl ||
    (typeof location !== "undefined"
      ? `${location.origin}/mcp`
      : "https://artifacts.local/mcp");

  const persistStep = async (
    nextStep: OnboardingWizardStep,
    extra: Partial<OnboardingWizardPatch> = {},
    setErr?: (msg: string | null) => void,
  ): Promise<boolean> => {
    setErr?.(null);
    onExternalError?.(null);
    if (nextStep === 4) {
      suppressAutoOpenStep4Ref.current = false;
    }
    try {
      await patchMut.mutateAsync({ ...extra, currentStep: nextStep });
      setStep(nextStep);
      return true;
    } catch (err) {
      setErr?.(onboardingWizardErrorCopy(err));
      return false;
    }
  };

  const anyBusy =
    patchMut.isPending ||
    starterMut.isPending ||
    updateAsstMut.isPending ||
    uploadAsstMut.isPending;

  const restoreSavedStep2 = () => {
    setUseCase(wizard.useCase);
    setRole(wizard.role);
    setCompanySize(wizard.companySize);
    setBrowseRole(wizard.role ?? "engineering");
    setInviteOpen(false);
    setInviteEmail("");
    setInviteFeedback(null);
    setInviteError(null);
    setS2Error(null);
  };

  const restoreSavedStep3 = () => {
    setHandleDraft(savedAsst.handle ?? "");
    setAvatarTab(savedAsst.avatar.kind === "upload" ? "upload" : "animal");
    setAnimal(
      savedAsst.avatar.kind === "animal"
        ? (savedAsst.avatar.animal as AnimalId)
        : "fox",
    );
    setColorIdx(
      savedAsst.avatar.kind === "animal" ? savedAsst.avatar.color : 2,
    );
    setAnimalTouched(false);
    setPendingFile(null);
    setPendingPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
    setUploadError(null);
    setS3Error(null);
  };

  const handleJumpStep = (target: OnboardingWizardStep) => {
    if (target === step || anyBusy) return;
    navGenRef.current += 1;
    if (step === 2) restoreSavedStep2();
    if (step === 3) restoreSavedStep3();
    void persistStep(target);
  };

  // Screen 1 submit
  const handleScreen1Submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setS1Error(null);
    const trimmedName = nameDraft.trim();
    if (!trimmedName) {
      setS1Error("Enter your name to continue.");
      return;
    }
    const patch: OnboardingWizardPatch = {
      displayName: trimmedName,
      currentStep: 2,
      completedSteps: mergeCompleted(wizard.completedSteps, 1),
    };
    if (wizard.isOwner) {
      const trimmedOrg = orgDraft.trim();
      if (!trimmedOrg) {
        setS1Error("Enter a workspace name to continue.");
        return;
      }
      patch.orgName = trimmedOrg;
    }
    await persistStep(2, patch, setS1Error);
  };

  // Screen 2 continue / skip
  const handleScreen2Continue = async () => {
    setS2Error(null);
    const patch: OnboardingWizardPatch = {
      role,
      currentStep: 3,
      completedSteps: mergeCompleted(wizard.completedSteps, 2),
    };
    if (wizard.isOwner) {
      patch.useCase = useCase;
      patch.companySize = useCase === "team_docs" ? companySize : null;
    }
    if (role) setBrowseRole(role);
    await persistStep(3, patch, setS2Error);
  };

  const handleScreen2Skip = async () => {
    navGenRef.current += 1;
    restoreSavedStep2();
    track?.({ event: "onboarding_wizard_step_skipped", step: 2 });
    await persistStep(3, {}, setS2Error);
  };

  // Screen 3 continue / skip / photo upload
  const onPhotoChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setS3Error(null);
    const err = validateAvatarFile(file);
    if (err) {
      setUploadError(err);
      setPendingFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setUploadError(null);
    setPendingFile(file);
    setAvatarTab("upload");
    if (
      typeof URL !== "undefined" &&
      typeof URL.createObjectURL === "function"
    ) {
      try {
        const nextUrl = URL.createObjectURL(file);
        setPendingPreviewUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return nextUrl;
        });
      } catch {
        // Ignore preview error in non-browser environments
      }
    }
  };

  const handleScreen3Continue = async () => {
    setS3Error(null);
    setUploadError(null);
    onExternalError?.(null);
    const gen = ++navGenRef.current;
    if (!persEnabled) {
      // Personalization is disabled on this workspace: advance without falsely marking Step 3 completed.
      await persistStep(4, {}, setS3Error);
      return;
    }
    if (isHandleError) {
      setS3Error(handleStatusMessage);
      return;
    }
    const savedHandle = savedAsst.handle ?? "";
    const handleChanged = cleanDraftHandle !== savedHandle;
    const animalChanged =
      avatarTab === "animal" &&
      (animalTouched ||
        (asstQ.isSuccess &&
          (savedAsst.avatar.kind !== "animal" ||
            savedAsst.avatar.animal !== animal ||
            savedAsst.avatar.color !== colorIdx)));
    const hasPhotoUpload = avatarTab === "upload" && pendingFile !== null;

    try {
      if (hasPhotoUpload && pendingFile) {
        if (handleChanged) {
          await updateAsstMut.mutateAsync({
            handle: cleanDraftHandle || null,
          });
        }
        await uploadAsstMut.mutateAsync({ file: pendingFile, zoom: 1 });
        setPendingFile(null);
      } else if (handleChanged || animalChanged) {
        const asstPatch: AssistantIdentityPatch = {};
        if (handleChanged) {
          asstPatch.handle = cleanDraftHandle || null;
        }
        if (animalChanged) {
          asstPatch.avatar = { kind: "animal", animal, color: colorIdx };
        }
        await updateAsstMut.mutateAsync(asstPatch);
      }
    } catch (err) {
      if (navGenRef.current !== gen) return;
      setS3Error(assistantIdentityErrorCopy(err));
      return;
    }
    if (navGenRef.current !== gen) return;
    await persistStep(
      4,
      { completedSteps: mergeCompleted(wizard.completedSteps, 3) },
      setS3Error,
    );
  };

  const handleScreen3Skip = async () => {
    navGenRef.current += 1;
    restoreSavedStep3();
    track?.({ event: "onboarding_wizard_step_skipped", step: 3 });
    await persistStep(4, {}, setS3Error);
  };

  // Screen 4 actions
  const handleOpenInDesktop = async () => {
    if (openingDesktop || isDesktop) return;
    setOpeningDesktop(true);
    try {
      if (desktopAppEnabled) {
        const res = await api.send(
          "POST",
          R.desktopHandoff,
          undefined,
          DesktopHandoffResponseSchema,
        );
        openProtocolUrl(
          `open-artifacts://handoff?origin=${encodeURIComponent(res.origin)}&code=${encodeURIComponent(res.code)}`,
        );
        return;
      }
    } catch {
      // Fall back to direct workspace open URL
    } finally {
      setOpeningDesktop(false);
    }
    openProtocolUrl(
      `open-artifacts://open?url=${encodeURIComponent(`${location.origin}/`)}`,
    );
  };

  const handleCopyMcpUrl = async () => {
    const ok = await copyClipboard(mcpUrl);
    if (ok) {
      setMcpCopied(true);
      window.setTimeout(() => setMcpCopied(false), 1600);
    }
  };

  const handleSendQuickInvite = async () => {
    setInviteFeedback(null);
    setInviteError(null);
    const cleaned = inviteEmail.trim().toLowerCase();
    const parsed = MemberInviteSchema.shape.email.safeParse(cleaned);
    if (!parsed.success) {
      setInviteError("Enter a valid teammate email address.");
      return;
    }
    try {
      await inviteMut.mutateAsync({ email: parsed.data, role: "member" });
      setInviteEmail("");
      setInviteFeedback(`Invited ${parsed.data}`);
    } catch (err) {
      setInviteError(
        onboardingWizardErrorCopy(
          err,
          "Couldn't send that invite right now. Try again in Settings.",
        ),
      );
    }
  };

  const handleScreen4Continue = async () => {
    await persistStep(
      5,
      { completedSteps: mergeCompleted(wizard.completedSteps, 4) },
      setS4Error,
    );
  };

  const handleScreen4Skip = async () => {
    track?.({ event: "onboarding_wizard_step_skipped", step: 4 });
    await persistStep(5, {}, setS4Error);
  };

  // Screen 5 publish / skip
  const handlePublishStarter = async () => {
    setS5Error(null);
    const tplId = selectedTplId || activeTemplates[0]?.id;
    if (!tplId) return;
    try {
      const res = await starterMut.mutateAsync({ templateId: tplId });
      const target = commentHref(
        viewerPath(res.artifactId),
        res.threadId,
        res.commentId,
      );
      void navigate({ to: target as string });
    } catch (err) {
      setS5Error(onboardingWizardErrorCopy(err));
    }
  };

  const handleDismissWizard = async () => {
    setS5Error(null);
    onExternalError?.(null);
    track?.({ event: "onboarding_wizard_step_skipped", step: 5 });
    try {
      await patchMut.mutateAsync({ dismissed: true });
    } catch (err) {
      const msg = onboardingWizardErrorCopy(err);
      setS5Error(msg);
      onExternalError?.(msg);
    }
  };

  const s3Busy = anyBusy;

  return (
    <div
      className="oa-wiz-shell"
      data-onboarding-wizard=""
      data-wizard-step={step}
      data-wizard-mode={hosted ? "hosted" : "self-hosted"}
    >
      <header className="oa-wiz-topbar">
        <div className="oa-wiz-topbar-l">
          <span className="oa-wiz-brand-mark" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 32 32" aria-hidden="true">
              <path
                fill="currentColor"
                d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"
              />
              <path
                fill="currentColor"
                opacity="0.6"
                d="M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"
              />
            </svg>
          </span>
          <span className="oa-wiz-brand-name">Open Artifacts</span>
          <span className="oa-wiz-ws-sep">/</span>
          <span className="oa-wiz-ws-name" data-wizard-ws-name="">
            {topWsName}
          </span>
        </div>
        <div className="oa-wiz-topbar-r">
          <span className="oa-wiz-edition-pill">
            {hosted ? "Hosted" : "Self-hosted"}
          </span>
          <span className="oa-wiz-user-chip">
            <span className="oa-wiz-user-dot">{initialsOf(topUserName)}</span>
            <span>{firstNameOf(topUserName)}</span>
          </span>
        </div>
      </header>

      <main className="oa-wiz-area" id="oa-main" data-shell-main="">
        <div className={`oa-wiz-progress${step === 5 ? " wide" : ""}`}>
          <div className="oa-wiz-progress-meta">
            <span className="oa-wiz-step-label">Step {step} of 5</span>
            <span>{stepMeta.eta}</span>
          </div>
          <nav className="oa-wiz-progress-track" aria-label="Onboarding steps">
            {STEP_META.map((item) => {
              const isDone =
                item.step < step || wizard.completedSteps.includes(item.step);
              const isActive = item.step === step;
              const cls = isActive
                ? "oa-wiz-prog-seg active"
                : isDone
                  ? "oa-wiz-prog-seg done"
                  : "oa-wiz-prog-seg";
              return (
                <button
                  key={item.step}
                  type="button"
                  className={cls}
                  disabled={anyBusy}
                  aria-current={isActive ? "step" : undefined}
                  aria-label={`Go to step ${item.step}: ${item.label}`}
                  onClick={() => handleJumpStep(item.step)}
                >
                  <span className="oa-wiz-prog-bar" />
                  <span className="oa-wiz-prog-lbl">
                    {item.step}. {item.label}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* SCREEN 1: IDENTITY */}
        {step === 1 && (
          <section
            className="oa-wiz-card"
            aria-labelledby="oa-wiz-s1-title"
            data-wizard-screen="1"
          >
            <form onSubmit={(e) => void handleScreen1Submit(e)}>
              <div className="oa-wiz-body">
                <div className="oa-wiz-eyebrow">Identity</div>
                <h1 className="oa-wiz-title" id="oa-wiz-s1-title">
                  {wizard.isOwner
                    ? "Set up your workspace"
                    : "Confirm your name"}
                </h1>
                <p className="oa-wiz-desc">
                  {wizard.isOwner
                    ? "Confirm how your workspace and name appear on shared pages. Both are pre-filled from your sign-in."
                    : "Your workspace is already configured. Confirm how your name appears to teammates."}
                </p>

                {!wizard.isOwner && (
                  <div className="oa-wiz-invite-ctx" data-invite-context="">
                    <span className="oa-wiz-invite-ctx-icon" aria-hidden="true">
                      <svg
                        width="15"
                        height="15"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                        <circle cx="9" cy="7" r="4" />
                        <path d="M19 8v6M22 11h-6" />
                      </svg>
                    </span>
                    <span className="oa-wiz-invite-ctx-text">
                      Joining{" "}
                      <strong>{wizard.orgName || me.instance.name}</strong>
                      {me.instanceOwner?.name ? (
                        <>
                          {" "}
                          · workspace owner{" "}
                          <strong>{me.instanceOwner.name}</strong>
                        </>
                      ) : null}
                    </span>
                  </div>
                )}

                {wizard.isOwner && (
                  <div className="oa-wiz-field">
                    <label className="oa-wiz-field-label" htmlFor={orgInputId}>
                      Workspace / Organization name
                    </label>
                    <div className="oa-wiz-input-wrap">
                      <input
                        id={orgInputId}
                        type="text"
                        value={orgDraft}
                        maxLength={80}
                        autoComplete="organization"
                        onChange={(e) => {
                          setOrgDraft(e.target.value);
                          setS1Error(null);
                        }}
                      />
                      {hosted && (
                        <span className="oa-wiz-input-suffix">
                          .open-artifacts.app
                        </span>
                      )}
                    </div>
                    <div className="oa-wiz-field-hint mono">
                      {hosted
                        ? `${slugifyOrg(orgDraft)}.open-artifacts.app`
                        : "Self-hosted instance · stored in your own workspace"}
                    </div>
                  </div>
                )}

                <div className="oa-wiz-field">
                  <label className="oa-wiz-field-label" htmlFor={nameInputId}>
                    Your name
                  </label>
                  <div className="oa-wiz-input-wrap">
                    <input
                      id={nameInputId}
                      type="text"
                      value={nameDraft}
                      maxLength={120}
                      autoComplete="name"
                      onChange={(e) => {
                        setNameDraft(e.target.value);
                        setS1Error(null);
                      }}
                    />
                  </div>
                  <div className="oa-wiz-field-hint">
                    Pre-filled from your sign-in profile. You can change this
                    anytime in Settings.
                  </div>
                </div>

                {s1Error && (
                  <div className="oa-wiz-alert" role="alert">
                    <span>{s1Error}</span>
                  </div>
                )}
              </div>

              <div className="oa-wiz-foot">
                <div className="oa-wiz-foot-l" />
                <div className="oa-wiz-foot-r">
                  <button
                    type="submit"
                    className="oa-wiz-btn oa-wiz-btn-primary"
                    disabled={patchMut.isPending}
                  >
                    {patchMut.isPending ? "Saving..." : "Continue →"}
                  </button>
                </div>
              </div>
            </form>
          </section>
        )}

        {/* SCREEN 2: BACKGROUND */}
        {step === 2 && (
          <section
            className="oa-wiz-card"
            aria-labelledby="oa-wiz-s2-title"
            data-wizard-screen="2"
          >
            <div className="oa-wiz-body">
              <div className="oa-wiz-eyebrow">Background</div>
              <h1 className="oa-wiz-title" id="oa-wiz-s2-title">
                Tell us what brings you here
              </h1>
              <p className="oa-wiz-desc">
                We use this to tailor your starter templates and recommended AI
                apps.
              </p>

              {wizard.isOwner && (
                <div className="oa-wiz-chip-group">
                  <div className="oa-wiz-chip-group-label">Use case</div>
                  <fieldset className="oa-wiz-chip-grid" aria-label="Use case">
                    {ONBOARDING_USE_CASES.map((uc) => (
                      <button
                        key={uc}
                        type="button"
                        className="oa-wiz-chip"
                        data-use-case={uc}
                        aria-pressed={useCase === uc}
                        onClick={() => {
                          setUseCase(uc);
                          if (uc !== "team_docs") setCompanySize(null);
                          setS2Error(null);
                        }}
                      >
                        <span className="oa-wiz-chip-dot" />
                        {ONBOARDING_USE_CASE_LABELS[uc]}
                      </button>
                    ))}
                  </fieldset>
                </div>
              )}

              <div className="oa-wiz-chip-group">
                <div className="oa-wiz-chip-group-label">Primary role</div>
                <fieldset
                  className="oa-wiz-chip-grid"
                  aria-label="Primary role"
                >
                  {ONBOARDING_ROLES.map((r) => (
                    <button
                      key={r}
                      type="button"
                      className="oa-wiz-chip"
                      data-primary-role={r}
                      aria-pressed={role === r}
                      onClick={() => {
                        setRole(r);
                        setBrowseRole(r);
                        setS2Error(null);
                      }}
                    >
                      {ONBOARDING_ROLE_LABELS[r]}
                    </button>
                  ))}
                </fieldset>
              </div>

              {wizard.isOwner && useCase === "team_docs" && (
                <div className="oa-wiz-inline-reveal" data-team-size-reveal="">
                  <div
                    className="oa-wiz-chip-group"
                    style={{ marginBottom: 0 }}
                  >
                    <div className="oa-wiz-chip-group-label">Company size</div>
                    <fieldset
                      className="oa-wiz-chip-grid"
                      aria-label="Company size"
                    >
                      {ONBOARDING_COMPANY_SIZES.map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          className="oa-wiz-chip"
                          data-company-size={sz}
                          aria-pressed={companySize === sz}
                          onClick={() => {
                            setCompanySize(sz);
                            setS2Error(null);
                          }}
                        >
                          {ONBOARDING_COMPANY_SIZE_LABELS[sz]}
                        </button>
                      ))}
                    </fieldset>
                  </div>
                  <button
                    type="button"
                    className="oa-wiz-invite-toggle"
                    onClick={() => setInviteOpen((o) => !o)}
                  >
                    + Invite teammates later or send a quick invite
                  </button>
                  {inviteOpen && (
                    <div>
                      <div className="oa-wiz-inline-invite-box">
                        <div className="oa-wiz-input-wrap">
                          <input
                            type="email"
                            value={inviteEmail}
                            placeholder="teammate@company.com"
                            aria-label="Teammate email"
                            disabled={inviteMut.isPending}
                            onChange={(e) => {
                              setInviteEmail(e.target.value);
                              setInviteError(null);
                              setInviteFeedback(null);
                            }}
                          />
                        </div>
                        <button
                          type="button"
                          className="oa-wiz-btn oa-wiz-btn-secondary oa-wiz-btn-sm"
                          disabled={inviteMut.isPending}
                          onClick={() => void handleSendQuickInvite()}
                        >
                          {inviteMut.isPending ? "Sending..." : "Send invite"}
                        </button>
                      </div>
                      {inviteFeedback && (
                        <div
                          className="oa-wiz-inline-invite-status"
                          role="status"
                        >
                          {inviteFeedback}
                        </div>
                      )}
                      {inviteError && (
                        <div
                          className="oa-wiz-inline-invite-status err"
                          role="alert"
                        >
                          {inviteError}
                        </div>
                      )}
                      <AppLink
                        href="/settings/members"
                        className="oa-wiz-inline-invite-link"
                      >
                        Manage members in Settings →
                      </AppLink>
                    </div>
                  )}
                </div>
              )}

              {s2Error && (
                <div className="oa-wiz-alert" role="alert">
                  <span>{s2Error}</span>
                </div>
              )}
            </div>

            <div className="oa-wiz-foot">
              <div className="oa-wiz-foot-l">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-ghost"
                  disabled={patchMut.isPending}
                  onClick={() => void handleScreen2Skip()}
                >
                  Skip
                </button>
              </div>
              <div className="oa-wiz-foot-r">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-secondary"
                  disabled={patchMut.isPending}
                  onClick={() => void persistStep(1, {}, setS2Error)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-primary"
                  disabled={patchMut.isPending}
                  onClick={() => void handleScreen2Continue()}
                >
                  {patchMut.isPending ? "Saving..." : "Continue →"}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* SCREEN 3: PERSONALIZE YOUR ASSISTANT */}
        {step === 3 && (
          <section
            className="oa-wiz-card"
            aria-labelledby="oa-wiz-s3-title"
            data-wizard-screen="3"
          >
            <div className="oa-wiz-body">
              <div className="oa-wiz-eyebrow">Your Assistant</div>
              <h1 className="oa-wiz-title" id="oa-wiz-s3-title">
                Personalize your Assistant
              </h1>
              <p className="oa-wiz-desc">
                Give your personal agent a handle and look. On shared pages,
                teammates see who it works for.
              </p>

              <div className="oa-wiz-asst-banner" data-wizard-asst-preview="">
                <div className="oa-wiz-asst-pill">
                  <HostedAiMark size="36" avatar={previewAvatar} />
                  <div className="oa-wiz-asst-meta">
                    <div className="oa-wiz-asst-title">
                      {effectiveHandleDisplay} · for {firstNameOf(topUserName)}
                    </div>
                    <div className="oa-wiz-asst-sub">
                      @{effectiveHandleDisplay} · Private connectors &amp;
                      memory
                    </div>
                  </div>
                </div>
                <span className="oa-wiz-privacy-tag">Only yours</span>
              </div>

              <div className="oa-wiz-field">
                <label className="oa-wiz-field-label" htmlFor={handleInputId}>
                  Handle
                </label>
                <div
                  className={`oa-wiz-input-wrap${
                    isHandleError ? " is-error" : isHandleOk ? " is-ok" : ""
                  }`}
                >
                  <span className="oa-wiz-input-prefix" aria-hidden="true">
                    @
                  </span>
                  <input
                    id={handleInputId}
                    type="text"
                    value={handleDraft}
                    maxLength={24}
                    placeholder="Assistant"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={s3Busy || !persEnabled}
                    aria-invalid={isHandleError || undefined}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setHandleDraft(raw.startsWith("@") ? raw.slice(1) : raw);
                      setS3Error(null);
                    }}
                  />
                </div>
                <div
                  className={`oa-wiz-val-line${
                    isHandleError ? " err" : isHandleOk ? " ok" : ""
                  }`}
                  role={isHandleError ? "alert" : "status"}
                  data-wizard-handle-status=""
                >
                  {isHandleError
                    ? `✕ ${handleStatusMessage}`
                    : isHandleOk
                      ? `✓ ${handleStatusMessage}`
                      : handleStatusMessage}
                </div>
                <fieldset
                  className="oa-wiz-suggest-row"
                  aria-label="Role-based handle suggestions"
                  data-wizard-handle-suggestions=""
                >
                  {roleSuggestions.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="oa-wiz-suggest-chip"
                      disabled={s3Busy || !persEnabled}
                      aria-pressed={
                        cleanDraftHandle.toLowerCase() === name.toLowerCase()
                      }
                      onClick={() => {
                        setHandleDraft(name);
                        setS3Error(null);
                      }}
                    >
                      @{name}
                    </button>
                  ))}
                </fieldset>
              </div>

              <div className="oa-wiz-field">
                <div className="oa-wiz-field-label">Avatar</div>
                <div
                  className="oa-wiz-avatar-tabs"
                  role="tablist"
                  aria-label="Avatar style"
                >
                  <button
                    type="button"
                    role="tab"
                    disabled={s3Busy || !persEnabled}
                    aria-selected={avatarTab === "animal"}
                    onClick={() => {
                      setAvatarTab("animal");
                      setUploadError(null);
                    }}
                  >
                    Studio animal
                  </button>
                  <button
                    type="button"
                    role="tab"
                    disabled={s3Busy || !persEnabled}
                    aria-selected={avatarTab === "upload"}
                    onClick={() => setAvatarTab("upload")}
                  >
                    Upload photo
                  </button>
                </div>

                {avatarTab === "animal" ? (
                  <div>
                    <div className="oa-wiz-animal-grid">
                      {ASSISTANT_PICKER_ANIMALS.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className="oa-wiz-animal-tile"
                          data-wizard-animal={item.id}
                          disabled={s3Busy || !persEnabled}
                          aria-label={item.label}
                          aria-pressed={animal === item.id}
                          title={item.label}
                          onClick={() => {
                            setAnimal(item.id);
                            setAnimalTouched(true);
                            setS3Error(null);
                          }}
                        >
                          <AnimalIcon
                            id={item.id}
                            className="size-5"
                            strokeWidth={2.1}
                          />
                        </button>
                      ))}
                    </div>
                    <div className="oa-wiz-swatch-row">
                      {WIZARD_SWATCHES.map((sw) => (
                        <button
                          key={sw.id}
                          type="button"
                          className="oa-wiz-swatch-btn"
                          data-wizard-swatch={sw.id}
                          disabled={s3Busy || !persEnabled}
                          aria-pressed={colorIdx === sw.colorIndex}
                          onClick={() => {
                            setColorIdx(sw.colorIndex);
                            setAnimalTouched(true);
                            setS3Error(null);
                          }}
                        >
                          <span
                            className="oa-wiz-swatch-dot"
                            style={{ background: sw.hex }}
                          />
                          {sw.name}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="oa-wiz-upload-zone">
                    <HostedAiMark size="36" avatar={previewAvatar} />
                    <div className="oa-wiz-upload-meta">
                      <strong>Custom portrait image</strong>
                      PNG, JPEG, or WebP up to 2 MB. Shown wherever your
                      Assistant replies.
                    </div>
                    <label
                      className="oa-wiz-btn oa-wiz-btn-secondary oa-wiz-btn-sm"
                      style={{ cursor: "pointer" }}
                    >
                      Choose image
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        disabled={s3Busy || !persEnabled}
                        hidden
                        onChange={onPhotoChange}
                      />
                    </label>
                  </div>
                )}

                {uploadError && (
                  <div className="oa-wiz-alert" role="alert">
                    <span>{uploadError}</span>
                  </div>
                )}
              </div>

              {s3Error && (
                <div className="oa-wiz-alert" role="alert">
                  <span>{s3Error}</span>
                </div>
              )}
            </div>

            <div className="oa-wiz-foot">
              <div className="oa-wiz-foot-l">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-ghost"
                  disabled={s3Busy}
                  onClick={() => void handleScreen3Skip()}
                >
                  Skip
                </button>
              </div>
              <div className="oa-wiz-foot-r">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-secondary"
                  disabled={s3Busy}
                  onClick={() => void persistStep(2, {}, setS3Error)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-primary"
                  disabled={s3Busy}
                  onClick={() => void handleScreen3Continue()}
                >
                  {s3Busy ? "Saving..." : "Continue →"}
                </button>
              </div>
            </div>
          </section>
        )}

        {/* SCREEN 4: CONNECT AI APPS + MEMORY */}
        {step === 4 && (
          <section
            className="oa-wiz-card"
            aria-labelledby="oa-wiz-s4-title"
            data-wizard-screen="4"
          >
            <div className="oa-wiz-body">
              <div className="oa-wiz-eyebrow">AI Apps &amp; Memory</div>
              <h1 className="oa-wiz-title" id="oa-wiz-s4-title">
                {isDesktop
                  ? "Connect your AI apps"
                  : "Connect your AI apps from Desktop"}
              </h1>
              <p className="oa-wiz-desc">
                {isDesktop
                  ? "Connect local AI apps in Open Artifacts Desktop so every answer lands as a clean artifact."
                  : "Install Open Artifacts Desktop to detect local apps and import memory automatically, or skip straight into your workspace."}
              </p>

              {isDesktop ? (
                <div className="oa-wiz-dl-card" data-wizard-desktop-handoff="">
                  <div className="oa-wiz-dl-head">
                    <span className="oa-wiz-dl-icon" aria-hidden="true">
                      <svg
                        width="22"
                        height="22"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <rect x="2" y="3" width="20" height="14" rx="2" />
                        <line x1="8" y1="21" x2="16" y2="21" />
                        <line x1="12" y1="17" x2="12" y2="21" />
                      </svg>
                    </span>
                    <div>
                      <h2 className="oa-wiz-dl-title">
                        Connect local apps in Desktop
                      </h2>
                      <p className="oa-wiz-dl-sub">
                        Open the native Desktop setup panel to connect detected
                        AI apps and import local memories in the background.
                      </p>
                    </div>
                  </div>
                  <div className="oa-wiz-dl-actions">
                    <button
                      type="button"
                      className="oa-wiz-btn oa-wiz-btn-primary"
                      onClick={() => {
                        const bridge = window.oaDesktop as
                          | {
                              openOnboardingConnect?: () => Promise<void>;
                              openAgentsPanel?: () => Promise<void>;
                            }
                          | undefined;
                        if (bridge?.openOnboardingConnect) {
                          void bridge.openOnboardingConnect().catch(() => {});
                        } else {
                          void bridge?.openAgentsPanel?.().catch(() => {});
                        }
                      }}
                    >
                      Open Desktop app setup
                    </button>
                  </div>
                </div>
              ) : (
                <div data-wizard-s4-web="">
                  <div className="oa-wiz-dl-card">
                    <div className="oa-wiz-dl-head">
                      <span className="oa-wiz-dl-icon" aria-hidden="true">
                        <svg
                          width="22"
                          height="22"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="7 10 12 15 17 10" />
                          <line x1="12" y1="15" x2="12" y2="3" />
                        </svg>
                      </span>
                      <div>
                        <h2 className="oa-wiz-dl-title">
                          Download Open Artifacts Desktop
                        </h2>
                        <p className="oa-wiz-dl-sub">
                          Browsers cannot scan local apps. Sign in on Desktop
                          and you will <strong>resume right at Step 4</strong>{" "}
                          to detect local apps and import memory automatically.
                        </p>
                      </div>
                    </div>
                    <div className="oa-wiz-dl-actions">
                      <a
                        href={
                          desktopTarget?.downloadUrl ?? DOWNLOAD_FALLBACK_URL
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="oa-wiz-btn oa-wiz-btn-primary"
                      >
                        {desktopTarget?.downloadLabel ?? "Download Desktop"}
                      </a>
                      {desktopAppEnabled && (
                        <button
                          type="button"
                          className="oa-wiz-btn oa-wiz-btn-secondary"
                          disabled={openingDesktop}
                          onClick={() => void handleOpenInDesktop()}
                        >
                          Open in Desktop
                        </button>
                      )}
                    </div>
                    <div className="oa-wiz-dl-platforms">
                      <span className="oa-wiz-plat-tag">
                        macOS Apple Silicon
                      </span>
                      <span className="oa-wiz-plat-tag">macOS Intel</span>
                      <span className="oa-wiz-plat-tag">Windows</span>
                      <span className="oa-wiz-plat-tag">Linux AppImage</span>
                    </div>
                  </div>

                  <div className="oa-wiz-web-alt">
                    <div className="oa-wiz-web-alt-head">
                      <span className="oa-wiz-web-alt-title">
                        Browser-agent MCP setup
                      </span>
                      <button
                        type="button"
                        className="oa-wiz-btn oa-wiz-btn-ghost oa-wiz-btn-sm"
                        disabled={patchMut.isPending}
                        onClick={() => void handleScreen4Skip()}
                      >
                        Skip straight to your built-in @{savedHandleDisplay}
                      </button>
                    </div>
                    <div className="oa-wiz-mcp-row">
                      <div className="oa-wiz-mcp-url" data-wizard-mcp-url="">
                        {mcpUrl}
                      </div>
                      <button
                        type="button"
                        className="oa-wiz-btn oa-wiz-btn-secondary oa-wiz-btn-sm"
                        onClick={() => void handleCopyMcpUrl()}
                      >
                        {mcpCopied ? "Copied URL" : "Copy URL"}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {(s4Error || externalError) && (
                <div className="oa-wiz-alert" role="alert">
                  <span>{s4Error || externalError}</span>
                </div>
              )}
            </div>

            <div className="oa-wiz-foot">
              <div className="oa-wiz-foot-l">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-ghost"
                  disabled={patchMut.isPending}
                  onClick={() => void handleScreen4Skip()}
                >
                  Skip
                </button>
              </div>
              <div className="oa-wiz-foot-r">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-secondary"
                  disabled={patchMut.isPending}
                  onClick={() => void persistStep(3, {}, setS4Error)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-primary"
                  disabled={patchMut.isPending}
                  onClick={() => void handleScreen4Continue()}
                >
                  Continue →
                </button>
              </div>
            </div>
          </section>
        )}

        {/* SCREEN 5: FIRST ARTIFACT WITH LIVE ASK */}
        {step === 5 && (
          <section
            className="oa-wiz-card wide"
            aria-labelledby="oa-wiz-s5-title"
            data-wizard-screen="5"
          >
            <div className="oa-wiz-body">
              <div className="oa-wiz-eyebrow">First Artifact</div>
              <h1 className="oa-wiz-title" id="oa-wiz-s5-title">
                Publish your first starter artifact
              </h1>
              <p className="oa-wiz-desc">
                Matched to your role. Each starter includes a live Ask card from{" "}
                <strong>@{savedHandleDisplay}</strong> so you can try the loop
                immediately.
              </p>

              <fieldset
                className="oa-wiz-role-switcher"
                aria-label="Browse all roles"
              >
                <span className="oa-wiz-role-label">Browse all roles:</span>
                {ONBOARDING_ROLES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    className="oa-wiz-role-pill"
                    data-browse-role={r}
                    aria-pressed={browseRole === r}
                    onClick={() => {
                      setBrowseRole(r);
                      setS5Error(null);
                    }}
                  >
                    {ONBOARDING_ROLE_LABELS[r]}
                  </button>
                ))}
              </fieldset>

              <div className="oa-wiz-tpl-grid" data-wizard-starter-grid="">
                {activeTemplates.map((tpl) => {
                  const selected = tpl.id === selectedTplId;
                  return (
                    <button
                      key={tpl.id}
                      type="button"
                      className="oa-wiz-tpl-card"
                      data-starter-id={tpl.id}
                      aria-pressed={selected}
                      onClick={() => {
                        setSelectedTplId(tpl.id);
                        setS5Error(null);
                      }}
                    >
                      {selected && (
                        <div className="oa-wiz-tpl-top">
                          <span className="oa-wiz-tpl-selected">Selected</span>
                        </div>
                      )}
                      <div className="oa-wiz-tpl-title">{tpl.title}</div>
                      <div className="oa-wiz-tpl-snip">{tpl.description}</div>
                      <div className="oa-wiz-tpl-ask">
                        Ask preview: &ldquo;{tpl.ask.question}&rdquo;
                      </div>
                    </button>
                  );
                })}
              </div>

              {(s5Error || externalError) && (
                <div className="oa-wiz-alert" role="alert">
                  <span>{s5Error || externalError}</span>
                  {s5Error && (
                    <button
                      type="button"
                      className="oa-wiz-btn oa-wiz-btn-secondary oa-wiz-btn-sm"
                      disabled={starterMut.isPending}
                      onClick={() => void handlePublishStarter()}
                    >
                      Try again
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="oa-wiz-foot">
              <div className="oa-wiz-foot-l">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-ghost"
                  disabled={starterMut.isPending || patchMut.isPending}
                  onClick={() => void handleDismissWizard()}
                >
                  {wizard.isOwner ? "Skip" : "Skip straight to team Library"}
                </button>
              </div>
              <div className="oa-wiz-foot-r">
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-secondary"
                  disabled={starterMut.isPending || patchMut.isPending}
                  onClick={() => void persistStep(4, {}, setS5Error)}
                >
                  Back
                </button>
                <button
                  type="button"
                  className="oa-wiz-btn oa-wiz-btn-primary"
                  disabled={starterMut.isPending || patchMut.isPending}
                  onClick={() => void handlePublishStarter()}
                >
                  {starterMut.isPending ? "Publishing..." : "Publish & open"}
                </button>
              </div>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
