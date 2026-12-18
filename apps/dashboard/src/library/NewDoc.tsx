import { type Me, PublishResultSchema, R } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { api } from "../api/client";
import { useFlag } from "../api/useFlag";
import { isSoloPaused } from "../auth/permissions";
import { useMe } from "../auth/useMe";
import { toast } from "../layout/toast";
import { useUploadSpace } from "../spaces/SpacePicker";
import { markFresh, NEW_DOC_TOAST } from "../viewer/doc/fresh";

/** Where "See hosted plans" goes. */
const HOSTED_URL = "https://open-artifacts.com";
/** Compatibility link for older servers that report needs_paid. */
const UPDATE_URL = "https://open-artifacts.com/llms.txt";

/** Guests, restricted/capped/read-only members, and unpaid Solo users cannot create artifacts. */
export function canMeCreate(me: Me | null | undefined): boolean {
  return (
    me != null &&
    me.user.role !== "guest" &&
    (me.auth?.cap ?? null) === null &&
    me.auth?.readOnly !== true &&
    !isSoloPaused(me)
  );
}

/** Guests and restricted (capped/read-only) members can't create anywhere, nor can anyone on an unpaid Solo. */
export function useCanCreate(): boolean {
  const me = useMe();
  return me.status === "authed" && canMeCreate(me.me);
}

/**
 * Whether this client may open Docs creation (#4843):
 * - Hosted installs and Workers Paid self-hosts keep GA Docs creation even when
 *   `docs.enabled` is off.
 * - Workers Free self-hosts require `docs.enabled`.
 */
export function canCreateDocsFor(
  me: Me | null | undefined,
  docsRollout: boolean,
): boolean {
  return (
    docsRollout || me?.instance.hosted === true || me?.instance.plan === "paid"
  );
}

export function useDocsCreationAllowed(): boolean {
  const me = useMe();
  const rollout = useFlag("docs.enabled");
  return canCreateDocsFor(me.status === "authed" ? me.me : null, rollout);
}

/**
 * New doc beside the "doc is full" message: only where the Library would offer
 * it (docs on, the caller may create), in the doc's own space. A component of
 * its own so its hosted reads run only when the viewer renders it: the Shell
 * mounts it for a signed-in viewer of a full doc, never for anyone else.
 */
export function FullDocNewDoc({ spaceOf }: { spaceOf: string | undefined }) {
  const me = useMe();
  const canCreate = useCanCreate();
  const docsAllowed = useDocsCreationAllowed();
  const space = useUploadSpace(spaceOf);
  if (
    !docsAllowed ||
    !canCreate ||
    me.status !== "authed" ||
    me.me.instance.docs !== "on"
  )
    return null;
  return (
    <NewDocButton
      docs="on"
      size="sm"
      variant="outline"
      spaceId={space}
      onGate={() => {}}
    />
  );
}

const PlusIcon = () => (
  <svg
    viewBox="0 0 16 16"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    aria-hidden="true"
  >
    <path d="M8 3v10M3 8h10" />
  </svg>
);

/**
 * The Library's New doc button (#1100). On: creates a blank doc and opens it.
 * Legacy needs_paid response (an older server): the button stays, and pressing it
 * brings the note into view.
 */
export function NewDocButton({
  docs,
  spaceId,
  folderId,
  onGate,
  size,
  variant,
  compact = false,
}: {
  docs: "on" | "needs_paid";
  spaceId?: string;
  folderId?: string;
  onGate: () => void;
  size?: "sm";
  variant?: "outline";
  /** #4163: compact primary button matching Library header v2 (`+ New doc` / mobile `+ New`). */
  compact?: boolean;
}) {
  const docsAllowed = useDocsCreationAllowed();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const create = async () => {
    if (docs === "needs_paid") {
      onGate();
      toast({
        title: "New doc is off on this instance. The note says why.",
        tone: "warning",
      });
      return;
    }
    setBusy(true);
    try {
      const made = await api.send(
        "POST",
        R.artifacts,
        {
          format: "doc",
          title: "Untitled",
          content: "",
          ...(spaceId ? { spaceId } : {}),
          ...(folderId ? { folderId } : {}),
        },
        PublishResultSchema,
      );
      void qc.invalidateQueries({ queryKey: ["artifacts"] });
      if (folderId) void qc.invalidateQueries({ queryKey: ["folders"] });
      markFresh(made.id);
      await navigate({ to: `/a/${made.id}` } as never);
      toast({
        title: "Type a title, then press Enter to start writing.",
        tone: "neutral",
        id: NEW_DOC_TOAST,
      });
    } catch (e) {
      toast({
        title: "Couldn't create the doc.",
        description: e instanceof Error ? e.message : undefined,
        tone: "danger",
      });
    } finally {
      setBusy(false);
    }
  };
  if (!docsAllowed && docs !== "needs_paid") return null;
  if (compact) {
    return (
      <button
        type="button"
        disabled={busy}
        aria-disabled={docs === "needs_paid" ? true : undefined}
        className="libv2-btn libv2-btn-primary libv2-btn-mob-xs"
        onClick={() => void create()}
      >
        <PlusIcon />
        <span className="libv2-mob-hide">New doc</span>
        <span className="libv2-mob-only">New</span>
      </button>
    );
  }
  return (
    <Button
      size={size}
      variant={variant}
      disabled={busy}
      // Off, but still pressable: it brings the note into view.
      aria-disabled={docs === "needs_paid" ? true : undefined}
      className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
      onClick={() => void create()}
    >
      <PlusIcon />
      New doc
    </Button>
  );
}

/** Heading shared by the inline DocsGate note and its modal fallback. */
export const DOCS_GATE_TITLE = "Update this instance to enable Docs";

/** Body and links shared by the inline DocsGate note and its modal fallback. */
export function DocsGateBody() {
  return (
    <>
      <p className="mb-[8px] text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
        Docs work on Free and Paid plans. This instance is running an older
        version; ask its owner to update Open Artifacts.
      </p>
      <p className="mb-[8px] text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
        Everything else works as before: pages, files, comments and what your
        agents publish.
      </p>
      <div className="flex flex-wrap gap-[var(--oa-space-2)]">
        <Button asChild size="sm">
          <a href={UPDATE_URL} target="_blank" rel="noopener noreferrer">
            How to update this instance
          </a>
        </Button>
        <Button asChild size="sm" variant="outline">
          <a href={HOSTED_URL} target="_blank" rel="noopener noreferrer">
            See hosted plans
          </a>
        </Button>
      </div>
    </>
  );
}

/** Compatibility note for an older server reporting needs_paid. */
export function DocsGate({
  gateRef,
}: {
  gateRef: React.RefObject<HTMLElement | null>;
}) {
  return (
    <section
      ref={gateRef}
      tabIndex={-1}
      aria-labelledby="docs-gate-title"
      className="max-w-[640px] rounded-lg border border-border border-l-[3px] border-l-[var(--oa-warning)] bg-card p-[var(--oa-space-3)] outline-none focus-visible:outline-2 focus-visible:outline-[var(--oa-focus)]"
    >
      <h2
        id="docs-gate-title"
        className="mb-[4px] text-[length:var(--oa-text-md)] font-semibold"
      >
        {DOCS_GATE_TITLE}
      </h2>
      <DocsGateBody />
    </section>
  );
}

/** The gate's ref and a "show it" callback. */
export function useGate() {
  const ref = useRef<HTMLElement | null>(null);
  return {
    ref,
    show: () => {
      ref.current?.scrollIntoView({ block: "nearest" });
      ref.current?.focus();
    },
  };
}
