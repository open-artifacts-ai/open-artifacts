import {
  DESIGN_ASSET,
  DESIGN_BOARDS,
  DESIGN_HYBRID_CSS,
  DESIGN_PREVIEW,
  DESIGN_SOURCE,
  DESIGN_SURFACE_CSS,
  type DesignSource,
  DesignSourceSchema,
  designArtboardPreset,
  designBoardPath,
  designElementStyles,
  designHtmlFilePath,
  designHtmlServedPath,
  designMark,
  type EffectiveDesignNode,
  isDesignHtmlArtboard,
  projectDesignComponents,
} from "@oa/shared";

export function initialDesign(template?: "sample" | "blank"): DesignSource {
  const field = <T>(value: T) => ({ value, revision: crypto.randomUUID() });
  return DesignSourceSchema.parse({
    renderer: "html-v1",
    ...(template === "blank"
      ? { native: { layout: field([]), elements: {} } }
      : {}),
    fields: {
      "welcome.heading.title": field("Plan your next release"),
      "review.heading.title": field("Review the release"),
      "welcome.action.label": field("Open checklist"),
      "review.action.label": field("Review checklist"),
      "component.button.corner": field(10),
      "token.spacing": field(20),
      "asset.mark": field("sun"),
    },
  });
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char] ?? char,
  );

const page = (title: string, css: string, body: string) =>
  `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="oa-format" content="design">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <style>${css}</style>
</head>
<body>
${body}
</body>
</html>
`;

export function renderDesign(source: DesignSource) {
  if (source.native) return renderNative(source, source.native);
  const f = source.fields;
  const spacing = f["token.spacing"].value;
  const files: Record<string, string> = {
    [DESIGN_SOURCE]: JSON.stringify(source, null, 2),
    [DESIGN_ASSET]: designMark(f["asset.mark"].value),
  };
  for (const board of DESIGN_BOARDS) {
    const title = escapeHtml(f[`${board}.heading.title`].value);
    const label = escapeHtml(f[`${board}.action.label`].value);
    const description =
      board === "welcome"
        ? "Gather the work that needs to ship."
        : "Check the details before you share.";
    files[designBoardPath(board)] = page(
      title,
      `
    body { margin: 0; color: #15181c; background: #fff; font: 1rem system-ui; }
    main {
      display: grid;
      justify-items: start;
      align-content: center;
      box-sizing: border-box;
      min-height: 100svh;
      --board-spacing: ${spacing}px;
      gap: var(--board-spacing);
      padding: clamp(1rem, 6vw, 3rem);
    }
    h1 { font-size: clamp(1.5rem, 6vw, 2.75rem); line-height: 1.1; margin: 0; max-width: 16ch; overflow-wrap: anywhere; }
    p { margin: 0; color: #454c56; }
    button {
      font: inherit;
      color: white;
      background: #15181c;
      border: 0;
      border-radius: ${f["component.button.corner"].value}px;
      padding: .65em 1em;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
  `,
      `  <main id="${board}">
    <img src="mark.svg" alt="" width="48" height="48">
    <h1 id="heading">${title}</h1>
    <p>${description}</p>
    <button id="action" data-design-component="button" type="button">${label}</button>
  </main>`,
    );
  }
  files[DESIGN_PREVIEW] = page(
    "Design boards",
    "body{font:1rem system-ui;margin:0;padding:1rem;background:#eef0f3;color:#15181c}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr));gap:1rem}h1{font-size:1.125rem;margin:0 0 1rem}h2{font-size:.875rem;font-weight:600;margin:0 0 .5rem}iframe{display:block;box-sizing:border-box;width:100%;height:21rem;border:1px solid #bec4cd;border-radius:.5rem;background:white}",
    `<h1>Design boards</h1><main>${DESIGN_BOARDS.map((board) => {
      const html = files[designBoardPath(board)] ?? "";
      return `<section><h2>${board === "welcome" ? "Welcome" : "Review"}</h2><iframe title="${board} board" sandbox srcdoc="${escapeHtml(html)}"></iframe></section>`;
    }).join("")}</main>`,
  );
  return files;
}

