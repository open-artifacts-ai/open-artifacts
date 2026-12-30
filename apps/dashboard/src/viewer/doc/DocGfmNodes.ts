import {
  type AlertType,
  isAllowedAlertType,
  isAllowedFootnoteLabel,
} from "@oa/doc-schema";
import { mergeAttributes, Node } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";

const SVG_NS = "http://www.w3.org/2000/svg";

interface AlertMeta {
  label: string;
  shapes: { tag: "circle" | "path"; attrs: Record<string, string> }[];
}

const ALERT_META: Record<AlertType, AlertMeta> = {
  note: {
    label: "Note",
    shapes: [
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "9" } },
      { tag: "path", attrs: { d: "M12 16v-4M12 8h.01" } },
    ],
  },
  tip: {
    label: "Tip",
    shapes: [
      {
        tag: "path",
        attrs: {
          d: "M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.7.5 1 1.2 1 2h6c0-.8.3-1.5 1-2A7 7 0 0 0 12 2z",
        },
      },
    ],
  },
  important: {
    label: "Important",
    shapes: [
      {
        tag: "path",
        attrs: {
          d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
        },
      },
      { tag: "path", attrs: { d: "M12 7v4M12 14h.01" } },
    ],
  },
  warning: {
    label: "Warning",
    shapes: [
      {
        tag: "path",
        attrs: {
          d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z",
        },
      },
      { tag: "path", attrs: { d: "M12 9v4M12 17h.01" } },
    ],
  },
  caution: {
    label: "Caution",
    shapes: [
      {
        tag: "path",
        attrs: {
          d: "M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86z",
        },
      },
      { tag: "path", attrs: { d: "M12 8v4M12 16h.01" } },
    ],
  },
};

function createAlertIconSvg(kind: AlertType): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const shape of ALERT_META[kind].shapes) {
    const el = document.createElementNS(SVG_NS, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs)) {
      el.setAttribute(k, v);
    }
    svg.appendChild(el);
  }
  return svg;
}

/**
 * NodeView for `blockquote`: renders a plain `<blockquote>` when `attrs.alert`
 * is null, or a DoR GitHub alert callout with non-editable icon + uppercase
 * label header outside `contentDOM` so prose edits and Yjs round-trip cleanly.
 */
export function createAlertBlockquoteNodeView(node: PMNode): NodeView {
  const rawAlert = node.attrs.alert;
  const alert: AlertType | null =
    typeof rawAlert === "string" && isAllowedAlertType(rawAlert)
      ? rawAlert
      : null;

  const blockquote = document.createElement("blockquote");
  if (!alert) {
    return {
      dom: blockquote,
      contentDOM: blockquote,
      update(updated: PMNode) {
        if (updated.type !== node.type) return false;
        const next = updated.attrs.alert;
        return !(typeof next === "string" && isAllowedAlertType(next));
      },
    };
  }

  blockquote.className = `oa-alert ${alert}`;
  blockquote.setAttribute("data-alert", alert);

  const title = document.createElement("div");
  title.className = "oa-alert-title";
  title.contentEditable = "false";
  title.appendChild(createAlertIconSvg(alert));
  const label = document.createElement("span");
  label.textContent = ALERT_META[alert].label;
  title.appendChild(label);

  const body = document.createElement("div");
  body.className = "oa-alert-body";

  blockquote.appendChild(title);
  blockquote.appendChild(body);

  return {
    dom: blockquote,
    contentDOM: body,
    update(updated: PMNode) {
      if (updated.type !== node.type) return false;
      return updated.attrs.alert === alert;
    },
    ignoreMutation(mutation) {
      if (mutation.type === "selection") return false;
      return !body.contains(mutation.target);
    },
  };
}

