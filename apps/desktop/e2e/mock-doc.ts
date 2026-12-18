import { applyMarkdownToYDoc } from "@oa/local-sync";
import * as Y from "yjs";

export function mockDocState(markdown: string) {
  const doc = new Y.Doc();
  try {
    applyMarkdownToYDoc(doc, markdown);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}
