import type { Node } from "prosemirror-model";
import * as Y from "yjs";

/** Only server-issued edit ranges may use the known root's block boundaries. */
export function resolvePosition(
  doc: Node,
  ydoc: Y.Doc,
  fragment: Y.XmlFragment,
  rel: Y.RelativePosition,
  blocks = false,
): number | null {
  if (
    rel.tname !== null &&
    !(blocks && rel.tname === "default" && ydoc.share.has("default"))
  )
    return null;
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, ydoc);
  if (!abs) return null;
  function visit(
    node: Node,
    parent: Y.XmlFragment,
    start: number,
  ): number | null {
    let pos = start,
      index = 0;
    let pmIndex = 0;
    for (const child of parent.toArray()) {
      if (blocks && abs?.type === parent && abs.index === index) return pos;
      if (child instanceof Y.XmlText) {
        if (child === abs?.type) return pos + abs.index;
        pos += child.length;
      } else if (child instanceof Y.XmlElement) {
        const pm = node.isTextblock
          ? node.nodeAt(pos - start)
          : node.maybeChild(pmIndex++);
        if (!pm) return null;
        if (!pm.isLeaf) {
          const result = visit(pm, child, pos + 1);
          if (result !== null) return result;
        }
        pos += pm.nodeSize;
      } else return null;
      index++;
    }
    return blocks && abs?.type === parent && abs.index === index ? pos : null;
  }
  return visit(doc, fragment, 0);
}