function renderElements(
  elements: readonly EffectiveDesignNode[],
  standalone: boolean,
  surface: boolean,
  hybrid: boolean,
  parentId?: string,
  parentDirection?: "row" | "column",
): string {
  return elements
    .filter(({ layer }) => layer.parentId === parentId)
    .map(({ layer: element, label: text, appearance }) => {
      const label = escapeHtml(text);
      const style = Object.entries(
        designElementStyles(
          element.kind,
          appearance,
          parentDirection,
          element.placement,
        ),
      )
        .map(
          ([key, value]) =>
            `${key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}:${value}`,
        )
        .join(";");
      const attrs = `id="element-${element.id}" data-design-element="${element.id}"${hybrid ? ` data-design-kind="${element.kind}"` : ""}${element.placement ? " data-design-free" : ""}${surface ? ` data-surface-layer="${element.kind}"` : ""}${style ? ` style="${style}"` : ""}`;
      switch (element.kind) {
        case "heading":
          return `<h1 ${attrs}>${label}</h1>`;
        case "text":
          return `<p ${attrs}>${label}</p>`;
        case "container":
          return `<div ${attrs} data-container>${renderElements(elements, standalone, surface, hybrid, element.id, appearance?.direction ?? "column")}</div>`;
        case "rectangle":
        case "ellipse":
          return `<div ${attrs} aria-hidden="true"></div>`;
        case "input":
          if (surface || element.placement)
            return `<div ${attrs}><input type="text" aria-label="${label}" placeholder="${label}"></div>`;
          return `<input ${attrs} type="text" aria-label="${label}" placeholder="${label}" >`;
        case "image":
          return `<div ${attrs}><img src="${appearance?.image?.replace(/^design\//, "") ?? `mark-${appearance?.asset ?? "sun"}.svg`}" alt="${label}"></div>`;
        case "button":
          return element.targetBoardId
            ? `<a ${attrs} data-action href="${standalone ? `${element.targetBoardId}.html` : `#board-${element.targetBoardId}`}">${label}</a>`
            : `<button ${attrs} data-action type="button">${label}</button>`;
        default:
          throw new Error("Unsupported Design element");
      }
    })
    .join("");
}

function renderNative(
  source: DesignSource,
  native: NonNullable<DesignSource["native"]>,
) {
  const files: Record<string, string> = {
    [DESIGN_SOURCE]: JSON.stringify(source, null, 2),
    [DESIGN_ASSET]: designMark(source.fields["asset.mark"].value),
  };
  // Referenced files are carried by the version plan; only legacy inline ones are re-emitted.
  for (const [src, html] of Object.entries(native.html?.value ?? {}))
    if (typeof html === "string") files[designHtmlFilePath(src)] = html;
  const projection = projectDesignComponents(native);
  const boardList = native.layout.value.flatMap(({ boards }) => boards);
  const hasFreeLayers = (boardId: string) =>
    projection.board(boardId).some(({ layer }) => layer.placement);
  for (const asset of ["sun", "moon"] as const) {
    if (
      boardList.some(({ id }) =>
        projection
          .board(id)
          .some(
            ({ layer, appearance }) =>
              layer.kind === "image" &&
              !appearance?.image &&
              (appearance?.asset ?? "sun") === asset,
          ),
      )
    )
      files[`design/mark-${asset}.svg`] = designMark(asset);
  }
  const css = `
    body { margin: 0; color: #15181c; background: #eef0f3; font: 1rem system-ui; }
    main, nav { padding: 1rem; }
    article { box-sizing: border-box; background: white; max-width: 75rem; min-height: 16rem;
      padding: clamp(1rem, 5vw, 3rem); margin: 0 0 1rem; display: grid;
      align-content: center; justify-items: start; gap: ${source.fields["token.spacing"].value}px; }
    article[data-device="mobile"] { max-width: 390px; min-height: 27rem; }
    article[data-authoring] { align-content: start !important; padding: 20px; }
    article [data-design-element] { box-sizing: border-box; margin: 0; max-width: 100%; overflow-wrap: anywhere; }
    article input { font: inherit; min-height: 2.25rem; padding: 0 .75rem; border: 1px solid #cbd5e1; border-radius: 6px; background: white; color: #475569; }
    article img { display: block; width: 100%; height: 100%; object-fit: contain; }
    article [data-container] { min-height: 28px; flex-wrap: wrap; }
    article [data-action] { font: inherit; background: #15181c; color: white; border: 0;
      border-radius: ${source.fields["component.button.corner"].value}px; padding: .65em 1em; }
  `;
  const modernCss = `${DESIGN_SURFACE_CSS}
    [data-design-surface] {
      --oa-board-gap: ${source.fields["token.spacing"].value}px;
      --oa-board-corner: ${source.fields["component.button.corner"].value}px;
      overflow: auto;
      scrollbar-width: none;
    }
  `;
  const sections = native.layout.value.map((designPage) => {
    const boards = designPage.boards.map((board) => {
      if (isDesignHtmlArtboard(board) && board.size) {
        // Never nest the artboard's file in the Preview: its content-host CSP
        // (frame-ancestors) refuses a framed ancestor on the content origin.
        // Link to the file instead; the dashboard canvas frames it directly.
        const name = escapeHtml(board.name);
        return `<section><h3>${name}</h3><p><a href="${escapeHtml((designHtmlServedPath(native, board.src) ?? designHtmlFilePath(board.src)).replace(/^design\//, ""))}" style="display:block;box-sizing:border-box;width:${board.size.width}px;height:${board.size.height}px;max-width:100%;padding:1rem;background:white">${name}</a></p></section>`;
      }
      const elements = projection.board(board.id);
      const hybrid = hasFreeLayers(board.id);
      const size = board.size;
      const surface = board.background !== undefined;
      const { width, height } = size ?? designArtboardPreset(board.device);
      // Versioned HTML is the scrollable Preview; the editor renders its own clipped Canvas.
      const viewport = surface
        ? ` data-design-surface${board.background === "transparent" ? '="transparent"' : ""} tabindex="0" style="width:${width}px;height:${height}px;background-color:${board.background}"`
        : hybrid
          ? ` tabindex="0" style="width:${width}px;max-width:none;height:${height}px;min-height:0;overflow:auto;align-content:safe center"`
          : size
            ? ` style="max-width:${size.width}px; height:${size.height}px; min-height:0; overflow:auto; align-content:safe center"`
            : "";
      const renderBoard = (standalone: boolean) =>
        `<article id="board-${board.id}" aria-label="${escapeHtml(board.name)}" data-device="${board.device}"${board.mode && !surface ? " data-authoring" : ""}${hybrid ? " data-design-hybrid" : ""}${viewport}>${renderElements(elements, standalone, surface, hybrid)}</article>`;
      const name = escapeHtml(board.name);
      files[designBoardPath(board.id)] = page(
        name,
        `${css}${hybrid ? DESIGN_HYBRID_CSS : ""}${surface ? `${modernCss}main{padding:0}` : ""}`,
        `<main>${renderBoard(true)}</main>`,
      );
      return `<section><h3>${name}</h3>${renderBoard(false)}</section>`;
    });
    return `<section id="page-${designPage.id}"><h2>${escapeHtml(designPage.name)}</h2>${boards.join("")}</section>`;
  });
  const links = native.layout.value.map(
    ({ id, name }) => `<li><a href="#page-${id}">${escapeHtml(name)}</a></li>`,
  );
  const indexCss =
    css +
    (boardList.some(({ id }) => hasFreeLayers(id)) ? DESIGN_HYBRID_CSS : "");
  files[DESIGN_PREVIEW] = page(
    "Design canvas",
    boardList.some(({ background }) => background !== undefined)
      ? `${indexCss}${modernCss}${boardList.every(({ background }) => background !== undefined) ? "main{padding:0}" : ""}`
      : indexCss,
    `<nav aria-label="Pages"><ul>${links.join("")}</ul></nav><main>${sections.join("") || "<p>No pages yet.</p>"}</main>`,
  );
  return files;
}

