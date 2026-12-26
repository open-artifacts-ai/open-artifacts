// The agent apps' marks, one copy for the landing page's agent row and the
// dashboard's Agents page, so the brand marks match. Each is an inline SVG body
// (or Hermes's own PNG, inline); nothing loads from outside the page.
// `mono` marks draw in the text colour (currentColor), so they read in light
// and dark; the others carry their own colours. Antigravity's mark is our own
// glyph (a chevron lifting off a dot), not Google's logo; oh-my-pi's is our own
// bold "o" tile. A kind with no mark of its own gets a tile with its first letter.

export type SvgMark = {
  viewBox: string;
  /** The mark's own colour, for a single-colour mark that isn't mono. */
  fill?: string;
  /** Pixel art: draw with crisp edges. */
  crisp?: true;
  /** Drawn in the text colour. */
  mono: boolean;
  /** The SVG's inner markup: constant, never user data (a letter tile's letter is A-Z or 0-9). */
  body: string;
};
export type PngMark = { png: string };
export type AgentMark = SvgMark | PngMark;

// Local MCP clients that are not agent kinds on the hub. Keep these out
// of agentMark()'s product lookup so the Agents and landing rows are unchanged.
export const DESKTOP_MARKS = {
  // Desktop Design of Record vQTVTdUg4jCYSzYw, Variation A.
  "VS Code": {
    viewBox: "0 0 24 24",
    fill: "#007ACC",
    mono: false,
    body: '<path d="M17.5 1.8L7.6 10.9 3.5 7.7 1.8 8.6v6.8l1.7.9 4.1-3.2 9.9 9.1 4.7-2.2V4L17.5 1.8zm0 5.3v9.8L11.2 12l6.3-4.9z"/>',
  },
  // Official compact symbol, https://windsurf.com/brand
  Windsurf: {
    viewBox: "0 0 1024 1024",
    mono: true,
    body: '<path d="M897.246 286.869H889.819C850.735 286.808 819.017 318.46 819.017 357.539V515.589C819.017 547.15 792.93 572.716 761.882 572.716C743.436 572.716 725.02 563.433 714.093 547.85L552.673 317.304C539.28 298.16 517.486 286.747 493.895 286.747C457.094 286.747 423.976 318.034 423.976 356.657V515.619C423.976 547.181 398.103 572.746 366.842 572.746C348.335 572.746 329.949 563.463 319.021 547.881L138.395 289.882C134.316 284.038 125.154 286.93 125.154 294.052V431.892C125.154 438.862 127.285 445.619 131.272 451.34L309.037 705.2C319.539 720.204 335.033 731.344 352.9 735.392C397.616 745.557 438.77 711.135 438.77 667.278V508.406C438.77 476.845 464.339 451.279 495.904 451.279H495.995C515.02 451.279 532.857 460.562 543.785 476.145L705.235 706.661C718.659 725.835 739.327 737.218 763.983 737.218C801.606 737.218 833.841 705.9 833.841 667.308V508.376C833.841 476.815 859.41 451.249 890.975 451.249H897.276C901.233 451.249 904.43 448.053 904.43 444.097V294.021C904.43 290.065 901.233 286.869 897.276 286.869H897.246Z"/>',
  },
} as const satisfies Record<string, AgentMark>;

