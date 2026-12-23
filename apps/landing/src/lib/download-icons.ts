const paths = {
  mac: "M9 5h6M3 16h18M4 5h16v11H4zM2 19h20",
  win: "M3 5l18-3v20L3 19zM11 4v16M3 12h18",
  down: "M6 9l6 6 6-6",
  yes: "M4 12l5 5L20 6",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
} as const;

export type IconName = keyof typeof paths;

export const icon = (name: IconName) =>
  `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;

/** The device glyph for an installer id. */
export const device = (id: string) =>
  icon(id.startsWith("win") ? "win" : "mac");
