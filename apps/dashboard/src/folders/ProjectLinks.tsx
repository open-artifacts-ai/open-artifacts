import type { Folder, FolderProjectLink, FolderProjectLinks } from "@oa/shared";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DropdownMenuItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder as FolderIcon,
  Link2,
  Radio,
  X,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { useFolderPickerOptions } from "../api/folders";
import { type LinkQuery, useProjectFiling } from "../api/projectLinks";
import { useBusAgents } from "../api/queries";
import { shortName } from "../bus/namespaces";
import {
  Backfill,
  ChangeError,
  Loading,
  Progress,
  Trashed,
} from "./ProjectLinkStates";
import "./project-links.css";

type Close = { onClose: () => void };
export function FullName({
  text,
  children,
}: {
  text?: string;
  children: ReactNode;
}) {
  if (!text) return children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-[min(340px,calc(100vw-24px))] [overflow-wrap:anywhere]">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

export function ProjectMenuItem({
  count,
  disabled,
  open,
}: {
  count: number;
  disabled: boolean;
  open: () => void;
}) {
  return (
    <DropdownMenuItem
      disabled={disabled}
      className="project-links project-entry"
      onSelect={open}
    >
      <Link2 size={14} aria-hidden />
      Link project…
      {count > 0 && <span className="tag-pill">{count}</span>}
    </DropdownMenuItem>
  );
}

export function LinkedProjects({
  names,
  open,
}: {
  names: string[];
  open: () => void;
}) {
  if (!names.length) return null;
  return (
    <section
      className="project-links link-strip"
      aria-label="Linked agent projects"
    >
      <span className="link-chip-label">Auto-filing from</span>
      {names.slice(0, 2).map((ns) => (
        <FullName text={ns} key={ns}>
          <button
            type="button"
            className="link-chip"
            onClick={open}
            title={`Manage linked projects (${ns})`}
          >
            <Link2 size={12} aria-hidden />
            <span className="mono">{shortName(ns, names)}</span>
          </button>
        </FullName>
      ))}
      {names.length > 2 && (
        <button className="link-chip" type="button" onClick={open}>
          +{names.length - 2} more
        </button>
      )}
    </section>
  );
}

function FilingDialog({
  title,
  description,
  footer,
  children,
  onClose,
  picker = false,
}: Close & {
  title: string;
  description: ReactNode;
  footer: ReactNode;
  children: ReactNode;
  picker?: boolean;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className={`project-links modal-card${picker ? " picker" : ""}`}
        showCloseButton={false}
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          opener.current?.focus();
        }}
      >
        <div className="modal-head">
          <div>
            <DialogTitle asChild>
              <h3>{title}</h3>
            </DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </div>
          <button
            type="button"
            className="btn ghost icon"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={15} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">
          {footer}
          <button type="button" className="btn sm" onClick={onClose}>
            Done
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function LinkProjects({
  folder,
  data,
  onClose,
}: Close & { folder: Folder; data: FolderProjectLinks }) {
  const agents = useBusAgents();
  const filing = useProjectFiling();
  const { pending, busy, change } = filing;
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const [switching, setSwitching] = useState<string>();
  const links = new Map(data.items.map((l) => [l.namespace, l]));
  const live = new Map<string, number>();
  for (const a of agents.data?.agents ?? []) {
    if (a.global) continue;
    live.set(
      a.namespace,
      (live.get(a.namespace) ?? 0) + (a.state === "live" ? 1 : 0),
    );
  }
  // An away project may still have a link or pages with verified v1 attribution.
  const names = [
    ...new Set([
      ...live.keys(),
      ...links.keys(),
      ...Object.keys(data.unfiledCounts),
    ]),
  ];
  const matches = names.filter((ns) =>
    ns.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const unavailable = !agents.data?.live;
  return (
    <FilingDialog
      onClose={onClose}
      title={`Link projects to ${folder.name}`}
      description="New artifacts published by agents in a linked project file here automatically. Explicit folder paths still win."
      footer={<span>Unlinking never deletes or moves existing pages.</span>}
    >
      <ChangeError filing={filing} data={data} />
      <Backfill filing={filing} data={data} />
      {(unavailable || names.length > 0) && (
        <input
          type="search"
          ref={input}
          disabled={busy || unavailable}
          className="search-input"
          aria-label="Filter projects or namespaces"
          placeholder="Filter projects or namespaces..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      )}
      {unavailable ? (
        <Loading
          target="projects"
          retry={agents.isPending ? undefined : () => void agents.refetch()}
        />
      ) : !names.length ? (
        <div className="empty-box">
          <Radio size={22} aria-hidden />
          <h4>No agent projects yet</h4>
          <p>
            Projects appear automatically as soon as an agent connects in a
            repository or folder. You can manage projects anytime in Agents &gt;
            Projects.
          </p>
          <a className="btn sm" href="/agents/projects">
            Open Agents &gt; Projects
          </a>
        </div>
      ) : !matches.length ? (
        <div className="empty-box">
          <h4>No matching projects</h4>
          <p>Try a different name or namespace.</p>
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              setSearch("");
              input.current?.focus();
            }}
          >
            Clear filter
          </button>
        </div>
      ) : (
        <div className="proj-list">
          {matches.map((namespace) => {
            const label = shortName(namespace, names);
            const count = live.get(namespace) ?? 0;
            const link = links.get(namespace);
            const here = link?.folderId === folder.id;
            const n = data.unfiledCounts[namespace] ?? 0;
            const active =
              pending?.namespace === namespace ? pending.kind : undefined;
            const assign = () => {
              setSwitching(undefined);
              change({
                kind: "link",
                namespace,
                label,
                folderId: folder.id,
                folderName: folder.name,
              });
            };
            return (
              <div className="proj-row" key={namespace}>
                <div className="proj-row-top">
                  <div className="proj-info">
                    <div className="proj-name">
                      <span title={namespace}>{label}</span>
                      {count > 0 && (
                        <span className="live">
                          <span className="live-dot" />
                          {count} live
                        </span>
                      )}
                      {here ? (
                        <span className="tag-pill ok">Linked here</span>
                      ) : link ? (
                        <>
                          <span className="tag-pill warn" title={pathOf(link)}>
                            {link.folderTrashed
                              ? `${link.folderName} · In Trash`
                              : `In ${link.folderName}`}
                          </span>
                          {!!link.folderParents?.length && (
                            <span className="parent-line">
                              {link.folderParents.join(" / ")}
                            </span>
                          )}
                        </>
                      ) : null}
                    </div>
                    <div className="proj-ns">
                      <FullName text={namespace}>
                        <span className="cut" title={namespace}>
                          {namespace}
                        </span>
                      </FullName>
                      {n > 0 && !here && (
                        <span className="counter">{n} unfiled</span>
                      )}
                    </div>
                  </div>
                  <FullName text={namespace}>
                    {here ? (
                      <button
                        type="button"
                        className="btn ghost sm"
                        aria-busy={active === "unlink"}
                        disabled={busy}
                        onClick={() =>
                          change({ kind: "unlink", namespace, label })
                        }
                      >
                        {active === "unlink" ? (
                          <Progress text="Unlinking" />
                        ) : (
                          "Unlink"
                        )}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={link ? "btn sm" : "btn primary sm"}
                        disabled={busy}
                        aria-busy={active === "link"}
                        onClick={link ? () => setSwitching(namespace) : assign}
                      >
                        {active === "link" ? (
                          <Progress text="Saving" />
                        ) : link ? (
                          "Move link here"
                        ) : (
                          "Link"
                        )}
                      </button>
                    )}
                  </FullName>
                </div>
                {switching === namespace && link && !here && (
                  <div className="callout warn reassign">
                    <span>
                      Each project has one default folder. Switching{" "}
                      <code>{label}</code> from{" "}
                      <strong>{link.folderName}</strong> to{" "}
                      <strong>{folder.name}</strong> only affects new pages
                      (previously filed pages stay in {link.folderName}).
                    </span>
                    <div className="callout-actions">
                      <button
                        type="button"
                        className="btn primary xs"
                        disabled={busy}
                        onClick={assign}
                      >
                        Switch to {folder.name}
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busy}
                        onClick={() => setSwitching(undefined)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </FilingDialog>
  );
}

const pathOf = (link: FolderProjectLink) =>
  [...(link.folderParents ?? []), link.folderName].join(" / ");
type Destination = {
  namespace: string;
  label: string;
  link?: FolderProjectLink;
  data: FolderProjectLinks;
};
function FolderPicker({
  namespace,
  label,
  link,
  data,
  onClose,
}: Destination & Close) {
  const { options, pending, isError, incomplete, retryMissing } =
    useFolderPickerOptions(undefined);
  const filing = useProjectFiling(onClose);
  const failed = isError || incomplete;
  const ready = !failed && !pending;
  const long = link && (link.folderName.length > 30 || label.length > 30);
  const unlinking = filing.pending?.kind === "unlink";
  return (
    <FilingDialog
      picker
      onClose={onClose}
      title={`Files into: ${label}`}
      description={
        long ? (
          <code>{namespace}</code>
        ) : (
          <>
            New artifacts from <code>{namespace}</code> without an explicit
            folder will file into this folder.
          </>
        )
      }
      footer={
        link ? (
          ready && (
            <button
              type="button"
              className="btn danger-ghost sm"
              aria-busy={unlinking}
              disabled={filing.busy}
              onClick={() =>
                filing.change({ kind: "unlink", namespace, label })
              }
            >
              {unlinking ? (
                <Progress text="Unlinking" />
              ) : (
                "Unlink (file to Unfiled)"
              )}
            </button>
          )
        ) : (
          <span>Currently files to Unfiled Library</span>
        )
      }
    >
      <ChangeError filing={filing} data={data} />
      <Trashed link={link} />
      {long && (
        <div className="muted">
          Current folder
          <br />
          <strong>{link.folderName}</strong>
        </div>
      )}
      <Backfill picker filing={filing} data={data} />
      {!ready ? (
        <Loading target="folders" retry={failed ? retryMissing : undefined} />
      ) : !options.length ? (
        <div className="empty-box">
          <FolderIcon size={22} aria-hidden />
          <h4>No folders yet</h4>
          <p>
            Create a folder in My Artifacts, then return here to link this
            project. Until then, new pages stay in Unfiled.
          </p>
        </div>
      ) : (
        <div className="proj-list">
          {options.map((f) => {
            const selected = f.id === link?.folderId;
            const saving =
              filing.pending?.kind === "link" &&
              filing.pending.folderId === f.id;
            return (
              <button
                type="button"
                key={f.id}
                className={`fp-row${selected ? " selected" : ""}`}
                aria-pressed={selected}
                aria-busy={saving}
                disabled={filing.busy}
                title={f.path}
                onClick={() =>
                  filing.change({
                    kind: "link",
                    namespace,
                    label,
                    folderId: f.id,
                    folderName: f.name,
                  })
                }
              >
                <span className="fp-row-l">
                  <FolderIcon size={15} aria-hidden />
                  <span className="fp-text">
                    <span className="cut">{f.name}</span>
                    {f.indent > 0 && (
                      <span className="ancestor cut">
                        {f.path.slice(0, -f.name.length - 3)}
                      </span>
                    )}
                  </span>
                </span>
                {saving ? (
                  <Progress text="Saving" />
                ) : selected ? (
                  <Check size={14} aria-hidden />
                ) : (
                  <ChevronRight size={13} aria-hidden />
                )}
              </button>
            );
          })}
        </div>
      )}
    </FilingDialog>
  );
}

export function FilesInto({
  detail = false,
  namespace,
  label,
  query,
}: {
  namespace: string;
  label: string;
  detail?: boolean;
  query: LinkQuery;
}) {
  const [open, setOpen] = useState(false);
  const filing = useProjectFiling();
  const data = query.data;
  if (!data)
    return query.isError ? (
      <span className="text-muted-foreground">Unavailable</span>
    ) : (
      <span
        className="project-links"
        role="status"
        aria-busy="true"
        aria-label="Loading folder link"
      >
        <i className="skeleton" style={{ height: 22 }} />
      </span>
    );
  const link = data.items.find((l) => l.namespace === namespace);
  const parent = link?.folderTrashed
    ? "Auto-filing paused"
    : link?.folderParents?.join(" / ");
  return (
    <div className="project-links files-into">
      <FullName text={link ? pathOf(link) : undefined}>
        <button
          type="button"
          className={`folder-trigger${link ? "" : " empty"}${parent ? " path" : ""}${link?.folderTrashed ? " paused" : ""}`}
          disabled={filing.busy}
          onClick={() => setOpen(true)}
          title={link ? pathOf(link) : undefined}
          aria-label={`Files into: ${label}, ${link ? pathOf(link) : "Choose folder"}${link?.folderTrashed ? ", In Trash, auto-filing paused" : ""}`}
        >
          <FolderIcon size={14} aria-hidden />
          <span className="lbl">
            {link?.folderName ?? "Choose folder…"}
            {link?.folderTrashed && " · In Trash"}
            {parent && <span className="parent-line">{parent}</span>}
          </span>
          {link && <ChevronDown size={12} aria-hidden />}
        </button>
      </FullName>
      {detail && link && (
        <>
          <button
            type="button"
            className="btn ghost xs"
            disabled={filing.busy}
            aria-busy={filing.busy}
            onClick={() => filing.change({ kind: "unlink", namespace, label })}
          >
            {filing.busy ? <Progress text="Unlinking" /> : "Unlink"}
          </button>
          <ChangeError filing={filing} data={data} />
          <Trashed link={link} />
        </>
      )}
      {open && (
        <FolderPicker
          namespace={namespace}
          label={label}
          data={data}
          link={link}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
