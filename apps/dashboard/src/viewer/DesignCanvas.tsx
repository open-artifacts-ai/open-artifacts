import {
  DesignSnapshotSchema,
  type DesignSource,
  designPath,
} from "@oa/shared";
import { Button } from "@oa/ui/shadcn";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { type CSSProperties, useEffect, useRef } from "react";
import { api } from "../api/client";
import type { CommentsApi } from "./comments/useComments";

export function useDesignSnapshot(
  id: string,
  version: number,
  enabled = true,
  keepPrevious = false,
) {
  return useQuery({
    queryKey: ["design", id, version],
    queryFn: ({ signal }) =>
      api.get(
        `${designPath(id)}?version=${version}`,
        DesignSnapshotSchema,
        signal,
      ),
    enabled,
    placeholderData: keepPrevious ? keepPreviousData : undefined,
  });
}

export type DesignSelection = { page?: string; element?: string };

export function DesignCanvas({
  source,
  native,
  selection,
  onSelect,
  onEdit,
  comments,
  version,
}: {
  source: DesignSource;
  native: NonNullable<DesignSource["native"]>;
  selection: DesignSelection;
  onSelect: (selection: DesignSelection) => void;
  onEdit?: () => void;
  comments: CommentsApi;
  version: number;
}) {
  const pages = native.layout.value;
  const selectedPage =
    selection.element &&
    pages.find(({ boards }) =>
      boards.some(({ elements }) =>
        elements.some(({ id }) => id === selection.element),
      ),
    );
  const page =
    selectedPage || pages.find(({ id }) => id === selection.page) || pages[0];
  const element = page?.boards
    .flatMap(({ elements }) => elements)
    .find(({ id }) => id === selection.element);
  const label = element && native.elements[element.id]?.value;
  const targets = useRef(new Map<string, HTMLButtonElement>());
  const canvas = useRef<HTMLDivElement>(null);
  // A thread can locate the same element again after the reader scrolls away.
  // biome-ignore lint/correctness/useExhaustiveDependencies: selection changes on each locate request
  useEffect(() => {
    if (element)
      targets.current
        .get(element.id)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [element, selection]);
  const onPositions = comments.onPositions;
  useEffect(() => {
    onPositions(
      comments.threads.flatMap(({ id, anchor }) =>
        anchor.kind === "text" && anchor.elementId
          ? [
              {
                id,
                top: null,
                state:
                  native.elements[anchor.elementId]?.value == null
                    ? ("orphan" as const)
                    : native.elements[anchor.elementId]?.value === anchor.exact
                      ? ("exact" as const)
                      : ("partial" as const),
              },
            ]
          : [],
      ),
    );
  }, [comments.threads, onPositions, native.elements]);
  const style = {
    "--oa-board-gap": `${source.fields["token.spacing"].value}px`,
    "--oa-board-corner": `${source.fields["component.button.corner"].value}px`,
  } as CSSProperties;

  if (!page)
    return (
      <div className="p-6 text-sm text-muted-foreground">No pages yet.</div>
    );
  return (
    <div className="absolute inset-0 flex flex-col bg-muted/40" style={style}>
      <div className="border-b border-border bg-background px-4 py-2">
        <nav className="flex flex-wrap gap-1" aria-label="Design pages">
          {pages.map(({ id, name }) => (
            <Button
              key={id}
              size="sm"
              className="max-w-full min-w-0"
              variant={id === page.id ? "secondary" : "ghost"}
              aria-current={id === page.id ? "page" : undefined}
              onClick={() => onSelect({ page: id })}
            >
              <span className="truncate">{name}</span>
            </Button>
          ))}
        </nav>
        {element && label && (
          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border pt-2">
            <span className="min-w-0 break-words text-sm text-muted-foreground">
              {label}
            </span>
            {onEdit && (
              <Button size="sm" variant="outline" onClick={onEdit}>
                Edit element
              </Button>
            )}
            {comments.enabled && comments.canComment && (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  comments.onSelect(
                    {
                      kind: "text",
                      exact: label,
                      prefix: "",
                      suffix: "",
                      elementId: element.id,
                    },
                    version,
                  )
                }
              >
                Comment on element
              </Button>
            )}
          </div>
        )}
      </div>
      <div ref={canvas} className="min-h-0 flex-1 overflow-auto p-4 sm:p-6">
        {page.boards.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No artboards on this page.
          </p>
        )}
        {page.boards.map((board) => (
          <section
            key={board.id}
            id={`board-${board.id}`}
            className={
              board.device === "mobile"
                ? "mb-6 max-w-[390px]"
                : "mb-6 max-w-[1200px]"
            }
          >
            <h2 className="mb-2 flex flex-wrap items-baseline gap-x-2 break-words text-sm font-semibold">
              <span className="min-w-0">{board.name}</span>
              <span className="font-normal capitalize text-muted-foreground">
                {board.device}
              </span>
            </h2>
            <div
              className="grid content-center justify-items-start gap-[var(--oa-board-gap)] rounded-md border border-border bg-white px-5 py-7 text-zinc-900 sm:px-8"
              style={{ minHeight: board.device === "mobile" ? 432 : 256 }}
            >
              {board.elements.map((item) => {
                const text = native.elements[item.id]?.value;
                const selected = element?.id === item.id;
                const control = (
                  <button
                    type="button"
                    ref={(node) => {
                      if (node) targets.current.set(item.id, node);
                      else targets.current.delete(item.id);
                    }}
                    data-design-element={item.id}
                    aria-pressed={selected}
                    className={`max-w-full cursor-pointer break-words text-left outline-offset-4 hover:outline focus-visible:outline aria-pressed:outline aria-pressed:outline-2 ${item.kind === "button" ? "rounded-[var(--oa-board-corner)] bg-zinc-900 px-4 py-2 text-white outline-blue-600" : "rounded-sm border-0 bg-transparent p-0 outline-blue-600"}`}
                    onClick={() =>
                      onSelect({ page: page.id, element: item.id })
                    }
                  >
                    {text}
                  </button>
                );
                return (
                  <div key={item.id} className="max-w-full min-w-0">
                    {item.kind === "heading" ? (
                      <h3 className="text-2xl font-semibold leading-tight sm:text-4xl">
                        {control}
                      </h3>
                    ) : (
                      control
                    )}
                    {selected && item.targetBoardId && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="ml-2"
                        onClick={() => {
                          const target = pages.find(({ boards }) =>
                            boards.some(({ id }) => id === item.targetBoardId),
                          );
                          if (!target) return;
                          onSelect({ page: target.id });
                          const targetId = item.targetBoardId;
                          requestAnimationFrame(() =>
                            canvas.current
                              ?.querySelector(`[id="board-${targetId}"]`)
                              ?.scrollIntoView({ block: "nearest" }),
                          );
                        }}
                      >
                        Open linked artboard
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