/** Runs in the preview browser after the saved artboard has loaded. */
export function designBoardMeasurement(viewport: {
  width: number;
  height: number;
  /** An HTML Artboard file may be any document: measure its body when no board marker exists. */
  html?: boolean;
}) {
  return `(() => {
    const board = document.querySelector("article[data-device], section[data-artboard]")${viewport.html ? " ?? document.body" : ""};
    if (!board) return null;
    ${viewport.html ? 'if (board === document.body) board.style.margin = "0";' : ""}
    Object.assign(board.style, {
      boxSizing: "border-box", width: "${viewport.width}px",
      maxWidth: "none", height: "${viewport.height}px", minHeight: "0",
      overflow: "hidden",
    });
    board.scrollTo(0, 0);
    const bounds = board.getBoundingClientRect();
    const overflow = [...board.querySelectorAll("[data-design-element]")]
      .filter(element => {
        const rect = element.getBoundingClientRect();
        const outside = (rect, bounds) =>
          rect.left < bounds.left - 1 || rect.top < bounds.top - 1 ||
          rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1;
        if (board.hasAttribute("data-design-hybrid") &&
            element.hasAttribute("data-container")) {
          const left = rect.left + element.clientLeft;
          const top = rect.top + element.clientTop;
          const inner = { left, top, right: left + element.clientWidth,
            bottom: top + element.clientHeight };
          return outside(rect, bounds) || [...element.children].some(child =>
            child.hasAttribute("data-design-element") &&
            !child.hasAttribute("data-design-free") &&
            outside(child.getBoundingClientRect(), inner));
        }
        return rect.left < bounds.left - 1 || rect.top < bounds.top - 1 ||
          rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1 ||
          element.scrollWidth > element.clientWidth + 1 ||
          element.scrollHeight > element.clientHeight + 1;
      }).map(element => element.getAttribute("data-design-element"));
    return { x: bounds.x, y: bounds.y, width: bounds.width,
      height: bounds.height, overflow, scrollWidth: board.scrollWidth,
      scrollHeight: board.scrollHeight };
  })()`;
}
