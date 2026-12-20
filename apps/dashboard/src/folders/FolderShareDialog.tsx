import {
  type AccessChangePreview,
  type Folder,
  type ShareRole,
  ShareRoleSchema,
  shareRoleLabel,
} from "@oa/shared";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from "@oa/ui/shadcn";
import { Lock } from "lucide-react";
import { type FormEvent, useId, useState } from "react";
import { outsideSharingOff } from "../api/errorCopy";
import {
  isAccessChangePreview,
  useDeleteFolderShare,
  useFolderInheritedShares,
  useFolderShares,
  usePutFolderShare,
} from "../api/folders";
import { useFlag } from "../api/useFlag";
import { useMe } from "../auth/useMe";
import { Modal } from "../layout/Modal";
import { toast } from "../layout/toast";
import { UserAvatar } from "../layout/UserAvatar";
import { AppLink } from "../library/AppLink";
import { parseEmail } from "../viewer/panels/Share";
import { shareRoles } from "../viewer/panels/shareRoles";
import { AccessPreviewBox, folderPreviewError } from "./accessSummary";
import { MemoryLockedShare } from "./MemoryLockedShare";

type PendingShare = {
  email: string;
  role: ShareRole;
  preview: AccessChangePreview;
};

/**
 * Folder Share dialog (Gap 15):
 * - Direct shares: add / change role / remove, with widening AccessChangePreview + confirmToken.
 * - Inherited shares (?inherited=1): inline rows with lock icon, role as text, and "from <folder>".
 */
