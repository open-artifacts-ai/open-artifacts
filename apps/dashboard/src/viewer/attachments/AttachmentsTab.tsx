import type { ArtifactSummary, AttachmentItem, Format } from "@oa/shared";
import { viewerPath } from "@oa/shared";
import { FormatIcon } from "@oa/ui";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
} from "@oa/ui/shadcn";
import {
  ExternalLink,
  File,
  Link as LinkIcon,
  Paperclip,
  Plus,
  Search,
  Upload,
  X,
} from "lucide-react";
import { type ChangeEvent, type DragEvent, useRef, useState } from "react";
import { ApiClientError } from "../../api/client";
import { useSearch } from "../../api/queries";
import { useCan } from "../../auth/permissions";
import { toast } from "../../layout/toast";
import { AppLink } from "../../library/AppLink";
import { TXT } from "../ui";
import {
  useAttachArtifact,
  useAttachments,
  useDetachArtifact,
  useUploadAttachment,
} from "./useAttachments";

function formatLabel(format: Format): string {
  const labels: Partial<Record<Format, string>> = {
    html: "HTML",
    doc: "Doc",
    slides: "Slides",
    design: "Design",
    code: "Code",
    image: "Image",
  };
  return labels[format] ?? format.toUpperCase();
}

function AttachmentRow({
  item,
  flat,
  parentId,
  canEdit,
}: {
  item: AttachmentItem;
  flat: boolean;
  parentId: string;
  canEdit: boolean;
}) {
  const detach = useDetachArtifact(parentId);
  const [confirmOpen, setConfirmOpen] = useState(false);

  if (!item.accessible) {
    return (
      <div
        data-attachment-row=""
        className="rounded-lg border border-border bg-secondary/50 px-3 py-2.5"
      >
        <span className={`text-muted-foreground ${TXT}`}>
          Restricted attachment
        </span>
        {item.label && (
          <span className={`block text-muted-foreground ${TXT} mt-0.5`}>
            {item.label}
          </span>
        )}
      </div>
    );
  }

  return (
    <>
      {flat ? (
        <div data-attachment-row="" className="att-item">
          <span className="att-ico">
            {item.attachmentOnly ? <File size={15} /> : <LinkIcon size={15} />}
          </span>
          <AppLink
            href={viewerPath(item.artifactId)}
            data-attachment-title=""
            className="att-info"
          >
            <div className="att-name">{item.title}</div>
            <div className="att-sub">
              {formatLabel(item.format)} ·{" "}
              {item.attachmentOnly ? "Uploaded here" : "Linked artifact"}
              {item.label && ` · ${item.label}`}
            </div>
          </AppLink>
          <a
            className="vbtn icon"
            href={viewerPath(item.artifactId)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${item.title}`}
            title="Open"
          >
            <ExternalLink size={13} />
          </a>
          {canEdit && (
            <button
              type="button"
              className="vbtn icon"
              data-detach-btn=""
              title="Detach"
              aria-label={`Detach ${item.title}`}
              onClick={() => setConfirmOpen(true)}
            >
              <X size={13} />
            </button>
          )}
        </div>
      ) : (
        <div
          data-attachment-row=""
          className="group rounded-lg border border-border bg-secondary/50 p-2.5 hover:border-border-strong"
        >
          <div className="flex items-start gap-2.5">
            <span className="flex size-[30px] flex-none items-center justify-center rounded-[7px] bg-[var(--oa-accent-soft)] text-[9.5px] font-bold text-[var(--oa-accent-fg)]">
              <FormatIcon format={item.format} size={16} decorative />
            </span>
            <div className="min-w-0 flex-1">
              <AppLink
                href={viewerPath(item.artifactId)}
                data-attachment-title=""
                className="block truncate text-[12.5px] font-semibold text-foreground hover:underline"
              >
                {item.title}
              </AppLink>
              <span className="block text-[11px] text-muted-foreground">
                {formatLabel(item.format)}
                {item.attachmentOnly
                  ? " · Uploaded here"
                  : " · Linked artifact"}
              </span>
              {item.label && (
                <span className="mt-0.5 block text-[11.5px] text-muted-foreground/80">
                  {item.label}
                </span>
              )}
            </div>
          </div>
          <div className="mt-1.5 flex items-center justify-between border-t border-border pt-1.5">
            <span
              data-attachment-status=""
              className={`rounded-full border px-1.5 py-px text-[10.5px] font-semibold ${
                item.attachmentOnly
                  ? "border-border bg-background text-muted-foreground"
                  : "border-transparent bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]"
              }`}
            >
              {item.attachmentOnly ? "Hidden from Library" : "In Library"}
            </span>
            <div className="flex gap-1">
              {canEdit && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-[25px] px-2 text-[11.5px] text-muted-foreground"
                  data-detach-btn=""
                  onClick={() => setConfirmOpen(true)}
                >
                  Detach
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Detach "{item.title}"?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the link between this page and the attachment. The
              attachment itself is not deleted and can be re-attached later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-confirm-detach=""
              onClick={() =>
                detach.mutate(item.artifactId, {
                  onSuccess: () =>
                    toast({ title: "Attachment detached", tone: "success" }),
                  onError: (e) =>
                    toast({
                      title:
                        e instanceof ApiClientError
                          ? e.message
                          : "Couldn't detach",
                      tone: "danger",
                    }),
                })
              }
            >
              Detach
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function AttachExistingPicker({
  parentId,
  attachedIds,
  onClose,
}: {
  parentId: string;
  attachedIds: Set<string>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const attach = useAttachArtifact(parentId);
  const search = useSearch({ q: query, limit: 10 });
  const results = (search.data?.items ?? []).filter(
    (a) => a.id !== parentId && !attachedIds.has(a.id),
  );

  return (
    <div
      data-attach-picker=""
      className="rounded-[9px] border border-border bg-background p-2.5"
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-semibold">Attach an existing page</span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div className="relative">
        <Search className="absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
        <Input
          data-attach-search=""
          placeholder="Search your pages..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="h-[30px] pl-8 text-[12.5px]"
          autoFocus
        />
      </div>
      {query.length > 0 && (
        <div className="mt-2 flex flex-col gap-1.5">
          {results.length === 0 && !search.isLoading && (
            <span className="py-2 text-center text-xs text-muted-foreground">
              No results
            </span>
          )}
          {results.map((a) => (
            <div
              key={a.id}
              data-pick-item=""
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-secondary/50 p-2"
            >
              <div className="min-w-0 flex-1">
                <span className="block truncate text-xs font-semibold">
                  {a.title}
                </span>
                <span className="text-[11px] text-muted-foreground">
                  {formatLabel(a.format)}
                </span>
              </div>
              <Button
                data-attach-btn=""
                size="sm"
                className="h-[25px] px-2 text-[11.5px]"
                disabled={attach.isPending}
                onClick={() =>
                  attach.mutate(
                    { artifactId: a.id },
                    {
                      onSuccess: () => {
                        toast({
                          title: `Attached "${a.title}"`,
                          tone: "success",
                        });
                        onClose();
                      },
                      onError: (e) =>
                        toast({
                          title:
                            e instanceof ApiClientError
                              ? e.message
                              : "Couldn't attach",
                          tone: "danger",
                        }),
                    },
                  )
                }
              >
                Attach
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function AttachmentsTab({
  artifact,
  flat = false,
}: {
  artifact: ArtifactSummary;
  flat?: boolean;
}) {
  const [attaching, setAttaching] = useState(false);
  const can = useCan(artifact);
  const attachments = useAttachments(artifact.id);
  const upload = useUploadAttachment(artifact.id);
  const items = attachments.data?.items ?? [];
  const [showPicker, setShowPicker] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachedIds = new Set(items.map((i) => i.artifactId));

  const uploadFile = (file: File) => {
    upload.mutate(file, {
      onSuccess: () =>
        toast({ title: `Attached "${file.name}"`, tone: "success" }),
      onError: (e: unknown) =>
        toast({
          title:
            e instanceof ApiClientError || e instanceof Error
              ? e.message
              : "Couldn't upload attachment",
          tone: "danger",
        }),
    });
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) uploadFile(file);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!can.edit) return;
    e.preventDefault();
    setDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
    if (!can.edit) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file);
  };

  const attach = can.edit && (
    <button
      type="button"
      className={items.length ? "btn-sm" : "btn-sm pri"}
      aria-expanded={attaching}
      onClick={() => setAttaching(!attaching)}
    >
      <Plus size={13} />
      {items.length ? "Attach" : "Attach file or page"}
    </button>
  );
  return (
    <div
      data-attachments-tab=""
      className={
        flat ? "flex flex-col gap-[11px]" : "flex flex-col gap-3 px-4 pt-2 pb-4"
      }
    >
      {flat &&
        (attachments.isError ? (
          <p role="alert">
            Couldn't load files.{" "}
            <button type="button" onClick={() => void attachments.refetch()}>
              Retry
            </button>
          </p>
        ) : attachments.isLoading ? (
          <p aria-busy="true">Loading files…</p>
        ) : items.length ? (
          <div className="flex items-center justify-between gap-2 text-[12px] text-muted-foreground">
            <span>
              {items.length} attached
              {items.every((i) => i.accessible && i.attachmentOnly) &&
                " · inherits page access"}
            </span>
            {attach}
          </div>
        ) : (
          <div
            data-attachments-empty=""
            className="flex flex-col items-center gap-2 rounded-[10px] border border-dashed border-border bg-[var(--oa-surface-2)] px-3.5 py-6 text-center"
          >
            <Paperclip size={20} className="text-muted-foreground" />
            <strong className="text-[13.5px]">No attachments yet</strong>
            <p className="m-0 text-[12px] text-muted-foreground">
              {can.edit
                ? "Attach supporting PDFs, spreadsheets, or other Open Artifacts pages so readers can find them in one click."
                : "This page has no attachments."}
            </p>
            {attach}
          </div>
        ))}
      {can.edit && (!flat || attaching) && (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-[30px] text-xs"
              data-upload-btn=""
              disabled={upload.isPending}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="mr-1.5 size-3.5" />
              {upload.isPending ? "Uploading…" : "Upload file"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-[30px] text-xs"
              data-link-existing-btn=""
              onClick={() => setShowPicker(!showPicker)}
            >
              <LinkIcon className="mr-1.5 size-3.5" />
              Link existing
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              data-upload-input=""
              className="hidden"
              onChange={handleFileChange}
            />
          </div>
          <section
            aria-label="Drop file to attach"
            data-attachment-drop-cue=""
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`rounded-lg border border-dashed px-2.5 py-2 text-center text-[11.5px] transition-colors ${
              dragOver
                ? "border-[var(--oa-accent)] bg-[var(--oa-accent-soft)] text-[var(--oa-accent-fg)]"
                : "border-border bg-secondary/40 text-muted-foreground"
            }`}
          >
            {upload.isPending
              ? "Uploading attachment…"
              : "Drop a file here to upload & attach"}
          </section>
        </>
      )}

      {showPicker && can.edit && (!flat || attaching) && (
        <AttachExistingPicker
          parentId={artifact.id}
          attachedIds={attachedIds}
          onClose={() => setShowPicker(false)}
        />
      )}

      {!flat && items.length === 0 && !attachments.isLoading && (
        <div
          data-attachments-empty=""
          className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center"
        >
          <Paperclip className="size-6 text-muted-foreground" />
          <div>
            <p className="text-sm font-medium text-foreground">
              No attachments yet
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {can.edit
                ? "Upload files or link existing pages to this document."
                : "This page has no attachments."}
            </p>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div data-attachment-list="" className="flex flex-col gap-2">
          {items.map((item) => (
            <AttachmentRow
              key={item.artifactId}
              item={item}
              flat={flat}
              parentId={artifact.id}
              canEdit={can.edit}
            />
          ))}
        </div>
      )}
    </div>
  );
}
