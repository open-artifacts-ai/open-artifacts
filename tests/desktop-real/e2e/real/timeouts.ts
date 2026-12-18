// Loaded Windows runners need more time for Electron resizes, hydration
// and PDF generation. Preserve the existing budgets on the other hosts.
export const realTimeout = (ms = 15_000) =>
  process.platform === "win32" ? 30_000 : ms;
