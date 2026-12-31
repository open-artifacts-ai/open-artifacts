import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@oa/ui/shadcn";
import type { Editor } from "@tiptap/core";
import { Check, SquareCode } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  codeLangAttr,
  filterCodeLanguages,
  normalizeCodeLang,
} from "./DocCodeBlock";
import { ariaShortcut, shortcutText } from "./Toolbar";

const CODE_BLOCK_KEYS = { mod: true as const, alt: true as const, key: "c" };

/**
 * Insert or switch a fenced code block's language cleanly from `DocBottomBar`.
 * When the cursor is already inside a `codeBlock`, updates its `language` attr;
 * otherwise sets/inserts a `codeBlock` with the selected language.
 */
export function applyCodeBlockLanguage(editor: Editor, langId: string): void {
  const language = codeLangAttr(langId);
  if (editor.isActive("codeBlock")) {
    editor.chain().focus().updateAttributes("codeBlock", { language }).run();
    return;
  }
  const applied = editor
    .chain()
    .focus()
    .setCodeBlock(language ? { language } : undefined)
    .run();
  if (!applied) {
    editor
      .chain()
      .focus()
      .insertContent({
        type: "codeBlock",
        attrs: { language },
      })
      .run();
    return;
  }
  // Ensure `Plain text` persists `language: null` explicitly.
  if (language === null && editor.isActive("codeBlock")) {
    editor
      .chain()
      .focus()
      .updateAttributes("codeBlock", { language: null })
      .run();
  }
}

/**
 * Anchored searchable Insert code block button + popover for `DocBottomBar`
 * (#6159 DoR v2 `QqhbZpVqYjMYbZS4` v2).
 */
export function InsertCodeBlockButton({
  editor,
  active,
  currentLanguage,
  mac,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  editor: Editor;
  active: boolean;
  currentLanguage: string | null;
  mac: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === "function" ? next(open) : next;
      if (controlledOnOpenChange) controlledOnOpenChange(resolved);
      else setUncontrolledOpen(resolved);
    },
    [controlledOnOpenChange, open],
  );

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(-1);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openedByTouchRef = useRef(false);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(-1);
    }
  }, [open]);

  const matches = useMemo(() => filterCodeLanguages(query), [query]);
  const selectedId = active ? normalizeCodeLang(currentLanguage) : "typescript";

  const handlePick = useCallback(
    (langId: string) => {
      setOpen(false);
      applyCodeBlockLanguage(editor, langId);
    },
    [editor, setOpen],
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      return;
    }
    if (matches.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => (i + 1) % matches.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => (i <= 0 ? matches.length - 1 : i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const picked = matches[activeIdx >= 0 ? activeIdx : 0];
      if (picked) handlePick(picked.id);
    }
  };

  useEffect(() => {
    if (activeIdx < 0 || !listRef.current) return;
    const opts =
      listRef.current.querySelectorAll<HTMLButtonElement>(".oa-cb-opt");
    opts[activeIdx]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIdx]);

  let lastGroup = "";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverAnchor asChild>
            <button
              type="button"
              className={`oa-fb-btn${open || active ? " on" : ""}`}
              aria-label="Code block"
              aria-pressed={active}
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-keyshortcuts={ariaShortcut(CODE_BLOCK_KEYS, mac)}
              data-tool="codeBlock"
              onPointerDown={(e) => {
                openedByTouchRef.current =
                  e.pointerType === "touch" || e.pointerType === "pen";
                if (e.pointerType === "mouse") e.preventDefault();
              }}
              onClick={() => setOpen((prev) => !prev)}
            >
              <SquareCode className="size-3.5" aria-hidden="true" />
            </button>
          </PopoverAnchor>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8} collisionPadding={8}>
          Code block{" "}
          <span className="oa-doc-keys">
            {shortcutText(CODE_BLOCK_KEYS, mac)}
          </span>
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        side="top"
        align="center"
        sideOffset={10}
        collisionPadding={8}
        className="oa-fb-pop-code"
        data-code-insert-popover=""
        aria-label="Insert code block"
        onOpenAutoFocus={(e) => {
          if (openedByTouchRef.current) {
            e.preventDefault();
            return;
          }
          e.preventDefault();
          searchRef.current?.focus();
        }}
      >
        <div className="oa-fb-pop-head">
          <span>Insert code block</span>
          <span className="oa-fb-menu-kbd">
            {shortcutText(CODE_BLOCK_KEYS, mac)}
          </span>
        </div>
        <input
          ref={searchRef}
          type="text"
          className="oa-cb-search"
          placeholder="Search languages..."
          aria-label="Search languages to insert"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActiveIdx(-1);
          }}
          onKeyDown={handleSearchKeyDown}
        />
        <div ref={listRef} className="oa-cb-list" role="listbox">
          {matches.length === 0 ? (
            <div className="oa-cb-empty">No matching language</div>
          ) : (
            matches.map((item, idx) => {
              const showGroup = item.group !== lastGroup;
              if (showGroup) lastGroup = item.group;
              const isSelected = item.id === selectedId;
              const isActive = idx === activeIdx;
              return (
                <Fragment key={item.id}>
                  {showGroup && <div className="oa-cb-group">{item.group}</div>}
                  <button
                    type="button"
                    className="oa-cb-opt"
                    role="option"
                    data-insert-lang={item.id}
                    aria-selected={isSelected}
                    data-active={isActive ? "true" : undefined}
                    onPointerDown={(e) => {
                      if (e.pointerType === "mouse") e.preventDefault();
                    }}
                    onClick={() => handlePick(item.id)}
                  >
                    <span>{item.label}</span>
                    <Check className="oa-cb-opt-check" aria-hidden="true" />
                  </button>
                </Fragment>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
