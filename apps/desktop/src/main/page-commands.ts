import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import type { ElectronModuleLike } from "./electron-main.ts";

export interface SettingsScopeResult {
  readonly ok: true;
  readonly redesign: boolean;
}

type Contents = InstanceType<
  ElectronModuleLike["WebContentsView"]
>["webContents"];

export function presenterUrl(source: string, target: string) {
  const from = URL.parse(source),
    to = URL.parse(target);
  if (
    !from ||
    !to ||
    !/^https?:$/.test(to.protocol) ||
    from.origin !== to.origin ||
    to.username ||
    to.password ||
    to.search
  )
    return false;
  const deck = /^\/a\/([\w-]+)(?:\/v\/[1-9]\d*|\/full)?$/.exec(from.pathname);
  const match = /^\/a\/([\w-]+)\/v\/([1-9]\d*)\/presenter$/.exec(to.pathname);
  return (
    !!deck &&
    !!match &&
    match[1] === deck[1] &&
    Number.isSafeInteger(Number(match[2])) &&
    /^#session=[\w-]{22,128}$/.test(to.hash)
  );
}

// Keep the signed, sandboxed page in place. Printing the shell unmodified
// would print the browser shortcut hint, and reloading loses live edits.
async function printPage(wc: Contents, valid: () => boolean) {
  if (!wc.printToPDF || !wc.executeJavaScript) throw new Error();
  const main = wc.mainFrame;
  const source = await wc.executeJavaScript(`(()=>{
    const root=Array.from(document.querySelectorAll(".oa-viewer")).find(v=>!v.closest("[inert]") && v.getClientRects().length);
    if(!root || document.querySelector("[data-esign-certificate]")) return;
    if(root.querySelector(".oa-doc .ProseMirror")){
      if(root.hasAttribute("data-print-doc")) return;
      root.setAttribute("data-print-doc","");
      return "doc";
    }
    return root.querySelector("iframe.oa-vframe[data-painted]")?.src;
  })()`);
  const active = () => valid() && wc.mainFrame === main;
  if (source === "doc") {
    try {
      if (!active()) throw new Error();
      return await wc.printToPDF({ printBackground: true });
    } finally {
      if (active())
        await wc.executeJavaScript(
          'document.querySelector(".oa-viewer[data-print-doc]")?.removeAttribute("data-print-doc")',
        );
    }
  }
  if (
    !active() ||
    typeof source !== "string" ||
    !wc.insertCSS ||
    !wc.removeInsertedCSS
  )
    throw new Error();
  const frame = main.frames?.find(
    (f) => f.url.split("#")[0] === source.split("#")[0],
  );
  if (!frame) throw new Error();
  // Open Slide scales its fixed canvas on resize. The screen transform can
  // be stale during print, so match the sheet and iframe to the unscaled
  // canvas and disable its transform only in print media.
  const canvas = "#os-frame.os-frame[data-osd-canvas]";
  // The viewer marks the iframe painted on hello, before the renderer
  // fetches the Markdown. Measure only after the same ready signal used by
  // server PDF export, or the first save can end at the viewport bottom.
  const size = await frame.executeJavaScript(`(async ()=>{
    const format = document.querySelector('meta[name="oa-format"]')?.content;
    const root = document.documentElement;
    if (["markdown","code","image","pdf"].includes(format) && !root.hasAttribute("data-oa-rendered")) {
      await new Promise((resolve, reject) => {
        const observer = new MutationObserver(() => {
          if (!root.hasAttribute("data-oa-rendered")) return;
          observer.disconnect();
          clearTimeout(deadline);
          resolve();
        });
        const deadline = setTimeout(() => {
          observer.disconnect();
          reject(new Error("Artifact did not finish rendering"));
        }, 12000);
        observer.observe(root, { attributes: true, attributeFilter: ["data-oa-rendered"] });
      });
    }
    const deck = document.querySelector("${canvas}");
    if (deck?.querySelector(":scope > .os-page:not([hidden])"))
      return [deck.offsetWidth, deck.offsetHeight, true];
    return [innerWidth, Math.max(innerHeight,document.documentElement.scrollHeight,document.body.scrollHeight), false];
  })()`);
  // Only accept bounded numeric dimensions from the untrusted frame.
  if (
    !active() ||
    !Array.isArray(size) ||
    size.length !== 3 ||
    typeof size[2] !== "boolean" ||
    !size
      .slice(0, 2)
      .every((n) => Number.isSafeInteger(n) && n > 0 && n <= 18000)
  )
    throw new Error();
  const [width, height, slides] = size;
  const styleId = slides ? `oa-print-${randomUUID()}` : undefined;
  const target = "iframe.oa-vframe[data-painted]";
  const key = await wc.insertCSS(
    `@media print {
    body [inert], body [inert]:has(${target}), body :not(:has(${target}),${target}) { display:none !important; }
    :is(html, body, body :has(${target}), ${target}) {
      display:block !important; position:static !important; overflow:visible !important;
      margin:0 !important; padding:0 !important; border:0 !important; transform:none !important;
      width:${width}px !important; height:${height}px !important;
      max-height:none !important; max-width:none !important;
    }
  }`,
    { cssOrigin: "user" },
  );
  try {
    if (!active() || !main.frames?.includes(frame)) throw new Error();
    if (styleId) {
      // Chromium can carry the screen's scrollbar gutters into the print
      // viewport. The centered slide then loses half a gutter on each side.
      await frame.executeJavaScript(`(()=>{
        const style = document.createElement("style");
        style.id = "${styleId}";
        style.media = "print";
        style.textContent = "html, body { overflow: hidden !important; scrollbar-gutter: auto !important; scrollbar-width: none !important; } ${canvas} { transform: none !important; transition: none !important; }";
        document.head.append(style);
      })()`);
      if (!active() || !main.frames?.includes(frame)) throw new Error();
    }
    return await wc.printToPDF({
      printBackground: true,
      pageSize: { width: width / 96, height: height / 96 },
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
    });
  } finally {
    if (styleId) {
      try {
        await frame.executeJavaScript(
          `document.getElementById("${styleId}")?.remove()`,
        );
      } catch {
        // Navigation can destroy the deck while Chromium prints.
      }
    }
    await wc.removeInsertedCSS(key);
  }
}