function scrollToDocFootnote(fromEl: HTMLElement, selector: string) {
  const prose = fromEl.closest(".oa-doc-prose");
  const target = prose?.querySelector<HTMLElement>(selector);
  target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

export const DocFootnoteDef = Node.create({
  name: "footnoteDef",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes: () => ({
    label: {
      default: "1",
      parseHTML: (el: HTMLElement) => {
        const v = el.getAttribute("data-footnote-def") ?? "1";
        return isAllowedFootnoteLabel(v) ? v : "1";
      },
      renderHTML: (attrs: Record<string, unknown>) => {
        const v = String(attrs.label ?? "1");
        return { "data-footnote-def": isAllowedFootnoteLabel(v) ? v : "1" };
      },
    },
  }),
  parseHTML: () => [{ tag: "div[data-footnote-def]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "div",
    mergeAttributes({ class: "oa-footnote-def" }, HTMLAttributes),
    0,
  ],
  addNodeView() {
    return ({ node }) => {
      const safeLabel = (n: PMNode) => {
        const raw = String(n.attrs.label ?? "1");
        return isAllowedFootnoteLabel(raw) ? raw : "1";
      };
      let label = safeLabel(node);

      const root = document.createElement("div");
      root.className = "oa-footnote-def";
      root.setAttribute("data-footnote-def", label);

      const num = document.createElement("span");
      num.className = "oa-footnote-num";
      num.contentEditable = "false";
      num.textContent = `${label}.`;

      const body = document.createElement("div");
      body.className = "oa-footnote-body";

      const backref = document.createElement("button");
      backref.type = "button";
      backref.className = "oa-footnote-backref";
      backref.contentEditable = "false";
      backref.setAttribute("aria-label", "Back to content");
      backref.title = "Back to content";
      backref.textContent = "↩";
      backref.addEventListener("mousedown", (e) => e.preventDefault());
      backref.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        scrollToDocFootnote(root, `[data-footnote-ref="${CSS.escape(label)}"]`);
      });

      root.appendChild(num);
      root.appendChild(body);
      root.appendChild(backref);

      return {
        dom: root,
        contentDOM: body,
        update(updated: PMNode) {
          if (updated.type !== node.type) return false;
          const next = safeLabel(updated);
          if (next !== label) {
            label = next;
            root.setAttribute("data-footnote-def", label);
            num.textContent = `${label}.`;
          }
          return true;
        },
        stopEvent(event: Event) {
          return (
            event.target instanceof globalThis.Node &&
            backref.contains(event.target)
          );
        },
        ignoreMutation(mutation) {
          if (mutation.type === "selection") return false;
          return !body.contains(mutation.target);
        },
      };
    };
  },
});

export const DocFootnoteRef = Node.create({
  name: "footnoteRef",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,
  addAttributes: () => ({
    label: {
      default: "1",
      parseHTML: (el: HTMLElement) => {
        const v = el.getAttribute("data-footnote-ref") ?? "1";
        return isAllowedFootnoteLabel(v) ? v : "1";
      },
      renderHTML: (attrs: Record<string, unknown>) => {
        const v = String(attrs.label ?? "1");
        return { "data-footnote-ref": isAllowedFootnoteLabel(v) ? v : "1" };
      },
    },
  }),
  parseHTML: () => [{ tag: "sup[data-footnote-ref]" }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const raw = String(node.attrs.label ?? "1");
    const label = isAllowedFootnoteLabel(raw) ? raw : "1";
    return [
      "sup",
      mergeAttributes({ class: "oa-footnote-ref" }, HTMLAttributes),
      ["a", { href: `#fn-${label}`, tabindex: "-1" }, label],
    ];
  },
  addNodeView() {
    return ({ node }) => {
      const safeLabel = (n: PMNode) => {
        const raw = String(n.attrs.label ?? "1");
        return isAllowedFootnoteLabel(raw) ? raw : "1";
      };
      let label = safeLabel(node);

      const sup = document.createElement("sup");
      sup.className = "oa-footnote-ref";
      sup.setAttribute("data-footnote-ref", label);

      const link = document.createElement("a");
      link.href = `#fn-${label}`;
      link.tabIndex = -1;
      link.textContent = label;
      link.addEventListener("click", (e) => {
        e.preventDefault();
        scrollToDocFootnote(sup, `[data-footnote-def="${CSS.escape(label)}"]`);
      });
      sup.appendChild(link);

      return {
        dom: sup,
        update(updated: PMNode) {
          if (updated.type !== node.type) return false;
          const next = safeLabel(updated);
          if (next !== label) {
            label = next;
            sup.setAttribute("data-footnote-ref", label);
            link.href = `#fn-${label}`;
            link.textContent = label;
          }
          return true;
        },
        stopEvent(event: Event) {
          return event.type === "click";
        },
      };
    };
  },
});
