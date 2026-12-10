// Trusted static SVG brand marks for server-rendered OAuth consent pages (#3846).
// Kept self-contained in @oa/server (no cross-package import of @oa/ui) and
// matched to packages/ui/src/brand/agent-marks.ts + dashboard grantProduct().
// Never interpolates user input: every return value is a static SVG constant.

const MARKS = {
  "claude-code":
    '<svg data-client-mark="claude-code" viewBox="0 0 24 24"><path fill="#D97757" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>',
  antigravity:
    '<svg data-client-mark="antigravity" viewBox="0 0 24 24"><path d="M12 1.5l9.5 9.5-3.2 3.2L12 7.9l-6.3 6.3-3.2-3.2z"/><circle cx="12" cy="19.5" r="3"/></svg>',
  codex:
    '<svg data-client-mark="codex" viewBox="0 0 24 24"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
  cursor:
    '<svg data-client-mark="cursor" viewBox="0 0 24 24"><path d="M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23"/></svg>',
  opencode:
    '<svg data-client-mark="opencode" viewBox="0 0 24 24"><path d="M22 24H2V0h20zM17 4.8H7v14.4h10z"/></svg>',
  gemini:
    '<svg data-client-mark="gemini" viewBox="0 0 24 24"><path fill="#8E75B2" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/></svg>',
  freehand:
    '<svg data-client-mark="freehand" viewBox="0 0 24 24"><path d="M3.5 17.5c2.5-6.2 5.2-10.5 7.4-10.5 1.8 0 1.4 5.2 3.2 5.2 1.7 0 4.1-3.8 6.4-7.7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="19.5" cy="18" r="2.2"/></svg>',
  "t3-code":
    '<svg data-client-mark="t3-code" viewBox="0 0 24 24"><path d="M2 5h10v2.6H8.3V19H5.7V7.6H2zM13.5 5h5.8c1.6 0 2.7 1.1 2.7 2.6v1.8c0 1.1-.6 2-1.6 2.5 1.1.5 1.8 1.5 1.8 2.7v1.8c0 1.6-1.2 2.6-2.9 2.6h-5.8v-2.5h5.4c.5 0 .8-.3.8-.8v-1.2c0-.6-.4-1-1.1-1h-4v-2.4h3.9c.6 0 1-.4 1-.9V8.3c0-.5-.3-.8-.8-.8h-5.2z"/></svg>',
  "oh-my-pi":
    '<svg data-client-mark="oh-my-pi" viewBox="0 0 24 24"><mask id="omp"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="12" r="6.5" fill="#000"/><circle cx="12" cy="12" r="3.2" fill="#fff"/></mask><rect x="1" y="1" width="22" height="22" rx="5" mask="url(#omp)"/></svg>',
  pi: '<svg data-client-mark="pi" viewBox="0 0 4 4" shape-rendering="crispEdges"><rect x="0" y="0" width="3" height="1" fill="#F09082"/><rect x="2" y="1" width="1" height="1" fill="#F09082"/><rect x="0" y="1" width="1" height="3" fill="#4D9ABF"/><rect x="1" y="2" width="1" height="1" fill="#4D9ABF"/><rect x="3" y="2" width="1" height="2" fill="#F1BE58"/></svg>',
  openclaw:
    '<svg data-client-mark="openclaw" viewBox="0 0 120 120"><defs><linearGradient id="oclaw" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#ff4d4d"/><stop offset="100%" stop-color="#991b1b"/></linearGradient></defs><path fill="url(#oclaw)" d="M60 10 C30 10 15 35 15 55 C15 75 30 95 45 100 L45 110 L55 110 L55 100 C55 100 60 102 65 100 L65 110 L75 110 L75 100 C90 95 105 75 105 55 C105 35 90 10 60 10Z"/><path fill="url(#oclaw)" d="M20 45 C5 40 0 50 5 60 C10 70 20 65 25 55 C28 48 25 45 20 45Z"/><path fill="url(#oclaw)" d="M100 45 C115 40 120 50 115 60 C110 70 100 65 95 55 C92 48 95 45 100 45Z"/><path d="M45 15 Q35 5 30 8" fill="none" stroke="#ff4d4d" stroke-width="3" stroke-linecap="round"/><path d="M75 15 Q85 5 90 8" fill="none" stroke="#ff4d4d" stroke-width="3" stroke-linecap="round"/><circle cx="45" cy="35" r="6" fill="#050810"/><circle cx="75" cy="35" r="6" fill="#050810"/><circle cx="46" cy="34" r="2.5" fill="#00e5cc"/><circle cx="76" cy="34" r="2.5" fill="#00e5cc"/></svg>',
  unknown:
    '<svg data-client-mark="unknown" class="ico-plug" viewBox="0 0 16 16"><path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.5a3.5 3.5 0 0 1-7 0zM8 11.5v2"/></svg>',
} as const;

export type ConsentClientMarkId = keyof typeof MARKS;

/** Resolves a registered MCP client name to its known brand mark key, or "unknown". */
export function consentClientMarkId(clientName: string): ConsentClientMarkId {
  const n = clientName.trim().toLowerCase();
  if (/claude/.test(n)) return "claude-code";
  if (/antigravity|\bagy\b/.test(n)) return "antigravity";
  if (/codex/.test(n)) return "codex";
  if (/cursor/.test(n)) return "cursor";
  if (/opencode/.test(n)) return "opencode";
  if (/gemini/.test(n)) return "gemini";
  if (/freehand/.test(n)) return "freehand";
  if (/t3\s*code|\bt3code\b/.test(n)) return "t3-code";
  if (/oh-my-pi|\bomp\b/.test(n)) return "oh-my-pi";
  if (/^pi(\b|[-_])|\bpi-code\b/.test(n)) return "pi";
  if (/openclaw/.test(n)) return "openclaw";
  return "unknown";
}

/** Returns the trusted inline SVG markup for a client on the /memory/mcp consent page. */
export function consentClientIcon(clientName: string): string {
  return MARKS[consentClientMarkId(clientName)];
}