/** By app name, as the server's product names them. */
export const AGENT_MARKS = {
  "Claude Code": {
    viewBox: "0 0 24 24",
    fill: "#D97757",
    mono: false,
    body: '<path d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/>',
  },
  Codex: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/>',
  },
  Cursor: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"/>',
  },
  OpenCode: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M22 24H2V0h20zM17 4.8H7v14.4h10z"/>',
  },
  pi: {
    viewBox: "0 0 4 4",
    crisp: true,
    mono: false,
    body: '<rect x="0" y="0" width="3" height="1" fill="#F09082"/><rect x="2" y="1" width="1" height="1" fill="#F09082"/><rect x="0" y="1" width="1" height="3" fill="#4D9ABF"/><rect x="1" y="2" width="1" height="1" fill="#4D9ABF"/><rect x="3" y="2" width="1" height="2" fill="#F1BE58"/>',
  },
  Hermes: {
    png: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAYAAADimHc4AAAQAElEQVR4nOydCdRV0/vHnzJPCSEqUVLGMkUDitIgKSnFChkz/jNGlH9oJXMsMks0kAarUDQaMkZJEVGURBmKzOq3P7t3v+u8+z3DPufu877W79d3rdN9u/fce8/Zz7Of4fs8e99NxQPWr1/fUD20UEdtdVRXR42ix+3kvwNr1bFUHcuKHhepY0qFChXekQJRQTJCDXpn9dBeHa3VUUX+N7FSHZPUMUEJY7RkQCoBqEGvqB66q6O/OmrKRgSxRB391DFcCWOd65ucBaAGH20foI4DZCPiME8dfZQQJrqcnCiAIq0fpo7TZSPSgDHrkTQbYgWgBh8nOlY2ONiNSI/J6uiihLAm6oRIAajBx8bjYOrJRhSCBepop4SwOOzFUAEUaf5sddSRjfCBhepoGDYTKtpPqMFHKGNk4+D7RF11jCoa2xKoGHLyQHW0lI3wjTayYWxLoIRElIQaqYdZ8i/Czz//LN99951MmzZNvv76a1m7dq28+eab8sYbb4Se37BhQ9l9992lZcuWctxxx0ndunXlX4amyhQVX7wtAF5oLOWMuXPnyqxZs2SvvfaSDz/8UH799Vf9vLo+ee+99/RrP/30k9Nn1apVS0444QQ54ogj5PTT/xWR9EwlgGbmP8UCUDfXQT2Mk3ICA/3LL7/oQV+0aJEcddRRsecjpKefflpGjRoly5YtExfst99+Wgjnnnuu7LLLLlKOaKOEQIS5QQBFydZcKYcs99lnn5Xly5fLJ598Ittuu63WcLD55pvLIYccIltuuaVUrlxZunTpok2LDUxS37595e677xZXbL311nLDDTfIddddJ+UEsuUGJGlGAD3VwxApI6xZs0aeeOIJue++++Tzzz93es9OO+0kt9xyi5xxxhl6AG28/vrrct5552lBugLzNGTIEDn++OOlHECWPNREQc2kjMAN77HHHtKrVy/nwQfff/+9XHjhhVK9enW5//77S73etGlTeffdd+WYY45x/Uj54osvpFWrVnLppZdKOaAZ/1RQ2r+ZelyljkqSI5YuXSrdunWLjF7SolmzZtp87bzzziWex2G3bt1aXnvtNUmDffbZR1566SU9K8oIy9UMqIYAmqn/TJec8MMPP8jFF1+snaVvMGivvPKKnlFB/Pjjj9KgQQP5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",
  },
  OpenClaw: {
    viewBox: "0 0 120 120",
    mono: false,
    body: '<defs><linearGradient id="oclaw" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#ff4d4d"/><stop offset="100%" stop-color="#991b1b"/></linearGradient></defs><path fill="url(#oclaw)" d="M60 10 C30 10 15 35 15 55 C15 75 30 95 45 100 L45 110 L55 110 L55 100 C55 100 60 102 65 100 L65 110 L75 110 L75 100 C90 95 105 75 105 55 C105 35 90 10 60 10Z"/><path fill="url(#oclaw)" d="M20 45 C5 40 0 50 5 60 C10 70 20 65 25 55 C28 48 25 45 20 45Z"/><path fill="url(#oclaw)" d="M100 45 C115 40 120 50 115 60 C110 70 100 65 95 55 C92 48 95 45 100 45Z"/><path d="M45 15 Q35 5 30 8" fill="none" stroke="#ff4d4d" stroke-width="3" stroke-linecap="round"/><path d="M75 15 Q85 5 90 8" fill="none" stroke="#ff4d4d" stroke-width="3" stroke-linecap="round"/><circle cx="45" cy="35" r="6" fill="#050810"/><circle cx="75" cy="35" r="6" fill="#050810"/><circle cx="46" cy="34" r="2.5" fill="#00e5cc"/><circle cx="76" cy="34" r="2.5" fill="#00e5cc"/>',
  },
  Gemini: {
    viewBox: "0 0 24 24",
    fill: "#8E75B2",
    mono: false,
    body: '<path d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/>',
  },
  Antigravity: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M12 1.5l9.5 9.5-3.2 3.2L12 7.9l-6.3 6.3-3.2-3.2z"/><circle cx="12" cy="19.5" r="3"/>',
  },
  /** FreeHand: a flowing freehand pen stroke above a baseline dot, in the text colour. */
  FreeHand: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M3.5 17.5c2.5-6.2 5.2-10.5 7.4-10.5 1.8 0 1.4 5.2 3.2 5.2 1.7 0 4.1-3.8 6.4-7.7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19.5" cy="18" r="2.2"/>',
  },
  /** T3 Code: geometric T3 monogram, in the text colour. */
  "T3 Code": {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path d="M2 5h10v2.6H8.3V19H5.7V7.6H2zM13.5 5h5.8c1.6 0 2.7 1.1 2.7 2.6v1.8c0 1.1-.6 2-1.6 2.5 1.1.5 1.8 1.5 1.8 2.7v1.8c0 1.6-1.2 2.6-2.9 2.6h-5.8v-2.5h5.4c.5 0 .8-.3.8-.8v-1.2c0-.6-.4-1-1.1-1h-4v-2.4h3.9c.6 0 1-.4 1-.9V8.3c0-.5-.3-.8-.8-.8h-5.2z"/>',
  },
  /** Official Orca mark, https://orca.dev/ (stablyai/orca, MIT). */
  Orca: {
    viewBox: "0 0 320 320",
    mono: true,
    body: '<g transform="translate(-6 -12)"><path d="m177.813 248.333c23.823-41.298 40.54-66.846 49.512-75.667 6.817-6.702 10.074-8.737 20.073-12.545 34.578-13.167 61.047-26.787 72.372-37.243 9.629-8.89 9.343-9.011-23.437-9.964-35.718-1.038-43.73.421-62.175 11.323-16.721 9.883-34.201 30.112-42.747 49.472-2.574 5.83-14.813 44.306-27.964 87.907-2.86 9.483-3.025 11.716-.862 11.716.444 0 7.297-11.25 15.228-25zm-65.146-8.323c7.333-.678 17.833-2.501 23.333-4.051s12.25-3.138 15-3.529 5-.955 5-1.253c0-.298 2.151-7.585 4.781-16.193 8.492-27.802 12.213-40.416 21.137-71.652 4.819-16.867 11.235-39.185 14.258-49.596 5.128-17.661 5.748-23.07 2.643-23.07-1.849 0-4.07 6.908-16.722 52-21.79 77.659-20.808 74.744-26.848 79.723-7.593 6.258-25.039 14.825-36.109 17.73-17.095 4.487-33.411 3.867-53.117-2.016-18.569-5.544-23.143-5.803-33.64-1.904-5.875 2.182-9.864 5.044-16.717 11.991-4.95 5.019-9 10.029-9 11.134 0 1.752 5.928 2.003 46.333 1.964 25.483-.025 52.333-.6 59.667-1.278zm140.028-135.373c12.183-3.487 15.773-7.896 9.638-11.836-10.193-6.547-36.198-1.773-41.194 7.562-1.256 2.346-.987 3.204 1.684 5.375 2.695 2.191 4.6 2.477 12.539 1.882 5.149-.386 12.949-1.728 17.333-2.983z"/></g>',
  },
  /** Our own tile: a bold "o" knocked out of a filled square, in the text colour. */
  "oh-my-pi": {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<mask id="omp"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="12" r="6.5" fill="#000"/><circle cx="12" cy="12" r="3.2" fill="#fff"/></mask><rect x="1" y="1" width="22" height="22" rx="5" mask="url(#omp)"/>',
  },
  /** An agent with no name at all: a plain tile, in the text colour. */
  Agent: {
    viewBox: "0 0 24 24",
    mono: true,
    body: '<path fill-rule="evenodd" d="M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3zm0 2a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1zm6 4a3 3 0 1 1 0 6 3 3 0 0 1 0-6z"/>',
  },
} as const satisfies Record<string, AgentMark>;

