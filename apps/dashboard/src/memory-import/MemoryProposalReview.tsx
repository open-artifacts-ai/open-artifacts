import {
  MEMORY_LIMITS,
  type MemoryProposal,
  type MemoryProposalEdit,
  type MemoryProposalReviewResult,
} from "@oa/shared";
import { Skeleton } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, History, RefreshCw } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import {
  canReadMemoryProposals,
  flattenPendingProposals,
  formatProposalSource,
  friendlyErrorMessage,
  isHumanBrowserSession,
  isUnknownNetworkError,
  MEMORY_ENTRY_MAX_BYTES,
  MEMORY_PROPOSAL_PAGE_SIZE,
  mpk,
  pluralMemory,
  proposalCadenceLabel,
  proposalScopeLabel,
  useEditMemoryProposal,
  useMemoryProposals,
  useReviewMemoryProposals,
  utf8Bytes,
} from "./api";
import "./memoryImport.css";

type ViewMode = "review" | "confirm" | "dismiss" | "unknown";

type ItemFailure = {
  code: string;
  message: string;
  outcome: "similar_exists" | "stale_edit" | "failed";
};

export type MemoryProposalReviewProps = {
  /** Optional override for standalone component tests or embedded views. */
  backHref?: string;
};

export function MemoryProposalReview({
  backHref = "/memory",
}: MemoryProposalReviewProps) {
  useDocumentTitle("Suggested memories");
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;
  const qc = useQueryClient();

  const accessAllowed = canReadMemoryProposals(me);
  const proposalsQ = useMemoryProposals(accessAllowed);
  const editMut = useEditMemoryProposal();
  const reviewMut = useReviewMemoryProposals();

  const proposals = useMemo(
    () => flattenPendingProposals(proposalsQ.data),
    [proposalsQ.data],
  );
  const openBatchId = proposalsQ.data?.batches[0]?.id ?? null;

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [mode, setMode] = useState<ViewMode>("review");
  const [confirmIds, setConfirmIds] = useState<string[]>([]);
  const [confirmNewIds, setConfirmNewIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editedIds, setEditedIds] = useState<Set<string>>(() => new Set());
  const [notice, setNotice] = useState<{
    text: string;
    isError?: boolean;
  } | null>(null);
  const [approvedCount, setApprovedCount] = useState(0);
  const [itemErrors, setItemErrors] = useState<Map<string, ItemFailure>>(
    () => new Map(),
  );
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [scrollLabel, setScrollLabel] = useState<string | null>(null);

  // Edit form fields
  const [draftTitle, setDraftTitle] = useState("");
  const [draftSummary, setDraftSummary] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [draftScope, setDraftScope] = useState<"global" | "project">("global");
  const [draftProject, setDraftProject] = useState("");
  const [draftAlways, setDraftAlways] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const fullRef = useRef<HTMLElement>(null);
  const ruleHeadingRef = useRef<HTMLHeadingElement>(null);
  const indexRef = useRef<HTMLElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);

  const canMutate = isHumanBrowserSession(me);

  // Drop selections and errors for items no longer in the pending list.
  useEffect(() => {
    const liveIds = new Set(proposals.map((p) => p.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (liveIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    setItemErrors((prev) => {
      let changed = false;
      const next = new Map<string, ItemFailure>();
      for (const [id, err] of prev) {
        if (liveIds.has(id)) next.set(id, err);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [proposals]);

  const cursor = useMemo(() => {
    if (proposals.length === 0) return 0;
    if (!activeId) return 0;
    const idx = proposals.findIndex((p) => p.id === activeId);
    return idx >= 0 ? idx : 0;
  }, [proposals, activeId]);

  const current = proposals[cursor] ?? null;
  const pageStart =
    Math.floor(cursor / MEMORY_PROPOSAL_PAGE_SIZE) * MEMORY_PROPOSAL_PAGE_SIZE;
  const pageItems = proposals.slice(
    pageStart,
    pageStart + MEMORY_PROPOSAL_PAGE_SIZE,
  );
  const lock = editingId !== null || reviewMut.isPending || editMut.isPending;

  const selectedList = proposals.filter((p) => selectedIds.has(p.id));
  const selectedCount = selectedList.length;
  const allSelected =
    proposals.length > 0 && selectedCount === proposals.length;

  const updateScrollProgress = useCallback(() => {
    const el = fullRef.current;
    if (!el) {
      setScrollLabel(null);
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll < 3) {
      setScrollLabel(null);
      return;
    }
    if (el.scrollTop >= maxScroll - 2) {
      setScrollLabel("End of rule");
    } else {
      const pct = Math.min(
        100,
        Math.round((100 * (el.scrollTop + el.clientHeight)) / el.scrollHeight),
      );
      setScrollLabel(`Scroll for more · ${pct}% shown`);
    }
  }, []);

  const currentId = current?.id;
  const currentBodyLen = current?.body.length ?? 0;
  const prevRuleIdRef = useRef<string | undefined>(undefined);
  const prevModeRef = useRef<ViewMode>(mode);
  useLayoutEffect(() => {
    const modeChanged = prevModeRef.current !== mode;
    prevModeRef.current = mode;
    if (mode !== "review") return;
    if (editingId) {
      titleInputRef.current?.focus();
      return;
    }
    if (modeChanged || prevRuleIdRef.current !== currentId) {
      prevRuleIdRef.current = currentId;
      if (fullRef.current) fullRef.current.scrollTop = 0;
    }
    void currentBodyLen;
    updateScrollProgress();
    const raf = requestAnimationFrame(updateScrollProgress);
    return () => cancelAnimationFrame(raf);
  }, [mode, editingId, currentId, currentBodyLen, updateScrollProgress]);

  useEffect(() => {
    if (mode !== "review" || editingId !== null || !currentId) return;
    const onResize = () => updateScrollProgress();
    window.addEventListener("resize", onResize);
    const el = fullRef.current;
    let observer: ResizeObserver | undefined;
    if (el && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(onResize);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
    };
  }, [mode, editingId, currentId, updateScrollProgress]);

  const focusAfterMove = useCallback((toList: boolean) => {
    requestAnimationFrame(() => {
      const target = toList ? indexRef.current : ruleHeadingRef.current;
      target?.focus({ preventScroll: true });
    });
  }, []);

  const jumpToIndex = useCallback(
    (nextIdx: number) => {
      if (editingId !== null || proposals.length === 0) return;
      const clamped = Math.max(0, Math.min(proposals.length - 1, nextIdx));
      const target = proposals[clamped];
      if (!target) return;
      setNotice(null);
      setActiveId(target.id);
      setListOpen(false);
      setEvidenceOpen(false);
      focusAfterMove(false);
    },
    [editingId, proposals, focusAfterMove],
  );

  const toggleSelect = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(proposals.map((p) => p.id)));
    }
  }, [allSelected, proposals]);

  const openEdit = useCallback((m: MemoryProposal) => {
    setNotice(null);
    setEditError(null);
    setEditingId(m.id);
    setDraftTitle(m.title);
    setDraftSummary(m.summary);
    setDraftBody(m.body);
    setDraftScope(m.scope);
    setDraftProject(m.project ?? "");
    setDraftAlways(m.cadence === "alwaysOn");
  }, []);

  const cancelEdit = useCallback(() => {
    setEditingId(null);
    setEditError(null);
  }, []);

  const saveEdit = useCallback(
    async (m: MemoryProposal) => {
      const title = draftTitle.trim();
      const summary = draftSummary.replace(/[\r\n]+/g, " ").trim();
      const body = draftBody.trim();
      const project = draftProject.trim();

      if (!title || !summary || !body) {
        setEditError("Fill in title, summary, and memory.");
        return;
      }
      if (draftScope === "project" && !project) {
        setEditError("Enter a project key for project scope.");
        return;
      }
      if (utf8Bytes(title + summary + body) > MEMORY_ENTRY_MAX_BYTES) {
        setEditError("Title, summary, and memory must fit within 16 KiB.");
        return;
      }

      const edit: MemoryProposalEdit = {};
      if (title !== m.title) edit.title = title;
      if (summary !== m.summary) edit.summary = summary;
      if (body !== m.body) edit.body = body;
      if (draftScope !== m.scope) edit.scope = draftScope;
      if (draftScope === "project" && project !== (m.project ?? "")) {
        edit.project = project;
      }
      const nextCadence = draftAlways ? "alwaysOn" : "onDemand";
      if (nextCadence !== m.cadence) edit.cadence = nextCadence;

      if (Object.keys(edit).length === 0) {
        setEditingId(null);
        setEditError(null);
        return;
      }

      setEditError(null);
      try {
        await editMut.mutateAsync({ id: m.id, edit });
        setEditedIds((prev) => new Set(prev).add(m.id));
        setItemErrors((prev) => {
          const next = new Map(prev);
          next.delete(m.id);
          return next;
        });
        setEditingId(null);
        setNotice({ text: "Edit saved." });
      } catch (err) {
        setEditError(
          friendlyErrorMessage(
            err,
            "Couldn't save your edit. Check your connection and try again.",
          ),
        );
      }
    },
    [
      draftTitle,
      draftSummary,
      draftBody,
      draftScope,
      draftProject,
      draftAlways,
      editMut,
    ],
  );

  const settleApproveResults = useCallback(
    (results: MemoryProposalReviewResult[]) => {
      let saved = 0;
      let savedWithoutAlwaysOn = 0;
      let failed = 0;
      const nextErrors = new Map<string, ItemFailure>();
      const cleared = new Set<string>();

      for (const r of results) {
        if (r.outcome === "saved") {
          saved++;
          cleared.add(r.id);
        } else if (r.outcome === "saved_without_always_on") {
          saved++;
          savedWithoutAlwaysOn++;
          cleared.add(r.id);
        } else if (r.outcome === "dismissed") {
          cleared.add(r.id);
        } else if (r.status === "failed") {
          failed++;
          nextErrors.set(r.id, {
            code: r.error.code,
            message: r.error.message,
            outcome: r.outcome,
          });
        }
      }

      if (saved > 0) setApprovedCount((n) => n + saved);
      setItemErrors((prev) => {
        const merged = new Map(prev);
        for (const id of cleared) merged.delete(id);
        for (const [id, err] of nextErrors) merged.set(id, err);
        return merged;
      });
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of cleared) next.delete(id);
        return next;
      });
      setConfirmNewIds((prev) => {
        const next = new Set(prev);
        for (const id of cleared) next.delete(id);
        return next;
      });

      if (failed > 0) {
        const firstErr = [...nextErrors.values()][0];
        const prefix = saved > 0 ? `${saved} saved privately. ` : "";
        setNotice({
          text: `${prefix}${firstErr?.message ?? `${failed} ${failed === 1 ? "suggestion is" : "suggestions are"} still pending.`}`,
          isError: true,
        });
        const firstFailedId = [...nextErrors.keys()][0];
        if (firstFailedId) setActiveId(firstFailedId);
      } else if (savedWithoutAlwaysOn > 0) {
        setNotice({
          text: `${saved} imported privately. ${savedWithoutAlwaysOn} saved as On demand because Always-on could not be enabled.`,
        });
      } else if (saved > 0) {
        setNotice({
          text: `${saved} ${pluralMemory(saved)} imported privately.`,
        });
      }

      setMode("review");
      setConfirmIds([]);
      requestAnimationFrame(() => {
        (noticeRef.current ?? ruleHeadingRef.current)?.focus({
          preventScroll: true,
        });
      });
    },
    [],
  );

  const runApprove = useCallback(
    async (ids: string[], forceNewIds?: Set<string>) => {
      const items = ids
        .map((id) => proposals.find((p) => p.id === id))
        .filter((p): p is MemoryProposal => Boolean(p))
        .map((p) => ({
          id: p.id,
          expectedUpdatedAt: p.updatedAt,
          ...(p.cadence === "alwaysOn" ? { confirmAlwaysOn: true } : {}),
          ...(forceNewIds?.has(p.id) ? { confirmNew: true } : {}),
        }));

      if (items.length === 0) return;

      try {
        const out = await reviewMut.mutateAsync({
          action: "approve",
          items,
        });
        settleApproveResults(out.results);
      } catch (err) {
        if (isUnknownNetworkError(err)) {
          setMode("unknown");
          setNotice({
            text: "The connection dropped before confirmation arrived.",
            isError: true,
          });
          return;
        }
        setMode("review");
        setNotice({
          text: friendlyErrorMessage(
            err,
            "Couldn't import the selected suggestions. Nothing was lost.",
          ),
          isError: true,
        });
      }
    },
    [proposals, reviewMut, settleApproveResults],
  );

  const requestApprove = useCallback(
    (ids: string[], forceNew = false) => {
      if (ids.length === 0 || !canMutate) return;
      const targets = proposals.filter((p) => ids.includes(p.id));
      const hasAlwaysOn = targets.some((p) => p.cadence === "alwaysOn");
      const nextForce = new Set<string>(confirmNewIds);
      if (forceNew) {
        for (const id of ids) nextForce.add(id);
        setConfirmNewIds(nextForce);
      }
      if (targets.length > 1 || hasAlwaysOn) {
        setConfirmIds(targets.map((p) => p.id));
        setMode("confirm");
        return;
      }
      void runApprove(
        targets.map((p) => p.id),
        nextForce,
      );
    },
    [proposals, canMutate, confirmNewIds, runApprove],
  );

  const dismissOne = useCallback(
    async (id: string) => {
      if (!canMutate || reviewMut.isPending) return;
      try {
        await reviewMut.mutateAsync({ action: "dismiss", ids: [id] });
        setNotice({ text: "Suggestion dismissed." });
        requestAnimationFrame(() => {
          (noticeRef.current ?? ruleHeadingRef.current)?.focus({
            preventScroll: true,
          });
        });
      } catch (err) {
        if (isUnknownNetworkError(err)) {
          setMode("unknown");
          return;
        }
        setNotice({
          text: friendlyErrorMessage(
            err,
            "Couldn't dismiss this suggestion. Try again.",
          ),
          isError: true,
        });
      }
    },
    [canMutate, reviewMut],
  );

  const dismissAll = useCallback(async () => {
    if (!canMutate || !openBatchId || reviewMut.isPending) return;
    try {
      await reviewMut.mutateAsync({
        action: "dismiss_all",
        batchId: openBatchId,
      });
      setSelectedIds(new Set());
      setMode("review");
      setNotice({ text: "All pending suggestions dismissed." });
    } catch (err) {
      if (isUnknownNetworkError(err)) {
        setMode("unknown");
        return;
      }
      setMode("review");
      setNotice({
        text: friendlyErrorMessage(
          err,
          "Couldn't dismiss suggestions. Try again.",
        ),
        isError: true,
      });
    }
  }, [canMutate, openBatchId, reviewMut]);

  const checkStatusAfterDrop = useCallback(async () => {
    const res = await proposalsQ.refetch();
    if (res.isError) {
      setNotice({
        text: "Still unable to reach the server. Try checking again shortly.",
        isError: true,
      });
      return;
    }
    setMode("review");
    setNotice({ text: "Status updated from your account." });
    void qc.invalidateQueries({ queryKey: mpk.list });
  }, [proposalsQ, qc]);

  // Access gating (guest, canConnect === false, read-only, embed)
  if (meState.status === "loading") {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="">
        <article className="oa-mi-trace is-review" aria-busy="true">
          <h1>Suggested memories</h1>
          <p className="oa-mi-lead">Loading your private review...</p>
          <div className="grid gap-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-44" />
          </div>
        </article>
      </div>
    );
  }

  if (!accessAllowed) {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="restricted">
        <article className="oa-mi-trace">
          <div className="oa-mi-box is-alert">
            <b>Memory is unavailable for this account.</b>
            <p>
              Review requires private Memory access and an active browser
              session.
            </p>
          </div>
        </article>
      </div>
    );
  }

  // Loading state
  if (proposalsQ.isPending) {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="">
        <article className="oa-mi-trace is-review" aria-busy="true">
          <h1>Suggested memories</h1>
          <p className="oa-mi-lead">Loading your private review...</p>
          <div className="grid gap-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-44" />
          </div>
        </article>
      </div>
    );
  }

  // Load error state
  if (proposalsQ.isError) {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="error">
        <article className="oa-mi-trace">
          {notice && (
            <div
              role="status"
              className={`oa-mi-strip${notice.isError ? " is-error" : ""}`}
            >
              {notice.text}
            </div>
          )}
          <div className="oa-mi-box is-alert">
            <b>Couldn't load suggestions</b>
            <p>Your pending review is still private.</p>
            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn is-primary"
                onClick={() => void proposalsQ.refetch()}
              >
                Retry
              </button>
            </div>
          </div>
        </article>
      </div>
    );
  }

  // Unknown status after dropped review request
  if (mode === "unknown") {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="unknown">
        <article className="oa-mi-trace">
          <div className="oa-mi-box is-alert" role="alert">
            <b>Approval status unknown</b>
            <p>
              The connection dropped. Check which memories were saved before
              continuing.
            </p>
            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => void checkStatusAfterDrop()}
              >
                <RefreshCw aria-hidden="true" />
                Check status
              </button>
            </div>
          </div>
        </article>
      </div>
    );
  }

  // Empty / completed state
  if (proposals.length === 0) {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="empty">
        <article className="oa-mi-trace">
          {notice && (
            <div
              ref={noticeRef}
              tabIndex={-1}
              role="status"
              className={`oa-mi-strip${notice.isError ? " is-error" : ""}`}
            >
              {notice.text}
            </div>
          )}
          <h1>Suggested memories</h1>
          <p className="oa-mi-lead">
            Only me · 0 pending · {approvedCount} imported
          </p>
          <div className="oa-mi-box is-center">
            <b>
              {approvedCount > 0
                ? `${approvedCount} ${pluralMemory(approvedCount)} imported privately`
                : "Review complete"}
            </b>
            <p>No pending suggestions remain.</p>
            <div className="oa-mi-footer" style={{ justifyContent: "center" }}>
              <Link to="/memory/import" className="oa-mi-btn">
                Import from conversations
              </Link>
              <Link to={backHref} className="oa-mi-btn is-primary">
                Open Memory
              </Link>
            </div>
          </div>
        </article>
      </div>
    );
  }

  // Confirm multiple / always-on import
  if (mode === "confirm") {
    const targets = proposals.filter((p) => confirmIds.includes(p.id));
    const alwaysTargets = targets.filter((p) => p.cadence === "alwaysOn");
    const addedAlwaysChars = alwaysTargets.reduce(
      (sum, p) => sum + p.body.length,
      0,
    );
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="confirm">
        <article className="oa-mi-trace">
          <h1>
            {alwaysTargets.length > 0
              ? "Use these memories automatically?"
              : `Import ${targets.length} ${pluralMemory(targets.length)}?`}
          </h1>
          <p className="oa-mi-lead">
            {alwaysTargets.length > 0
              ? `Always on · +${addedAlwaysChars.toLocaleString("en-US")} / ${MEMORY_LIMITS.alwaysOnChars.toLocaleString("en-US")} characters. Loads in every matching session.`
              : "Only the selected suggestions will be saved. The rest stay pending."}
          </p>
          <div className="oa-mi-box">
            {targets.map((m) => (
              <div key={m.id} className="oa-mi-confirm-item">
                <b>{m.title}</b>
                <small>
                  {proposalScopeLabel(m)} · {proposalCadenceLabel(m.cadence)}
                </small>
              </div>
            ))}
            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => {
                  setMode("review");
                  setConfirmIds([]);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="oa-mi-btn is-primary"
                disabled={reviewMut.isPending}
                onClick={() => void runApprove(confirmIds, confirmNewIds)}
              >
                <Check aria-hidden="true" />
                {reviewMut.isPending
                  ? "Importing..."
                  : `Import ${targets.length}`}
              </button>
            </div>
          </div>
        </article>
      </div>
    );
  }

  // Confirm dismiss all
  if (mode === "dismiss") {
    return (
      <div className="oa-mi-shell" data-memory-proposal-review="dismiss">
        <article className="oa-mi-trace">
          <div className="oa-mi-box">
            <b>Dismiss all {proposals.length} suggestions?</b>
            <p>Existing memories stay unchanged.</p>
            <div className="oa-mi-footer">
              <button
                type="button"
                className="oa-mi-btn"
                onClick={() => setMode("review")}
              >
                Cancel
              </button>
              <button
                type="button"
                className="oa-mi-btn is-primary"
                disabled={reviewMut.isPending}
                onClick={() => void dismissAll()}
              >
                {reviewMut.isPending ? "Dismissing..." : "Dismiss all"}
              </button>
            </div>
          </div>
        </article>
      </div>
    );
  }

  const currentError = current ? itemErrors.get(current.id) : undefined;
  const isEditingCurrent = Boolean(current && editingId === current.id);

  return (
    <div className="oa-mi-shell" data-memory-proposal-review="review">
      <article className="oa-mi-trace is-review">
        {notice && (
          <div
            ref={noticeRef}
            tabIndex={-1}
            role={notice.isError ? "alert" : "status"}
            className={`oa-mi-strip${notice.isError ? " is-error" : ""}`}
            data-memory-review-notice=""
          >
            {notice.text}
          </div>
        )}

        {approvedCount > 0 && (
          <div className="oa-mi-box" style={{ marginBottom: 14 }}>
            <div className="oa-mi-row">
              <div className="oa-mi-grow">
                <b>{approvedCount} imported</b>
                <p>Only me</p>
              </div>
              <Link to={backHref} className="oa-mi-btn is-primary">
                View in Memory
              </Link>
            </div>
          </div>
        )}

        <h1>Suggested memories</h1>
        <p className="oa-mi-lead">
          Only me · {proposals.length} pending · {approvedCount} imported
        </p>

        {!canMutate && (
          <div className="oa-mi-strip" role="status">
            Sign in with a browser session to edit, dismiss, or import
            suggestions.
          </div>
        )}

        {/* Batch toolbar */}
        <div className="oa-mi-batch13" data-memory-review-toolbar="">
          <button
            type="button"
            className="oa-mi-btn oa-mi-mobile13"
            aria-expanded={listOpen}
            aria-controls="oa-mi-index13"
            disabled={lock}
            onClick={() => {
              setListOpen((v) => {
                const next = !v;
                focusAfterMove(next);
                return next;
              });
            }}
          >
            {listOpen ? "Hide list" : "Show list"}
          </button>

          <button
            type="button"
            className="oa-mi-btn is-link"
            disabled={lock || !canMutate}
            onClick={toggleSelectAll}
          >
            {allSelected ? "Select none" : `Select all ${proposals.length}`}
          </button>

          {canMutate && (
            <button
              type="button"
              className="oa-mi-btn is-link oa-mi-batch13-dismiss-desktop"
              disabled={lock}
              onClick={() => setMode("dismiss")}
            >
              Dismiss all
            </button>
          )}

          {canMutate && (
            <button
              type="button"
              className="oa-mi-btn is-primary oa-mi-batch13-end"
              disabled={selectedCount === 0 || lock}
              onClick={() =>
                requestApprove(
                  proposals
                    .filter((p) => selectedIds.has(p.id))
                    .map((p) => p.id),
                )
              }
            >
              <Check aria-hidden="true" />
              Import selected ({selectedCount})
            </button>
          )}
        </div>

        {/* Two-column review surface */}
        <div
          className={`oa-mi-review13${listOpen ? " is-list-open" : ""}`}
          data-memory-review-grid=""
        >
          {/* Left index (5 suggestions per page) */}
          <nav
            id="oa-mi-index13"
            ref={indexRef}
            tabIndex={-1}
            className="oa-mi-index13"
            aria-label="Suggested memories list"
          >
            {pageItems.map((item, j) => {
              const globalIdx = pageStart + j;
              const isCurrent = current?.id === item.id;
              const err = itemErrors.get(item.id);
              const subStatus = err
                ? err.outcome === "similar_exists"
                  ? "Similar exists"
                  : err.outcome === "stale_edit"
                    ? "Updated elsewhere"
                    : "Needs attention"
                : proposalCadenceLabel(item.cadence);
              return (
                <div
                  key={item.id}
                  className={`oa-mi-ixrow${isCurrent ? " is-current" : ""}`}
                  data-proposal-row={item.id}
                >
                  <input
                    type="checkbox"
                    aria-label={`Select ${item.title}`}
                    checked={selectedIds.has(item.id)}
                    disabled={lock || !canMutate}
                    onChange={(e) => toggleSelect(item.id, e.target.checked)}
                  />
                  <button
                    type="button"
                    disabled={lock}
                    aria-current={isCurrent ? "true" : undefined}
                    onClick={() => jumpToIndex(globalIdx)}
                  >
                    <b>{item.title}</b>
                    <small>
                      {proposalScopeLabel(item)} · {subStatus}
                    </small>
                  </button>
                </div>
              );
            })}

            {proposals.length > MEMORY_PROPOSAL_PAGE_SIZE && (
              <div className="oa-mi-page13" data-memory-review-pagination="">
                <button
                  type="button"
                  className="oa-mi-btn"
                  disabled={lock || pageStart === 0}
                  onClick={() =>
                    jumpToIndex(
                      Math.max(0, pageStart - MEMORY_PROPOSAL_PAGE_SIZE),
                    )
                  }
                >
                  Previous
                </button>
                <small>
                  {pageStart + 1}–
                  {Math.min(
                    pageStart + MEMORY_PROPOSAL_PAGE_SIZE,
                    proposals.length,
                  )}{" "}
                  of {proposals.length}
                </small>
                <button
                  type="button"
                  className="oa-mi-btn"
                  disabled={
                    lock ||
                    pageStart + MEMORY_PROPOSAL_PAGE_SIZE >= proposals.length
                  }
                  onClick={() =>
                    jumpToIndex(pageStart + MEMORY_PROPOSAL_PAGE_SIZE)
                  }
                >
                  Next
                </button>
              </div>
            )}

            {canMutate && (
              <div className="oa-mi-end13">
                <button
                  type="button"
                  className="oa-mi-btn is-link"
                  disabled={lock}
                  onClick={() => setMode("dismiss")}
                >
                  Dismiss all
                </button>
              </div>
            )}
          </nav>

          {/* Right full-rule reader */}
          {current && (
            <div className="oa-mi-read13" data-memory-review-reader="">
              <div className="oa-mi-page13">
                <button
                  type="button"
                  className="oa-mi-btn"
                  disabled={lock || cursor === 0}
                  onClick={() => jumpToIndex(cursor - 1)}
                >
                  Previous
                </button>
                <small aria-live="polite">
                  Rule {cursor + 1} of {proposals.length}
                </small>
                <button
                  type="button"
                  className="oa-mi-btn"
                  disabled={lock || cursor >= proposals.length - 1}
                  onClick={() => jumpToIndex(cursor + 1)}
                >
                  Next
                </button>
              </div>

              {isEditingCurrent ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveEdit(current);
                  }}
                >
                  <label
                    className="oa-mi-field-label"
                    htmlFor="oa-mi-edit-title"
                  >
                    Title
                  </label>
                  <input
                    id="oa-mi-edit-title"
                    ref={titleInputRef}
                    className="oa-mi-input"
                    type="text"
                    maxLength={MEMORY_LIMITS.titleMax}
                    value={draftTitle}
                    onChange={(e) => setDraftTitle(e.target.value)}
                  />

                  <label
                    className="oa-mi-field-label"
                    htmlFor="oa-mi-edit-summary"
                  >
                    Summary
                  </label>
                  <input
                    id="oa-mi-edit-summary"
                    className="oa-mi-input"
                    type="text"
                    maxLength={MEMORY_LIMITS.summaryMax}
                    value={draftSummary}
                    onChange={(e) => setDraftSummary(e.target.value)}
                  />

                  <label
                    className="oa-mi-field-label"
                    htmlFor="oa-mi-edit-body"
                  >
                    Memory
                  </label>
                  <textarea
                    id="oa-mi-edit-body"
                    className="oa-mi-textarea"
                    value={draftBody}
                    onChange={(e) => setDraftBody(e.target.value)}
                  />

                  <label
                    className="oa-mi-field-label"
                    htmlFor="oa-mi-edit-scope"
                  >
                    Scope
                  </label>
                  <select
                    id="oa-mi-edit-scope"
                    className="oa-mi-select"
                    value={draftScope}
                    onChange={(e) =>
                      setDraftScope(
                        e.target.value === "project" ? "project" : "global",
                      )
                    }
                  >
                    <option value="global">Personal</option>
                    <option value="project">Project</option>
                  </select>

                  {draftScope === "project" && (
                    <>
                      <label
                        className="oa-mi-field-label"
                        htmlFor="oa-mi-edit-project"
                      >
                        Project key
                      </label>
                      <input
                        id="oa-mi-edit-project"
                        className="oa-mi-input"
                        type="text"
                        placeholder="host/owner/repo"
                        value={draftProject}
                        onChange={(e) => setDraftProject(e.target.value)}
                      />
                    </>
                  )}

                  <label className="oa-mi-edit-check">
                    <input
                      type="checkbox"
                      checked={draftAlways}
                      onChange={(e) => setDraftAlways(e.target.checked)}
                    />
                    Always on
                  </label>

                  {editError && (
                    <p role="alert" className="oa-mi-item-alert">
                      {editError}
                    </p>
                  )}

                  <div className="oa-mi-footer is-edit">
                    <button
                      type="button"
                      className="oa-mi-btn"
                      onClick={cancelEdit}
                      disabled={editMut.isPending}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="oa-mi-btn is-primary"
                      disabled={editMut.isPending}
                    >
                      {editMut.isPending ? "Saving..." : "Save edit"}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <h3 id="oa-mi-rule13" ref={ruleHeadingRef} tabIndex={-1}>
                    {current.title}
                  </h3>

                  <div className="oa-mi-scope">
                    <span className="oa-mi-tag">
                      {proposalScopeLabel(current)}
                    </span>
                    <span
                      className={`oa-mi-tag${current.cadence === "alwaysOn" ? " is-always" : ""}`}
                    >
                      {proposalCadenceLabel(current.cadence)}
                    </span>
                    {current.redactionCount > 0 && (
                      <span className="oa-mi-tag is-masked">
                        Masked ({current.redactionCount})
                      </span>
                    )}
                  </div>

                  {currentError && (
                    <p role="alert" className="oa-mi-item-alert">
                      {currentError.message}
                    </p>
                  )}

                  {canMutate && (
                    <label className="oa-mi-choose13">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(current.id)}
                        disabled={lock}
                        onChange={(e) =>
                          toggleSelect(current.id, e.target.checked)
                        }
                      />
                      Include in selection
                    </label>
                  )}

                  <div className="oa-mi-source13">
                    <History aria-hidden="true" />
                    <span>
                      {formatProposalSource(current)}
                      {editedIds.has(current.id) ? " · Edited" : ""}
                    </span>
                  </div>

                  <section
                    ref={fullRef}
                    className="oa-mi-full13"
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable rule reader must be keyboard-focusable (WCAG 2.1.1)
                    tabIndex={0}
                    aria-label="Full rule"
                    onScroll={updateScrollProgress}
                  >
                    {current.body}
                  </section>
                  {scrollLabel && (
                    <small className="oa-mi-progress13" aria-live="polite">
                      {scrollLabel}
                    </small>
                  )}

                  <details
                    className="oa-mi-evidence13"
                    open={evidenceOpen}
                    onToggle={(e) => setEvidenceOpen(e.currentTarget.open)}
                  >
                    <summary>Summary</summary>
                    <p>{current.summary}</p>
                    {(current.provenance.firstSeen ||
                      current.provenance.lastSeen) && (
                      <p
                        style={{ fontSize: 12, color: "var(--oa-text-muted)" }}
                      >
                        Seen{" "}
                        {[
                          current.provenance.firstSeen?.slice(0, 10),
                          current.provenance.lastSeen?.slice(0, 10),
                        ]
                          .filter((v, i, arr) => v && arr.indexOf(v) === i)
                          .join(" to ")}
                        .
                      </p>
                    )}
                    <p style={{ fontSize: 12, color: "var(--oa-text-muted)" }}>
                      Raw conversation transcripts are not stored on this
                      proposal. Only provenance counts and masked summary
                      details are retained.
                    </p>
                  </details>

                  {canMutate && (
                    <div className="oa-mi-footer">
                      <button
                        type="button"
                        className="oa-mi-btn"
                        disabled={lock}
                        onClick={() => openEdit(current)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="oa-mi-btn is-link"
                        disabled={lock}
                        onClick={() => void dismissOne(current.id)}
                      >
                        Dismiss
                      </button>
                      {currentError?.outcome === "similar_exists" ? (
                        <button
                          type="button"
                          className="oa-mi-btn is-push"
                          disabled={lock}
                          onClick={() => requestApprove([current.id], true)}
                        >
                          Save as new
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="oa-mi-btn is-push"
                          disabled={lock}
                          onClick={() => requestApprove([current.id])}
                        >
                          Import rule
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </article>
    </div>
  );
}