export async function pageCommand(
  wc: Contents,
  dialog: ElectronModuleLike["dialog"],
  valid: () => boolean,
  action: string,
  query?: string,
): Promise<SettingsScopeResult | undefined> {
  if (!valid()) return;
  switch (action) {
    case "export": {
      if (!wc.printToPDF || !dialog.showSaveDialog) throw new Error();
      const page = wc.mainFrame.url;
      const selection = await dialog.showSaveDialog({
        title: "Export current page as PDF",
        defaultPath: "Open Artifacts.pdf",
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (
        selection.canceled ||
        !selection.filePath ||
        !valid() ||
        wc.mainFrame.url !== page
      )
        return;
      const bytes = await printPage(
        wc,
        () => valid() && wc.mainFrame.url === page,
      );
      if (!valid() || wc.mainFrame.url !== page) return;
      const path = selection.filePath;
      if (!/\.pdf$/i.test(path)) throw new Error();
      // Replace the selected directory entry atomically. Never follow a
      // symlink or truncate another file through an existing hard link.
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, bytes, { mode: 0o600, flag: "wx" });
        if (valid() && wc.mainFrame.url === page) await rename(tmp, path);
      } finally {
        await unlink(tmp).catch(() => undefined);
      }
      return;
    }
    case "reload":
      wc.reload?.();
      return;
    case "in":
    case "out":
    case "reset": {
      const zoom = wc.getZoomLevel?.() ?? 0;
      wc.setZoomLevel?.(
        action === "reset"
          ? 0
          : Math.min(5, Math.max(-5, zoom + (action === "in" ? 1 : -1))),
      );
      return;
    }
    case "settings-scope": {
      const result = await wc.executeJavaScript?.(
        `(()=>{const ok=!window.dispatchEvent(new CustomEvent("oa-settings",{cancelable:true,detail:${JSON.stringify(query)}}));return ok?{ok:true,redesign:document.documentElement.dataset.oaSettingsRedesign==="1"}:{ok:false,redesign:false};})()`,
      );
      if (
        !result ||
        (typeof result === "object" &&
          result !== null &&
          "ok" in result &&
          !(result as { ok?: unknown }).ok)
      )
        throw new Error();
      return typeof result === "object" &&
        result !== null &&
        "redesign" in result
        ? {
            ok: true as const,
            redesign: Boolean((result as { redesign?: unknown }).redesign),
          }
        : undefined;
    }
    case "sidebar":
      await wc.executeJavaScript?.(
        "document.querySelector('[data-sidebar=\"trigger\"]')?.click()",
      );
      return;
    case "presenter":
      if (
        !(await wc.executeJavaScript?.(
          '!window.dispatchEvent(new Event("oa-open-presenter",{cancelable:true}))',
          true,
        ))
      )
        throw new Error();
  }
}