export type AgentMarkName = keyof typeof AGENT_MARKS;

/** The first letter or digit of a kind token, upper case; null when it has none. */
const firstLetter = (kind: string | undefined): string | null =>
  /[A-Za-z0-9]/.exec(kind ?? "")?.[0]?.toUpperCase() ?? null;

/** A kind with no mark of its own: an outlined tile with its first letter, in the text colour. */
export const letterMark = (letter: string): SvgMark => ({
  viewBox: "0 0 24 24",
  mono: true,
  body: `<rect x="2" y="2" width="20" height="20" rx="5" fill="none" stroke="currentColor" stroke-width="2"/><text x="12" y="16.4" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="12.5" font-weight="700">${/^[A-Z0-9]$/.test(letter) ? letter : "?"}</text>`,
});

/**
 * The mark for an app name. An app without its own mark gets a letter tile
 * from its hub kind token (`kind`), and the plain tile when the token has no
 * letter or digit.
 */
export const agentMark = (
  product: string | undefined,
  kind?: string,
): AgentMark => {
  if (
    product !== undefined &&
    product !== "Agent" &&
    Object.hasOwn(AGENT_MARKS, product)
  )
    return AGENT_MARKS[product as AgentMarkName];
  const letter = firstLetter(kind);
  return letter ? letterMark(letter) : AGENT_MARKS.Agent;
};

/** Whether the app has its own mark (not a letter tile or the plain one). */
export const hasOwnMark = (product: string | undefined): boolean =>
  product !== undefined &&
  product !== "Agent" &&
  Object.hasOwn(AGENT_MARKS, product);

/** A standalone SVG document for a mark, in `color` where it is mono. */
export const agentMarkSvg = (m: SvgMark, color = "#000"): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${m.viewBox}"${m.crisp ? ' shape-rendering="crispEdges"' : ""} fill="${m.fill ?? color}" color="${m.fill ?? color}">${m.body}</svg>`;

/** A data: URL for a mark, for an <img> or a CSS mask. */
export const agentMarkUrl = (m: AgentMark, color?: string): string =>
  "png" in m
    ? m.png
    : `data:image/svg+xml,${encodeURIComponent(agentMarkSvg(m, color))}`;