export function FolderShareDialog({
  folder,
  onClose,
}: {
  folder: Pick<Folder, "id" | "name"> & { kind?: Folder["kind"] };
  onClose: () => void;
}) {
  const emailId = useId();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<ShareRole>("editor");
  const [pending, setPending] = useState<PendingShare | null>(null);
  const [error, setError] = useState<{
    stale: boolean;
    message: string;
    /** Where to fix it, when the viewer can (outside sharing off, #4272). */
    link?: { label: string; to: string } | null;
  } | null>(null);
  const meState = useMe();
  const me = meState.status === "authed" ? meState.me : null;

  const foldersEnabled = useFlag("folders.enabled");
  const memoryEnabled = useFlag("memory.enabled");
  const memoryLocked = memoryEnabled && folder.kind === "sealed";
  const directQ = useFolderShares(folder.id, { enabled: !memoryLocked });
  const inheritedQ = useFolderInheritedShares(folder.id, {
    enabled: !memoryLocked,
  });
  const putShare = usePutFolderShare(folder.id);
  const delShare = useDeleteFolderShare(folder.id);
  const busy = putShare.isPending || delShare.isPending;

  const submitShare = async (
    targetEmail: string,
    targetRole: ShareRole,
    confirmToken?: string,
  ) => {
    setError(null);
    try {
      const res = await putShare.mutateAsync({
        email: targetEmail,
        role: targetRole,
        ...(confirmToken ? { confirmToken } : {}),
      });
      if (isAccessChangePreview(res)) {
        setPending({ email: targetEmail, role: targetRole, preview: res });
        return;
      }
      setPending(null);
      setEmail("");
      toast({ title: `Shared with ${res.email}.`, tone: "success" });
    } catch (err) {
      const off = outsideSharingOff(err, me);
      if (off) {
        setError({ stale: false, message: off.text, link: off.link });
        return;
      }
      const info = folderPreviewError(err);
      setError({ stale: info.stale, message: info.message });
    }
  };

  const onAddSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseEmail(email);
    if (!parsed) {
      setError({ stale: false, message: "Enter a valid email address." });
      return;
    }
    void submitShare(parsed, role);
  };

  const onRemove = async (targetEmail: string) => {
    setError(null);
    try {
      await delShare.mutateAsync(targetEmail);
      toast({ title: `Removed ${targetEmail}.`, tone: "success" });
    } catch (err) {
      const info = folderPreviewError(err);
      setError({ stale: false, message: info.message });
    }
  };

  const directRows = foldersEnabled ? (directQ.data ?? []) : [];
  const inheritedRows = foldersEnabled
    ? (inheritedQ.data?.pages.flatMap((p) => p.inherited) ?? [])
    : [];
  const loadError =
    directQ.isError || (inheritedQ.isError && !inheritedQ.isFetchNextPageError);
  if (!foldersEnabled) return null;

  if (memoryLocked) {
    return (
      <Modal
        onClose={onClose}
        title={`Share "${folder.name}"`}
        sheetOnPhone
        footer={
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Done
          </Button>
        }
      >
        <div className="p-1">
          <MemoryLockedShare flat variant="folder" />
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      onClose={onClose}
      title={`Share "${folder.name}"`}
      sheetOnPhone
      stickyFooter
      footer={
        pending ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setPending(null);
                setError(null);
              }}
            >
              Back
            </Button>
            {error?.stale ? (
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void submitShare(pending.email, pending.role)}
              >
                Refresh preview
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={busy || !pending.preview.confirmToken}
                aria-busy={busy}
                onClick={() =>
                  void submitShare(
                    pending.email,
                    pending.role,
                    pending.preview.confirmToken ?? undefined,
                  )
                }
              >
                {busy ? "Sharing…" : "Confirm share"}
              </Button>
            )}
          </>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Done
          </Button>
        )
      }
    >
      <div className="grid gap-[var(--oa-space-4)] p-1">
        {pending ? (
          <div className="grid gap-[var(--oa-space-3)]">
            <p className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-text-2)]">
              Give <strong>{pending.email}</strong>{" "}
              <strong>{shareRoleLabel(pending.role)}</strong> access to{" "}
              <strong>{folder.name}</strong> and its contents?
            </p>
            <AccessPreviewBox preview={pending.preview} />
          </div>
        ) : (
          <>
            <form
              onSubmit={onAddSubmit}
              className="flex flex-wrap items-center gap-[var(--oa-space-2)]"
            >
              <label htmlFor={emailId} className="sr-only">
                Email address
              </label>
              <Input
                id={emailId}
                type="email"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError(null);
                }}
                className="min-w-[160px] flex-1"
              />
              <Select
                value={role}
                onValueChange={(v) => setRole(ShareRoleSchema.parse(v))}
              >
                <SelectTrigger
                  aria-label="Role"
                  size="sm"
                  className="w-[120px] flex-none text-[length:var(--oa-text-sm)]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {shareRoles.map((r) => (
                    <SelectItem
                      key={r}
                      value={r}
                      className="text-[length:var(--oa-text-sm)]"
                    >
                      {shareRoleLabel(r)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button type="submit" size="sm" disabled={busy || !email.trim()}>
                Share
              </Button>
            </form>

            <section className="grid gap-[var(--oa-space-2)]">
              <h3 className="m-0 text-[length:var(--oa-text-sm)] font-semibold">
                People with access
              </h3>
              {directQ.isPending || inheritedQ.isPending ? (
                <div className="grid gap-2">
                  <Skeleton className="h-8" />
                  <Skeleton className="h-8" />
                </div>
              ) : loadError ? (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-md border border-[var(--oa-danger)]/30 bg-[var(--oa-danger)]/5 p-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
                >
                  <span>Could not load who has access to this folder.</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      if (directQ.isError) void directQ.refetch();
                      if (inheritedQ.isFetchNextPageError)
                        void inheritedQ.fetchNextPage();
                      else if (inheritedQ.isError) void inheritedQ.refetch();
                    }}
                  >
                    Retry
                  </Button>
                </div>
              ) : directRows.length === 0 && inheritedRows.length === 0 ? (
                <p className="m-0 text-[length:var(--oa-text-sm)] text-muted-foreground">
                  Only people who already have access can open this folder.
                </p>
              ) : (
                <>
                  <ul className="m-0 flex list-none flex-col gap-[var(--oa-space-2)] p-0">
                    {directRows.map((s) => (
                      <li
                        key={`direct:${s.email}`}
                        className="flex items-center gap-[var(--oa-space-2)]"
                      >
                        <UserAvatar name={null} email={s.email} />
                        <span
                          className="min-w-0 flex-1 truncate text-[length:var(--oa-text-sm)]"
                          title={s.email}
                        >
                          {s.email}
                        </span>
                        <Select
                          value={s.role}
                          disabled={busy}
                          onValueChange={(v) => {
                            if (v === "remove") void onRemove(s.email);
                            else
                              void submitShare(
                                s.email,
                                ShareRoleSchema.parse(v),
                              );
                          }}
                        >
                          <SelectTrigger
                            aria-label={`Role for ${s.email}`}
                            size="sm"
                            className="w-[130px] flex-none text-[length:var(--oa-text-sm)]"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent position="popper">
                            {shareRoles.map((r) => (
                              <SelectItem
                                key={r}
                                value={r}
                                className="text-[length:var(--oa-text-sm)]"
                              >
                                {shareRoleLabel(r)}
                              </SelectItem>
                            ))}
                            <SelectSeparator />
                            <SelectItem
                              value="remove"
                              className="text-[length:var(--oa-text-sm)]"
                            >
                              Remove access
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </li>
                    ))}

                    {inheritedRows.map((s) => (
                      <li
                        key={`inh:${s.email}:${s.from?.id ?? "hidden"}:${s.role}:${s.createdAt}`}
                        data-inherited-share=""
                        className="flex items-center gap-[var(--oa-space-2)] text-[length:var(--oa-text-sm)]"
                      >
                        <UserAvatar name={null} email={s.email} />
                        <div className="min-w-0 flex-1">
                          <span className="block truncate" title={s.email}>
                            {s.email}
                          </span>
                          <span className="block truncate text-[length:var(--oa-text-xs)] text-muted-foreground">
                            {s.from
                              ? `from ${s.from.name}`
                              : "Inherited access"}
                          </span>
                        </div>
                        <span className="inline-flex flex-none items-center gap-1 text-muted-foreground">
                          <Lock className="size-3.5" aria-hidden="true" />
                          <span>{shareRoleLabel(s.role)}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  {inheritedQ.hasNextPage && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="justify-self-start"
                      disabled={inheritedQ.isFetchingNextPage}
                      onClick={() => void inheritedQ.fetchNextPage()}
                    >
                      {inheritedQ.isFetchingNextPage
                        ? "Loading…"
                        : "Load more inherited access"}
                    </Button>
                  )}
                  {inheritedQ.isFetchNextPageError && (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-md border border-[var(--oa-danger)]/30 bg-[var(--oa-danger)]/5 p-2 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
                    >
                      <span>Could not load more inherited access.</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => void inheritedQ.fetchNextPage()}
                      >
                        Retry
                      </Button>
                    </div>
                  )}
                </>
              )}
            </section>
          </>
        )}

        {error && (
          <p
            role="alert"
            className="m-0 text-[length:var(--oa-text-sm)] text-[var(--oa-danger)]"
          >
            {error.message}
            {error.link && (
              <>
                {" "}
                <AppLink
                  href={error.link.to}
                  className="underline"
                  onClick={(e) => {
                    // A plain click navigates in place, so close the dialog:
                    // opened from the Library or sidebar tree it would stay
                    // up over Settings. A new-tab click leaves it open.
                    if (
                      !e.defaultPrevented &&
                      e.button === 0 &&
                      !e.metaKey &&
                      !e.ctrlKey &&
                      !e.shiftKey &&
                      !e.altKey
                    )
                      onClose();
                  }}
                >
                  {error.link.label}
                </AppLink>
              </>
            )}
          </p>
        )}
      </div>
    </Modal>
  );
}
