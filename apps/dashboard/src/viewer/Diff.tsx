import {
  DESIGN_BOARDS,
  designArtboardPreset,
  designBoardPath,
  diffPath,
  type FileEntry,
  isTextContentType,
  R,
  type VersionInfo,
} from "@oa/shared";
import {
  Badge,
  Button,
  Input,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@oa/ui/shadcn";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { diffLines } from "diff";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiClientError, api } from "../api/client";
import { useArtifact, useVersionInfo } from "../api/queries";
import { useFlag } from "../api/useFlag";
import { useLoginRedirect } from "../auth/redirect";
import { useMe } from "../auth/useMe";
import { useDocumentTitle } from "../layout/useDocumentTitle";
import { NotFound } from "../pages/NotFound";
import { Crumbs } from "./Crumbs";
import { useDesignSnapshot } from "./DesignCanvas";
import { loadArtifactFrame, SANDBOX, safeContentUrl } from "./frame";
import { SM, TXT } from "./ui";
import { useContentUrl } from "./useContentUrl";
import "./viewer.css";

const MAX_BYTES = 1_000_000;
const CONTEXT = 3;
const CHUNK = 2000;

type Row = {
  kind: "add" | "del" | "ctx";
  text: string;
  oldNo: number | null;
  newNo: number | null;
};

export function diffRows(a: string, b: string): Row[] | null {
  const side = (text: string, kind: "add" | "del"): Row[] => {
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.map((t, i) => ({
      kind,
      text: t,
      oldNo: kind === "del" ? i + 1 : null,
      newNo: kind === "add" ? i + 1 : null,
    }));
  };
  if (a === "") return side(b, "add");
  if (b === "") return side(a, "del");
  // Bounded so a pathological pair of files can't freeze the tab.
  const parts = diffLines(a, b, { maxEditLength: 20_000, timeout: 500 });
  if (!parts) return null;
  const rows: Row[] = [];
  let o = 1;
  let n = 1;
  for (const p of parts) {
    const lines = p.value.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (const text of lines) {
      if (p.added) rows.push({ kind: "add", text, oldNo: null, newNo: n++ });
      else if (p.removed)
        rows.push({ kind: "del", text, oldNo: o++, newNo: null });
      else rows.push({ kind: "ctx", text, oldNo: o++, newNo: n++ });
    }
  }
  return rows;
}

const CELL = "px-2 align-top break-all whitespace-pre-wrap";
const NUM = `${CELL} w-[1%] text-right text-muted-foreground select-none`;
const GAP_ROW = "bg-[var(--oa-sunken)] text-muted-foreground";

function Unified({ rows }: { rows: Row[] }) {
  const [all, setAll] = useState(false);
  const [limit, setLimit] = useState(CHUNK);
  const { shown, truncated } = useMemo(() => {
    const keep = new Array<boolean>(rows.length).fill(all);
    if (!all)
      rows.forEach((r, i) => {
        if (r.kind === "ctx") return;
        for (
          let j = Math.max(0, i - CONTEXT);
          j <= Math.min(rows.length - 1, i + CONTEXT);
          j++
        )
          keep[j] = true;
      });
    const out: (Row | { gap: number })[] = [];
    let hidden = 0;
    rows.forEach((r, i) => {
      if (keep[i]) {
        if (hidden) out.push({ gap: hidden });
        hidden = 0;
        out.push(r);
      } else hidden++;
    });
    if (hidden) out.push({ gap: hidden });
    return { shown: out.slice(0, limit), truncated: out.length > limit };
  }, [rows, all, limit]);
  if (!rows.some((r) => r.kind !== "ctx")) return <p>No changes.</p>;
  const hiddenAny = all || shown.some((r) => "gap" in r);
  return (
    <>
      <table className="w-full border-collapse font-mono text-[length:var(--oa-text-xs)] leading-normal">
        <thead className="sr-only">
          <tr>
            <th>Old line</th>
            <th>New line</th>
            <th>Change</th>
            <th>Text</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r, i) =>
            "gap" in r ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: static list
              <tr key={i} data-kind="gap" className={GAP_ROW}>
                <td colSpan={4} className={CELL}>
                  {r.gap} unchanged lines
                </td>
              </tr>
            ) : (
              <tr
                key={`${r.oldNo}:${r.newNo}`}
                data-kind={r.kind}
                className="data-[kind=add]:bg-[var(--oa-success-soft)] data-[kind=del]:bg-[var(--oa-danger-soft)]"
              >
                <td className={NUM}>{r.oldNo}</td>
                <td className={NUM}>{r.newNo}</td>
                <td className={CELL}>
                  {r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}
                </td>
                <td className={CELL}>{r.text}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
      {truncated && (
        <Button
          variant="outline"
          size="xs"
          className={`${SM} self-start`}
          onClick={() => setLimit(limit + CHUNK)}
        >
          Show {CHUNK} more
        </Button>
      )}
      {(hiddenAny || all) && (
        <Button
          variant="outline"
          size="xs"
          className={`${SM} self-start`}
          onClick={() => {
            setAll(!all);
            setLimit(CHUNK);
          }}
        >
          {all ? "Show changes only" : "Show all"}
        </Button>
      )}
    </>
  );
}

