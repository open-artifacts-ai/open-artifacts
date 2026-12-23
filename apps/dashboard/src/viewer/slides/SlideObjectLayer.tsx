import {
  SLIDE_EDIT_HEX_RE,
  SLIDE_EDIT_MIN,
  type SlideEditObject,
} from "@oa/shared";
import { Undo2 } from "lucide-react";
import {
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { SlideCorner, SlideObjects } from "./useSlideObjects";

/** The design's six colours. */
const SWATCHES = [
  ["#172420", "Ink"],
  ["#f6f2e7", "Paper"],
  ["#f24f2e", "Orange"],
  ["#1743b3", "Blue"],
  ["#ffc94b", "Yellow"],
  ["#9fc6ab", "Green"],
] as const;
const CORNERS: readonly SlideCorner[] = ["nw", "ne", "sw", "se"];
/** Less than this is a click with a shaky hand, not a drag. */
const DRAG_PX = 3;
const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowUp: [0, -1],
  ArrowRight: [1, 0],
  ArrowDown: [0, 1],
};
const PHONE = "(max-width: 600px)";
/** The largest position or size the slide frame accepts. */
const FAR = 100_000;

interface Drag {
  id: number;
  x: number;
  y: number;
  corner: SlideCorner | null;
  /** The object's box when the drag began; null until the frame has said what was hit. */
  from: { x: number; y: number; w: number; h: number } | null;
  /** The object that was already selected. */
  before: string | null;
  scale: number;
  changed: boolean;
  last: { x: number; y: number };
  frame: number;
}
type Menu = "shape" | "move" | "size" | "color" | null;

function usePhone() {
  const [phone, setPhone] = useState(
    () => typeof matchMedia === "function" && matchMedia(PHONE).matches,
  );
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const q = matchMedia(PHONE);
    const on = () => setPhone(q.matches);
    on();
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return phone;
}

function Tool({
  label,
  tip = label,
  children,
  ...props
}: {
  label: string;
  tip?: string;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  onClick: () => void;
  "aria-expanded"?: boolean;
  "data-slide-object-tool"?: string;
}) {
  return (
    <button type="button" aria-label={tip} title={tip} {...props}>
      {children ?? label}
    </button>
  );
}

/** Two numbers, applied together. */
function Pair({
  names,
  values,
  min,
  onApply,
}: {
  names: readonly [string, string];
  values: readonly [number, number];
  min: number;
  onApply: (a: number, b: number) => void;
}) {
  const [a, setA] = useState(String(values[0]));
  const [b, setB] = useState(String(values[1]));
  // Arrow buttons beside the fields change the numbers too.
  useEffect(() => setA(String(values[0])), [values[0]]);
  useEffect(() => setB(String(values[1])), [values[1]]);
  const x = Number(a);
  const y = Number(b);
  const ok = a.trim() !== "" && b.trim() !== "" && Number.isFinite(x + y);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const fit = (v: number) => Math.max(min, Math.min(FAR, v));
        if (ok) onApply(fit(x), fit(y));
      }}
    >
      {[[names[0], a, setA] as const, [names[1], b, setB] as const].map(
        ([name, value, set]) => (
          <label key={name}>
            <span>{name}</span>
            <input
              type="number"
              value={value}
              onChange={(e) => set(e.target.value)}
            />
          </label>
        ),
      )}
      <button type="submit" disabled={!ok}>
        Apply
      </button>
    </form>
  );
}

function ColorMenu({
  color,
  onPick,
}: {
  color: string;
  onPick: (color: string) => void;
}) {
  const [value, setValue] = useState(color);
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {SWATCHES.map(([hex, name]) => (
        <button
          key={hex}
          type="button"
          className="dot"
          style={{ background: hex }}
          aria-label={`${name} ${hex}`}
          title={hex}
          onClick={() => onPick(hex)}
        />
      ))}
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (SLIDE_EDIT_HEX_RE.test(value)) return onPick(value.toLowerCase());
          input.current?.setCustomValidity("Enter # and six hex digits.");
          input.current?.reportValidity();
        }}
      >
        <input
          ref={input}
          value={value}
          maxLength={7}
          spellCheck={false}
          aria-label="Hex color"
          onChange={(e) => {
            e.target.setCustomValidity("");
            setValue(e.target.value);
          }}
        />
        <button type="submit">Apply</button>
      </form>
    </>
  );
}

/**
 * #5257: the toolbar, outline and corners over the real slide frame. It sits on
 * top of the frame and never adds anything to the slide. Every position comes
 * from the frame's own measurements.
 */
