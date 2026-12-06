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

(
  globalThis as typeof globalThis & {
    __oaCaptureTabPage?: () => Promise<TabCapturePayload>;
  }
).__oaCaptureTabPage = runTabCapture;