type Side = { text: string; binary: boolean; big: boolean };
const EMPTY: Side = { text: "", binary: false, big: false };

async function loadSide(
  id: string,
  v: number,
  file: FileEntry | undefined,
  signal: AbortSignal,
): Promise<Side> {
  if (!file) return EMPTY;
  if (!isTextContentType(file.contentType))
    return { text: "", binary: true, big: false };
  if (file.size > MAX_BYTES) return { text: "", binary: false, big: true };
  const { text } = await api.getText(R.versionFile(id, v, file.path), signal);
  if (text.length > MAX_BYTES) return { text: "", binary: false, big: true };
  return { text, binary: text.slice(0, 8192).includes("\0"), big: false };
}

function FileDiff({
  id,
  from,
  to,
  a,
  b,
}: {
  id: string;
  from: number;
  to: number;
  a?: FileEntry;
  b?: FileEntry;
}) {
  const q = useQuery({
    queryKey: [
      "artifact",
      id,
      "diff",
      from,
      to,
      a?.path,
      b?.path,
      a?.size,
      b?.size,
    ],
    queryFn: async ({ signal }) =>
      Promise.all([loadSide(id, from, a, signal), loadSide(id, to, b, signal)]),
  });
  const rows = useMemo(
    () =>
      q.data && !q.data.some((s) => s.binary || s.big)
        ? diffRows(q.data[0].text, q.data[1].text)
        : null,
    [q.data],
  );
  if (q.error) return <p role="alert">Couldn't load this file.</p>;
  if (!q.data) return <p aria-busy="true">Loading…</p>;
  if (q.data.some((s) => s.binary)) return <p>Binary file changed</p>;
  if (q.data.some((s) => s.big)) return <p>File too large to diff</p>;
  if (!rows)
    return (
      <p>
        Too many differences to display. Download both:{" "}
        {a && (
          <a
            className="underline underline-offset-2"
            href={R.versionFile(id, from, a.path)}
            download
          >
            v{from}
          </a>
        )}{" "}
        {b && (
          <a
            className="underline underline-offset-2"
            href={R.versionFile(id, to, b.path)}
            download
          >
            v{to}
          </a>
        )}
      </p>
    );
  return <Unified rows={rows} />;
}

type Status = "added" | "removed" | "changed" | "same";
const status = (a?: FileEntry, b?: FileEntry): Status =>
  !a ? "added" : !b ? "removed" : a.size !== b.size ? "changed" : "same";
const LABEL: Record<Status, string> = {
  added: "Added",
  removed: "Removed",
  changed: "Changed",
  same: "No size change",
};