export function SlideObjectLayer({
  objects,
  iframe,
}: {
  objects: SlideObjects;
  iframe: HTMLIFrameElement | null;
}) {
  const {
    state,
    selected,
    typing,
    canEdit,
    busy,
    canUndo,
    select,
    preview,
    commit,
    cancel,
    apply,
    moveBy,
    insert,
    remove,
    undo,
    type,
  } = objects;
  const phone = usePhone();
  const surface = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  const menuEl = useRef<HTMLDivElement>(null);
  const toolsEl = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<Menu>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<Drag | null>(null);
  /** The frame answers a click a moment later; a quick second click waits for it. */
  const hit = useRef<Promise<SlideEditObject | null>>(Promise.resolve(null));

  const selectedPath = selected?.path ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a menu belongs to the object it was opened for
  useEffect(() => setMenu((m) => (m === "shape" ? m : null)), [selectedPath]);
  useEffect(() => {
    if (!canEdit || typing) setMenu(null);
  }, [canEdit, typing]);
  useEffect(() => {
    if (menu) menuEl.current?.querySelector<HTMLElement>("button")?.focus();
  }, [menu]);

  /** A menu or button about to go away hands the keyboard on, so it is never lost. */
  const focusSelection = () =>
    (outline.current ?? surface.current)?.focus({ preventScroll: true });
  const focusTool = (name: string) => {
    const tool = toolsEl.current?.querySelector<HTMLElement>(
      `[data-slide-object-tool="${name}"]:enabled`,
    );
    if (tool) tool.focus({ preventScroll: true });
    else focusSelection();
  };
  const closeMenu = () => {
    if (menu) focusTool(menu);
    setMenu(null);
  };
  /** Undo reloads the slide: give the keyboard back to the button after it. */
  const undoing = useRef(false);
  const onUndo = useRef(false);
  useEffect(() => {
    if (!canEdit || busy || !undoing.current) return;
    undoing.current = false;
    const at = document.activeElement;
    if (!at || at === document.body || at === outline.current)
      focusTool("undo");
    onUndo.current = true;
  });
  const hadSelection = useRef(false);
  useEffect(() => {
    if (!canEdit) return;
    // A deleted object takes its outline and tools with it.
    if (
      hadSelection.current &&
      !selectedPath &&
      document.activeElement === document.body
    )
      surface.current?.focus({ preventScroll: true });
    hadSelection.current = !!selectedPath;
  }, [selectedPath, canEdit]);

  // A newly selected object, and one whose text was just typed, takes the
  // keyboard, unless it is busy somewhere else on the page.
  useLayoutEffect(() => {
    if (!selectedPath || typing) return;
    const at = document.activeElement;
    // What Undo put back is selected again, but the keyboard stays on Undo.
    const stay = onUndo.current && !!at?.closest(".undo");
    onUndo.current = false;
    if (stay) return;
    if (
      !at ||
      at === document.body ||
      at === iframe ||
      surface.current?.parentElement?.contains(at)
    )
      outline.current?.focus({ preventScroll: true });
  }, [selectedPath, typing, iframe]);

  const point = (e: { clientX: number; clientY: number }) => {
    const r = surface.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    const k =
      iframe?.offsetWidth && r.width > 0 ? r.width / iframe.offsetWidth : 1;
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k };
  };
  /** Screen pixels per slide pixel. */
  const scale = state && state.deck.w > 0 ? state.page.w / state.deck.w : 1;

  const follow = (d: Drag) => {
    if (!d.from || !d.changed) return;
    const dx = Math.round((d.last.x - d.x) / d.scale);
    const dy = Math.round((d.last.y - d.y) / d.scale);
    if (!d.corner) preview({ op: "move", x: d.from.x + dx, y: d.from.y + dy });
    else
      preview({
        op: "size",
        corner: d.corner,
        w: Math.max(1, d.from.w + (d.corner.endsWith("e") ? dx : -dx)),
        h: Math.max(1, d.from.h + (d.corner.startsWith("s") ? dy : -dy)),
      });
  };
  const endDrag = useCallback(() => {
    const d = drag.current;
    if (!d) return null;
    cancelAnimationFrame(d.frame);
    drag.current = null;
    setDragging(false);
    if (surface.current?.hasPointerCapture?.(d.id))
      surface.current.releasePointerCapture(d.id);
    return d;
  }, []);
  const cancelDrag = useCallback(() => {
    if (endDrag()?.changed) cancel();
  }, [endDrag, cancel]);

  // The slide can stop being editable under a drag, with no pointer event to say so.
  const editable = canEdit && !typing && state !== null;
  useEffect(() => {
    if (!editable) cancelDrag();
  }, [editable, cancelDrag]);
  useEffect(() => () => void endDrag(), [endDrag]);

  const onPointerDown = (e: ReactPointerEvent) => {
    if (!canEdit || typing || busy || e.button !== 0 || drag.current) return;
    e.preventDefault();
    setMenu(null);
    onUndo.current = false;
    surface.current?.setPointerCapture?.(e.pointerId);
    const at = point(e);
    const corner = ((e.target as HTMLElement).closest?.<HTMLElement>(
      "[data-corner]",
    )?.dataset.corner ?? null) as SlideCorner | null;
    const d: Drag = {
      id: e.pointerId,
      ...at,
      corner,
      from: corner && selected ? selected.deck : null,
      before: selectedPath,
      scale,
      changed: false,
      last: at,
      frame: 0,
    };
    drag.current = d;
    if (corner) return;
    hit.current = select(at);
    void hit.current.then((found) => {
      if (!found) {
        surface.current?.focus({ preventScroll: true });
        if (drag.current === d) endDrag();
        return;
      }
      d.from = found.deck;
      if (drag.current === d) follow(d);
    });
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    d.last = point(e);
    if (!d.changed) {
      if (Math.hypot(d.last.x - d.x, d.last.y - d.y) < DRAG_PX) return;
      d.changed = true;
      setDragging(true);
    }
    if (d.frame) return;
    d.frame = requestAnimationFrame(() => {
      d.frame = 0;
      follow(d);
    });
  };
  const onPointerUp = (e: ReactPointerEvent) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current.last = point(e);
    const d = endDrag();
    if (!d) return;
    if (d.changed) {
      const finish = () => {
        if (!d.from) return;
        follow(d);
        void commit();
      };
      // A flick can end before the frame has said what was under the finger.
      if (d.from) finish();
      else void hit.current.then(finish);
      return;
    }
    // A second tap on text starts typing; a mouse double-clicks.
    if (d.corner || e.pointerType === "mouse") return;
    void hit.current.then((found) => {
      if (found && found.path === d.before) startTyping(found, d.last);
    });
  };
  const startTyping = (
    object: SlideEditObject | null,
    at?: { x: number; y: number },
  ) => {
    if (!object?.can.text) return;
    iframe?.focus({ preventScroll: true });
    void type(true, at);
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e) => {
    if (e.defaultPrevented || !canEdit || typing) return;
    const t = e.target instanceof HTMLElement ? e.target : null;
    const inside = !!t && !!surface.current?.parentElement?.contains(t);
    if (!inside && t && t !== document.body) return;
    const field = !!t?.closest("input, textarea, select, [contenteditable]");
    if (e.key === "Escape") {
      if (drag.current) cancelDrag();
      else if (menu) closeMenu();
      else if (selected) void select(null);
      else return;
      e.preventDefault();
      return;
    }
    if (field || busy) return;
    if (
      (e.metaKey || e.ctrlKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "z"
    ) {
      e.preventDefault();
      void undo();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || !selected || drag.current) return;
    if (t?.closest("button")) return;
    const arrow = ARROWS[e.key];
    if (arrow) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      moveBy(arrow[0] * step, arrow[1] * step);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      void remove();
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  if (!state) return null;

  const toggle = (next: Menu) => setMenu((m) => (m === next ? null : next));
  const add = (kind: "text" | "rectangle" | "ellipse") => {
    setMenu(null);
    void insert(kind);
  };
  const box = selected?.view;
  const size = surface.current?.getBoundingClientRect();
  const min = phone ? 88 : 48;
  const deckBox = selected && {
    x: Math.round(selected.deck.x),
    y: Math.round(selected.deck.y),
    w: Math.round(selected.deck.w),
    h: Math.round(selected.deck.h),
  };
  /** Keep a corner's middle at least 12px inside the frame. */
  const keepIn = (v: number, start: number, room: number) =>
    Math.max(12 - start, Math.min(v, room - 12 - start));

  return (
    <>
      {canEdit && (
        <div
          ref={toolsEl}
          className="oa-slide-tools"
          role="toolbar"
          aria-label="Slide objects"
          data-slide-objects-toolbar=""
        >
          {typing ? (
            <>
              <span>Editing text</span>
              <Tool label="Done" onClick={() => void type(false)} />
            </>
          ) : (
            <>
              <Tool
                label="Undo"
                className="undo"
                disabled={busy || !canUndo}
                onClick={() => {
                  undoing.current = true;
                  setMenu(null);
                  void undo();
                }}
                data-slide-object-tool="undo"
              >
                <Undo2 className="size-4" aria-hidden="true" />
              </Tool>
              <i aria-hidden="true" />
              <Tool
                label="T Text"
                tip="Insert text"
                disabled={busy}
                onClick={() => add("text")}
                data-slide-object-tool="text"
              >
                T<span className="more"> Text</span>
              </Tool>
              <Tool
                label="Shape"
                tip="Insert shape"
                disabled={busy}
                aria-expanded={menu === "shape"}
                onClick={() => toggle("shape")}
                data-slide-object-tool="shape"
              />
              {selected && (
                <>
                  <i aria-hidden="true" />
                  {selected.kind === "text" && (
                    <Tool
                      label="Edit"
                      tip="Edit text"
                      disabled={busy || !selected.can.text}
                      onClick={() => startTyping(selected)}
                    />
                  )}
                  <Tool
                    label="Move"
                    disabled={busy || !selected.can.move}
                    aria-expanded={menu === "move"}
                    onClick={() => toggle("move")}
                    data-slide-object-tool="move"
                  />
                  <Tool
                    label="Size"
                    disabled={busy || !selected.can.size}
                    aria-expanded={menu === "size"}
                    onClick={() => toggle("size")}
                    data-slide-object-tool="size"
                  />
                  <Tool
                    label="Color"
                    disabled={busy || !selected.can.color}
                    aria-expanded={menu === "color"}
                    onClick={() => toggle("color")}
                    data-slide-object-tool="color"
                  />
                  <Tool
                    label="Delete"
                    tip="Delete object"
                    className="del"
                    disabled={busy}
                    onClick={() => void remove()}
                  />
                </>
              )}
            </>
          )}
        </div>
      )}
      {canEdit && menu && (menu === "shape" || selected) && (
        // biome-ignore lint/a11y/useSemanticElements: a small popover of buttons, not a set of form fields
        <div
          ref={menuEl}
          className="oa-slide-menu"
          role="group"
          aria-label={`${menu[0]?.toUpperCase()}${menu.slice(1)} options`}
          data-slide-object-menu={menu}
        >
          {menu === "shape" && (
            <>
              <Tool label="Rectangle" onClick={() => add("rectangle")} />
              <Tool label="Ellipse" onClick={() => add("ellipse")} />
            </>
          )}
          {menu === "color" && selected?.color && (
            <ColorMenu
              color={selected.color}
              onPick={(color) => {
                focusSelection();
                setMenu(null);
                void apply({ op: "color", color });
              }}
            />
          )}
          {menu === "move" && deckBox && (
            <Pair
              names={["X", "Y"]}
              values={[deckBox.x, deckBox.y]}
              min={-FAR}
              onApply={(x, y) => {
                focusSelection();
                setMenu(null);
                void apply({ op: "move", x, y });
              }}
            />
          )}
          {menu === "size" && deckBox && (
            <Pair
              names={["W", "H"]}
              values={[deckBox.w, deckBox.h]}
              min={0}
              onApply={(w, h) => {
                focusSelection();
                setMenu(null);
                void apply({
                  op: "size",
                  corner: "se",
                  w: Math.max(SLIDE_EDIT_MIN.w, w),
                  h: Math.max(SLIDE_EDIT_MIN.h, h),
                });
              }}
            />
          )}
          <Tool label="Close" onClick={closeMenu} />
          {menu === "move" &&
            (
              [
                ["←", "left", -1, 0],
                ["↑", "up", 0, -1],
                ["↓", "down", 0, 1],
                ["→", "right", 1, 0],
              ] as const
            ).map(([label, way, x, y]) => (
              <Tool
                key={way}
                label={label}
                tip={`Move ${way}`}
                onClick={() => moveBy(x, y)}
              />
            ))}
        </div>
      )}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: pointer access to the slide under it; the toolbar and arrow keys do the same without a pointer */}
      <div
        ref={surface}
        className="oa-slide-objects"
        data-slide-objects=""
        data-typing={typing ? "" : undefined}
        data-dragging={dragging ? "" : undefined}
        tabIndex={-1}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={cancelDrag}
        onDoubleClick={(e) => {
          if (busy) return;
          const at = point(e);
          void hit.current.then((found) => startTyping(found, at));
        }}
      >
        {canEdit && !typing && selected && box && (
          // biome-ignore lint/a11y/useSemanticElements: an outline that moves with the arrow keys, not a set of fields
          <div
            ref={outline}
            role="group"
            className="oa-slide-outline"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys move the object from here
            tabIndex={0}
            aria-label={`Selected ${selected.kind}`}
            aria-roledescription="slide object"
            data-slide-selected={selected.elId ?? ""}
            style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
          >
            {selected.can.size &&
              size &&
              box.w >= min &&
              box.h >= min &&
              CORNERS.map((c) => (
                <span
                  key={c}
                  className="oa-slide-knob"
                  data-corner={c}
                  style={{
                    left: keepIn(
                      c.endsWith("e") ? box.w : 0,
                      box.x,
                      size.width,
                    ),
                    top: keepIn(
                      c.startsWith("s") ? box.h : 0,
                      box.y,
                      size.height,
                    ),
                    cursor:
                      c === "nw" || c === "se" ? "nwse-resize" : "nesw-resize",
                  }}
                />
              ))}
            {dragging && deckBox && (
              <span className="oa-slide-measure">
                {deckBox.w} × {deckBox.h} · {deckBox.x}, {deckBox.y}
              </span>
            )}
          </div>
        )}
      </div>
    </>
  );
}
