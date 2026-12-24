import { captureDomDocument } from "./lib/dom-capture.ts";
import { detectRawFileType } from "./lib/file-capture.ts";

export type TabCapturePayload =
  | {
      kind: "raw";
      contentType: string | null;
      title: string;
    }
  | {
      kind: "html";
      title: string;
      html: string;
      sourceUrl: string;
    };

async function runTabCapture(): Promise<TabCapturePayload> {
  const contentType = document.contentType || null;
  const detectedRaw = detectRawFileType(document.URL, contentType);
  if (detectedRaw) {
    return {
      kind: "raw",
      contentType,
      title: (document.title || "").trim(),
    };
  }

  const captured = await captureDomDocument(document, {
    baseUrl: document.URL,
  });
  return {
    kind: "html",
    title: captured.title,
    html: captured.html,
    sourceUrl: captured.sourceUrl,
  };
}

export type MarkdownClipPayload = {
  title: string;
  sourceUrl: string;
  html: string;
  selectionText: string;
  mode: "article" | "selection";
  capturedAt: string;
};

function readSelectionHtml(): { html: string; text: string } | null {
  if (typeof window === "undefined" || !window.getSelection) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const container = document.createElement("div");
  for (let i = 0; i < sel.rangeCount; i += 1) {
    container.appendChild(sel.getRangeAt(i).cloneContents());
  }
  return { html: container.innerHTML, text };
}

function runMarkdownClip(options?: {
  selectionOnly?: boolean;
}): MarkdownClipPayload {
  const capturedAt = new Date().toISOString();
  const selection = readSelectionHtml();
  const title = (document.title || "").trim();
  const sourceUrl = document.URL;

  if (selection && (options?.selectionOnly || selection.text.length > 0)) {
    return {
      title,
      sourceUrl,
      html: selection.html,
      selectionText: selection.text,
      mode: "selection",
      capturedAt,
    };
  }

  const rootEl =
    document.querySelector("article") ??
    document.querySelector("main") ??
    document.querySelector('[role="main"]') ??
    document.body ??
    document.documentElement;

  return {
    title,
    sourceUrl,
    html: rootEl?.outerHTML ?? "",
    selectionText: "",
    mode: "article",
    capturedAt,
  };
}

const host = globalThis as typeof globalThis & {
  __oaCaptureTabPage?: () => Promise<TabCapturePayload>;
  __oaClipTabMarkdown?: (options?: {
    selectionOnly?: boolean;
  }) => MarkdownClipPayload;
};
host.__oaCaptureTabPage = runTabCapture;
host.__oaClipTabMarkdown = runMarkdownClip;