function Preview({
  id,
  v,
  label,
  board,
  edgeToEdge,
  inactive,
  boardSize,
}: {
  id: string;
  v: number;
  label: string;
  board?: string;
  edgeToEdge?: boolean;
  inactive?: boolean;
  boardSize?: { width: number; height: number };
}) {
  const host = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(true);
  const [scale, setScale] = useState(1);
  const boardWidth = boardSize?.width;
  const boardHeight = boardSize?.height;
  useEffect(() => {
    const node = host.current;
    if (!node || !boardWidth || !boardHeight) return;
    const update = () => {
      if (!node.clientWidth || !node.clientHeight) return;
      setScale(
        Math.min(
          1,
          node.clientWidth / boardWidth,
          node.clientHeight / boardHeight,
        ),
      );
    };
    const observer = new ResizeObserver(update);
    observer.observe(node);
    update();
    return () => observer.disconnect();
  }, [boardWidth, boardHeight]);
  const c = useContentUrl(id, v);
  const entry = safeContentUrl(c.url);
  const url =
    board && entry ? new URL(designBoardPath(board), entry).href : entry;
  // No bridge here, but every artifact frame loads through loadArtifactFrame.
  const [el, setEl] = useState<HTMLIFrameElement | null>(null);
  useEffect(() => {
    if (el && url) loadArtifactFrame(el, url);
  }, [el, url]);
  const frame = url && (
    <iframe
      ref={setEl}
      data-design-surface-preview={edgeToEdge || undefined}
      title={`Preview of v${v}`}
      sandbox={SANDBOX}
      referrerPolicy="no-referrer"
      onLoad={c.onLoad}
      style={
        boardSize
          ? {
              width: boardSize.width,
              height: boardSize.height,
              flex: "none",
              maxWidth: "none",
              transform: fit ? `scale(${scale})` : undefined,
              transformOrigin: "top left",
            }
          : undefined
      }
    />
  );
  return (
    <figure data-mobile-inactive={inactive || undefined} className="min-w-0">
      <figcaption className="flex items-center justify-between gap-2">
        <span>
          {label} (v{v})
        </span>
        {boardSize && (
          <Button size="sm" variant="outline" onClick={() => setFit(!fit)}>
            {fit ? "Actual size" : "Fit artboard"}
          </Button>
        )}
      </figcaption>
      {boardSize ? (
        <div
          ref={host}
          className={`min-h-0 min-w-0 flex-1 ${fit ? "overflow-hidden" : "overflow-auto"}`}
        >
          {frame}
        </div>
      ) : (
        frame
      )}
    </figure>
  );
}

