import { type ArtifactSummary, isValidSlug, slugPath } from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { Check, Copy, Pencil } from "lucide-react";
import { useCallback, useId, useRef, useState } from "react";
import { ApiClientError } from "../../api/client";
import { usePatchArtifact } from "../../api/queries";
import { useCan } from "../../auth/permissions";
import { useMe } from "../../auth/useMe";
import { toast } from "../../layout/toast";
import { AppLink } from "../../library/AppLink";
import "./readableLink.css";

const MUTED = "text-muted-foreground";
const MONO = "font-mono text-[11.5px]";

export function ReadableLink({ artifact }: { artifact: ArtifactSummary }) {
  const can = useCan(artifact);
  const state = useMe();
  const me = state.status === "authed" ? state.me : null;
  const isOwner = me?.user.id === artifact.owner.id;
  const handle =
    artifact.owner.handle ?? (isOwner ? me?.user.handle : null) ?? null;
  const slug = artifact.slug;
  const patch = usePatchArtifact(artifact.id);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const fullSlugUrl =
    slug && handle ? `${location.origin}${slugPath(handle, slug)}` : null;

  const copy = useCallback(() => {
    if (!fullSlugUrl) return;
    navigator.clipboard.writeText(fullSlugUrl).then(
      () => {
        setCopied(true);
        clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1400);
      },
      () => toast({ title: "Couldn't copy", tone: "danger" }),
    );
  }, [fullSlugUrl]);

  const startEdit = () => {
    setDraft(slug ?? "");
    setError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    setEditing(false);
    setError(null);
  };

  const saveSlug = () => {
    const val = draft.trim().toLowerCase();
    if (!isValidSlug(val)) {
      setError(
        "Use lowercase letters, numbers and single hyphens (up to 64 characters).",
      );
      return;
    }
    if (val === slug) {
      setEditing(false);
      return;
    }
    patch.mutate(
      { slug: val },
      {
        onSuccess: () => {
          setEditing(false);
          setError(null);
        },
        onError: (e) => {
          if (
            e instanceof ApiClientError &&
            e.code === "conflict" &&
            (e.details as { reason?: string })?.reason === "slug_taken"
          ) {
            setError(
              "That link is already used by another artifact. Choose another name.",
            );
          } else {
            setError(e instanceof ApiClientError ? e.message : "Couldn't save");
          }
        },
      },
    );
  };

  if (!handle) {
    return (
      <div className="flex flex-col gap-[7px] rounded-[8px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] p-[10px_11px]">
        <span className="text-[12px] font-semibold text-muted-foreground">
          Readable link
        </span>
        <div className="rounded-[7px] border border-[var(--oa-divider)] bg-[var(--oa-surface)] px-[9px] py-[7px] text-[12px] text-[var(--oa-text-2)]">
          {isOwner ? (
            <>
              Set a handle in{" "}
              <AppLink href="/settings/profile" className="underline">
                Settings &gt; Profile
              </AppLink>{" "}
              to enable readable <code className={MONO}>/@handle/slug</code>{" "}
              links.
            </>
          ) : (
            <>
              The owner hasn&apos;t set a handle yet. Readable{" "}
              <code className={MONO}>/@handle/slug</code> links appear once they
              do.
            </>
          )}
        </div>
      </div>
    );
  }

  if (editing) {
    return (
      <div className="flex flex-col gap-[7px] rounded-[8px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] p-[10px_11px]">
        <span className="text-[12px] font-semibold text-muted-foreground">
          Readable link
        </span>
        <div
          className={`grid h-[36px] grid-cols-[auto_minmax(0,1fr)] grid-rows-1 items-center overflow-clip rounded-[7px] border bg-[var(--oa-surface)] focus-within:outline-2 focus-within:-outline-offset-1 ${error ? "border-[var(--oa-danger)] focus-within:outline-[var(--oa-danger)]" : "border-[var(--oa-border)] focus-within:outline-[var(--oa-accent)]"}`}
        >
          <span
            className={`flex h-full items-center whitespace-nowrap border-r border-[var(--oa-divider)] bg-[var(--oa-sunken)] px-[7px] ${MONO} text-muted-foreground`}
          >
            /@{handle}/
          </span>
          <input
            // biome-ignore lint/a11y/noAutofocus: Edit moves focus to the slug.
            autoFocus
            className={`oa-readable-slug h-full w-full min-w-0 rounded-none border-0 bg-transparent px-[7px] ${MONO} outline-none`}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveSlug();
              if (e.key === "Escape") cancelEdit();
            }}
            aria-label="Readable link slug"
            aria-invalid={!!error}
            aria-describedby={error ? errorId : undefined}
          />
        </div>
        {error && (
          <div
            id={errorId}
            className="rounded-[6px] bg-[var(--oa-danger-soft)] px-[8px] py-[5px] text-[11.5px] text-[var(--oa-danger)]"
          >
            {error}
          </div>
        )}
        <div className="flex justify-end gap-[6px]">
          <Button
            variant="outline"
            size="sm"
            className="h-[24px] px-[8px] text-[11.5px]"
            onClick={cancelEdit}
            disabled={patch.isPending}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            className="h-[24px] px-[8px] text-[11.5px]"
            onClick={saveSlug}
            disabled={patch.isPending}
            aria-busy={patch.isPending || undefined}
          >
            Save
          </Button>
        </div>
        <p className={`m-0 text-[11.5px] ${MUTED}`}>
          Old links redirect automatically.
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-[7px] rounded-[8px] border border-[var(--oa-divider)] bg-[var(--oa-surface-2)] p-[10px_11px]">
      <span className="text-[12px] font-semibold text-muted-foreground">
        Readable link
      </span>
      <div className="flex items-center gap-[6px] rounded-[7px] border border-[var(--oa-border)] bg-[var(--oa-surface)] px-[7px] py-[5px]">
        <span
          className={`min-w-0 flex-1 truncate ${MONO}`}
          title={slug ? `/@${handle}/${slug}` : undefined}
        >
          <span className="text-muted-foreground">/@{handle}/</span>
          {slug ?? ""}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className={`h-[24px] flex-none gap-[4px] px-[8px] text-[11.5px] font-medium ${copied ? "bg-[var(--oa-success-soft)] text-[var(--oa-success-fg)]" : ""}`}
          onClick={copy}
          disabled={!fullSlugUrl}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? "Copied" : "Copy"}
        </Button>
        {can.edit && (
          <Button
            variant="ghost"
            size="sm"
            className="h-[24px] flex-none gap-[4px] px-[8px] text-[11.5px] font-medium"
            onClick={startEdit}
          >
            <Pencil className="size-3" />
            Edit
          </Button>
        )}
      </div>
      <p className={`m-0 text-[11.5px] ${MUTED}`}>
        Works alongside the permanent <code className={MONO}>/a/:id</code> link.
        Access follows General access above.
      </p>
    </div>
  );
}
