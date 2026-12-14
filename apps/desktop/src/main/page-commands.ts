import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import type { ElectronModuleLike } from "./electron-main.ts";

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

export async function pageCommand(
  wc: Contents,
  dialog: ElectronModuleLike["dialog"],
  valid: () => boolean,
  action: string,
  query?: string,
) {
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
      const bytes = await wc.printToPDF({ printBackground: true });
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
    case "find":
      if (query) wc.findInPage?.(query);
      else wc.stopFindInPage?.("clearSelection");
      return;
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