function Compare({
  id,
  from,
  to,
  a,
  b,
}: {
  id: string;
  from: number;
  to: number;
  a: VersionInfo;
  b: VersionInfo;
}) {
  const paths = [
    ...new Set([...a.files.map((f) => f.path), ...b.files.map((f) => f.path)]),
  ];
  const find = (v: VersionInfo, p: string) => v.files.find((f) => f.path === p);
  const designEnabled = useFlag("design.enabled");
  const design =
    designEnabled && a.format === "design" && b.format === "design";
  const before = useDesignSnapshot(id, from, design);
  const after = useDesignSnapshot(id, to, design);
  const boardNames = new Map<string, string>();
  for (const snapshot of [before.data, after.data]) {
    if (!snapshot) continue;
    if (snapshot.native) {
      for (const page of snapshot.native.layout.value)
        for (const board of page.boards)
          boardNames.set(board.id, `${page.name} · ${board.name}`);
    } else {
      for (const board of DESIGN_BOARDS)
        boardNames.set(board, board === "welcome" ? "Welcome" : "Review");
    }
  }
  const [chosenBoard, setBoard] = useState<string>();
  const board =
    chosenBoard && boardNames.has(chosenBoard)
      ? chosenBoard
      : boardNames.keys().next().value;
  const [side, setSide] = useState<"before" | "after">("before");
  const [picked, setPicked] = useState<string | null>(null);
  const fa = picked ? find(a, picked) : find(a, a.entry);
  const fb = picked ? find(b, picked) : find(b, b.entry);
  const path = picked ?? b.entry;
  const source = (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-1 p-0" aria-label="Files">
        {paths.map((p) => {
          const s = status(find(a, p), find(b, p));
          return (
            <li key={p} className="flex min-w-0 items-center gap-2">
              <Button
                variant="ghost"
                size="xs"
                className="min-w-0 justify-start px-2 font-mono text-[length:var(--oa-text-sm)] aria-[current=true]:bg-accent aria-[current=true]:font-semibold"
                aria-current={p === path}
                onClick={() => setPicked(p)}
              >
                <span className="truncate">{p}</span>
              </Button>
              <Badge
                variant="outline"
                className="ml-auto text-muted-foreground"
              >
                {LABEL[s]}
              </Badge>
            </li>
          );
        })}
      </ul>
      <FileDiff
        key={`${fa?.path}:${fb?.path}`}
        id={id}
        from={from}
        to={to}
        a={fa}
        b={fb}
      />
    </div>
  );
  const previewable = [a, b].every(
    (v) => v.format === "html" || v.format === "markdown",
  );
  if (!design && !previewable) return source;
  return (
    <Tabs defaultValue={design ? "preview" : "source"}>
      <TabsList
        variant="line"
        className="h-auto w-full justify-start gap-1 border-0 border-b border-border p-0"
      >
        {[
          ["source", "Source diff"],
          ["preview", "Preview"],
        ].map(([v, label]) => (
          <TabsTrigger
            key={v}
            value={v as string}
            className={`h-[34px] flex-none rounded-sm px-3 ${TXT}`}
          >
            {label}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="source" className="pt-3">
        {source}
      </TabsContent>
      <TabsContent value="preview" className="pt-3">
        {design && (
          <div className="mb-3 flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex min-w-0 max-w-full items-center gap-2 text-sm">
              <label htmlFor="oa-design-preview-board" className="shrink-0">
                Board
              </label>
              <select
                id="oa-design-preview-board"
                className="h-[30px] min-w-0 max-w-full flex-1 truncate rounded-md border border-[var(--oa-border-strong)] bg-[var(--oa-surface)] px-2 text-[length:var(--oa-text-sm)] focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--oa-focus)]"
                value={board ?? ""}
                disabled={!board}
                onChange={(event) => setBoard(event.target.value)}
              >
                {!board && <option value="">No artboards</option>}
                {[...boardNames].map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            <fieldset
              className="m-0 flex gap-1 border-0 p-0 min-[601px]:hidden"
              aria-label="Version preview"
            >
              <Button
                variant={side === "before" ? "secondary" : "outline"}
                className="oa-touch-hit h-7 [--oa-touch-inset-y:-9px]"
                aria-pressed={side === "before"}
                type="button"
                onClick={() => setSide("before")}
              >
                A · v{from}
              </Button>
              <Button
                variant={side === "after" ? "secondary" : "outline"}
                className="oa-touch-hit h-7 [--oa-touch-inset-y:-9px]"
                aria-pressed={side === "after"}
                type="button"
                onClick={() => setSide("after")}
              >
                B · v{to}
              </Button>
            </fieldset>
          </div>
        )}
        {/* A new board is a new document and needs a fresh version-bound URL. */}
        <div className="oa-dpreview">
          {(
            [
              {
                version: a,
                v: from,
                label: "Before",
                side: "before",
                snapshot: before.data,
              },
              {
                version: b,
                v: to,
                label: "After",
                side: "after",
                snapshot: after.data,
              },
            ] as const
          ).map((item) => {
            const inactive = design && side !== item.side;
            const key = `${item.side}:${item.v}:${board ?? ""}`;
            return design &&
              board &&
              !find(item.version, designBoardPath(board)) ? (
              <figure key={key} data-mobile-inactive={inactive || undefined}>
                <figcaption>
                  {item.label} (v{item.v})
                </figcaption>
                <p className="p-4 text-sm text-muted-foreground">
                  This artboard is absent in v{item.v}.
                </p>
              </figure>
            ) : (
              <Preview
                key={key}
                id={id}
                v={item.v}
                label={item.label}
                board={design ? board : undefined}
                boardSize={(() => {
                  const entry = item.snapshot?.native?.layout.value
                    .flatMap(({ boards }) => boards)
                    .find(({ id }) => id === board);
                  return entry
                    ? (entry.size ?? designArtboardPreset(entry.device))
                    : undefined;
                })()}
                edgeToEdge={item.snapshot?.native?.layout.value.some(
                  ({ boards }) =>
                    boards.some(
                      (entry) =>
                        entry.id === board && entry.background !== undefined,
                    ),
                )}
                inactive={inactive}
              />
            );
          })}
        </div>
      </TabsContent>
    </Tabs>
  );
}

const DIFF = "flex flex-col gap-3 px-5 py-4 max-[600px]:px-4";

function DesignVersionPicker({
  id,
  from,
  to,
  max,
}: {
  id: string;
  from: number;
  to: number;
  max: number;
}) {
  const navigate = useNavigate();
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void navigate({
          to: diffPath(id, Number(data.get("a")), Number(data.get("b"))),
        } as never);
      }}
    >
      <label
        htmlFor="oa-design-version-a"
        className="flex flex-col gap-1 text-sm"
      >
        Version A
        <Input
          className="w-24"
          required
          id="oa-design-version-a"
          name="a"
          type="number"
          min={1}
          max={max}
          defaultValue={from}
        />
      </label>
      <label
        htmlFor="oa-design-version-b"
        className="flex flex-col gap-1 text-sm"
      >
        Version B
        <Input
          className="w-24"
          required
          id="oa-design-version-b"
          name="b"
          type="number"
          min={1}
          max={max}
          defaultValue={to}
        />
      </label>
      <Button variant="outline" type="submit">
        Compare versions
      </Button>
    </form>
  );
}

export function Diff({
  id,
  from,
  to,
}: {
  id: string;
  from: number;
  to: number;
}) {
  const designEnabled = useFlag("design.enabled");
  const art = useArtifact(id);
  const a = useVersionInfo(id, from);
  const b = useVersionInfo(id, to);
  const me = useMe();
  const err = [art, a, b].find((q) => q.error)?.error;
  const status = err instanceof ApiClientError ? err.status : null;
  // Same sign-in rule as the viewer: /a/* is public, so 401s are handled here.
  const toLogin =
    status === 401 ||
    (status === 404 && (me.status === "anonymous" || me.status === "error"));
  useLoginRedirect(toLogin, diffPath(id, from, to));
  useDocumentTitle(
    art.data && (me.status === "authed" || art.data.visibility !== "private")
      ? `${art.data.title} v${from} → v${to}`
      : null,
  );
  if (toLogin) return null;
  if (status === 404 && me.status === "authed") return <NotFound />;
  if (err && status !== 404)
    return <p role="alert">Couldn't load this comparison.</p>;
  if (!art.data || a.isPending || b.isPending)
    return (
      <div className={DIFF} aria-busy="true">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  if (!a.data || !b.data) return <NotFound />;
  return (
    <div className="oa-viewer">
      <Crumbs title={art.data.title} />
      <div className={DIFF}>
        <h1 className="text-[length:var(--oa-text-xl)] leading-tight font-semibold">
          Compare v{from} → v{to}
        </h1>
        {designEnabled &&
          a.data.format === "design" &&
          b.data.format === "design" && (
            <DesignVersionPicker
              key={`${from}:${to}`}
              id={id}
              from={from}
              to={to}
              max={art.data.currentVersion}
            />
          )}
        <Compare id={id} from={from} to={to} a={a.data} b={b.data} />
      </div>
    </div>
  );
}
