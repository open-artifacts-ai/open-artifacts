import type { LibraryThread } from "@oa/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import {
  eraseThread,
  libraryThreadQk,
  libraryThreadScopeQk,
  useLibraryThread,
  useLibraryThreadEligible,
} from "../api/libraryThread";
import {
  clearAllLibraryThreadCaches,
  libraryThreadCacheScope,
} from "../api/libraryThreadCache";
import { useMePassiveQuery } from "../api/useFlag";
import { ConfirmDialog } from "../settings/ConfirmDialog";
import "./assistantThreadErase.css";

const TOAST_MS = 4_000;

/** #5948 (7np4xorrZUzXG41W v1): the one place the conversation can be erased. */
export function AssistantThreadErase() {
  const qc = useQueryClient();
  const me = useMePassiveQuery().data;
  const scope = libraryThreadCacheScope(me);
  const eligible = useLibraryThreadEligible();
  const thread = useLibraryThread(eligible);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [erased, setErased] = useState(false);
  const [toast, setToast] = useState(false);
  const empty = erased || thread.data?.empty === true;

  useEffect(() => {
    if (!erased) return;
    const t = setTimeout(() => setToast(false), TOAST_MS);
    return () => clearTimeout(t);
  }, [erased]);

  const erase = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await eraseThread();
      await qc.cancelQueries({ queryKey: libraryThreadQk });
      clearAllLibraryThreadCaches();
      // Reconcile the cached thread immediately so navigating to Library starts empty.
      qc.setQueryData<LibraryThread>(libraryThreadScopeQk(scope?.key ?? null), {
        status: "idle",
        entries: [],
        hasEarlier: false,
        summarized: false,
        draft: null,
        steps: [],
        pending: [],
        unread: false,
        empty: true,
      });
      void qc.invalidateQueries({ queryKey: libraryThreadQk });
      setOpen(false);
      setErased(true);
      setToast(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="oa-erase">
      <div>
        <b>Your Library conversation</b>
        <p>
          {empty
            ? "Nothing to erase."
            : "One lasting conversation with @Assistant, across your spaces."}
        </p>
      </div>
      <button
        type="button"
        className="oa-erase-btn inline-flex items-center justify-center h-8 px-3 rounded-md border border-input bg-background text-destructive font-medium text-[length:var(--oa-text-sm)]"
        disabled={empty || thread.isPending || thread.isPlaceholderData}
        onClick={() => {
          setFailed(false);
          setOpen(true);
        }}
      >
        Erase history…
      </button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Erase your @Assistant history?"
        confirm={failed ? "Try again" : "Erase history"}
        pending="Erasing…"
        busy={busy}
        danger
        onConfirm={() => void erase()}
        body={
          <>
            <p className="m-0">
              Your messages, their summary and unsaved drafts are erased, for
              every space. Anything it is working on stops.
            </p>
            <p className="m-0">
              Pages you made and your Memory stay. This can’t be undone.
            </p>
            {failed && (
              <p className="m-0 text-destructive" role="alert">
                Couldn’t erase. Nothing was removed.
              </p>
            )}
          </>
        }
      />
      {toast && (
        <div className="oa-toast" role="status">
          <Check aria-hidden="true" />
          <span>History erased</span>
        </div>
      )}
    </div>
  );
}
