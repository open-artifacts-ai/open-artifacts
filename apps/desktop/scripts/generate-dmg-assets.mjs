import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);

export const DMG_BG_WIDTH = 600;
export const DMG_BG_HEIGHT = 400;
export const DMG_CAPTION = "Drag Open Artifacts to Applications";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba, dpi = 72) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // pHYs chunk sets exact DPI (pixels per meter) for macOS tiffutil -cathidpicheck
  const ppm = Math.round(dpi / 0.0254);
  const phys = Buffer.alloc(9);
  phys.writeUInt32BE(ppm, 0);
  phys.writeUInt32BE(ppm, 4);
  phys[8] = 1; // meters

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("pHYs", phys),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Approved Design of Record v2 (uMuQc8abYaEM3QE5): "Landing gradient horizon" (gradient_horizon)
export const DMG_BACKGROUND_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400" role="img" aria-label="Open Artifacts macOS installer background">
  <title>Open Artifacts Installer</title>
  <defs>
    <linearGradient id="hzBase" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f7f9ff"/>
      <stop offset="48%" stop-color="#eff3ff"/>
      <stop offset="76%" stop-color="#dde6ff"/>
      <stop offset="100%" stop-color="#c3d4ff"/>
    </linearGradient>
    <radialGradient id="hzTopGlow" cx="18%" cy="4%" r="58%">
      <stop offset="0%" stop-color="#82bedf" stop-opacity="0.16"/>
      <stop offset="55%" stop-color="#5e83f6" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#5e83f6" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="hzArcBack" x1="0" y1="0" x2="1" y2="0.35">
      <stop offset="0%" stop-color="#c9d8ff" stop-opacity="0.92"/>
      <stop offset="48%" stop-color="#8ba8ff" stop-opacity="0.88"/>
      <stop offset="100%" stop-color="#5e83f6" stop-opacity="0.92"/>
    </linearGradient>
    <linearGradient id="hzArcMid" x1="0" y1="0.15" x2="1" y2="0.2">
      <stop offset="0%" stop-color="#5e83f6"/>
      <stop offset="44%" stop-color="#385cff"/>
      <stop offset="100%" stop-color="#2350d0"/>
    </linearGradient>
    <linearGradient id="hzArcDeep" x1="0" y1="0" x2="1" y2="0.2">
      <stop offset="0%" stop-color="#1834d7"/>
      <stop offset="52%" stop-color="#2350d0"/>
      <stop offset="100%" stop-color="#1024cf"/>
    </linearGradient>
    <radialGradient id="hzCoralBloom" cx="95%" cy="102%" r="48%">
      <stop offset="0%" stop-color="#ff6237" stop-opacity="0.58"/>
      <stop offset="36%" stop-color="#ff927a" stop-opacity="0.38"/>
      <stop offset="62%" stop-color="#ffaac8" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="#ffaac8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="hzLeftDepth" cx="8%" cy="100%" r="48%">
      <stop offset="0%" stop-color="#040b6d" stop-opacity="0.62"/>
      <stop offset="55%" stop-color="#1834d7" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#1834d7" stop-opacity="0"/>
    </radialGradient>
    <pattern id="hzGrid" width="30" height="30" patternUnits="userSpaceOnUse">
      <path d="M 30 0 L 0 0 0 30" fill="none" stroke="#2350d0" stroke-opacity="0.045" stroke-width="1"/>
    </pattern>
    <clipPath id="hzBandClip">
      <path d="M 0,308 C 122,286 248,332 396,314 C 488,302 552,294 600,304 L 600,400 L 0,400 Z"/>
    </clipPath>
    <clipPath id="hzMidClip">
      <path d="M 0,334 C 138,308 264,352 422,326 C 504,312 560,310 600,318 L 600,400 L 0,400 Z"/>
    </clipPath>
  </defs>

  <rect width="600" height="400" fill="url(#hzBase)"/>
  <rect width="600" height="400" fill="url(#hzTopGlow)"/>
  <rect width="600" height="318" fill="url(#hzGrid)"/>

  <line x1="24" y1="24" x2="36" y2="24" stroke="#2350d0" stroke-opacity="0.18" stroke-width="1"/>
  <line x1="24" y1="24" x2="24" y2="36" stroke="#2350d0" stroke-opacity="0.18" stroke-width="1"/>
  <line x1="564" y1="24" x2="576" y2="24" stroke="#2350d0" stroke-opacity="0.18" stroke-width="1"/>
  <line x1="576" y1="24" x2="576" y2="36" stroke="#2350d0" stroke-opacity="0.18" stroke-width="1"/>

  <path d="M 0,294 C 148,272 288,324 446,300 C 516,289 566,288 600,296 L 600,400 L 0,400 Z" fill="url(#hzArcBack)" opacity="0.58"/>

  <path d="M 0,308 C 122,286 248,332 396,314 C 488,302 552,294 600,304 L 600,400 L 0,400 Z" fill="url(#hzArcMid)"/>

  <g clip-path="url(#hzBandClip)" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="1">
    <ellipse cx="40" cy="455" rx="260" ry="120"/>
    <ellipse cx="40" cy="455" rx="290" ry="132"/>
    <ellipse cx="40" cy="455" rx="320" ry="144"/>
    <ellipse cx="40" cy="455" rx="350" ry="156"/>
    <ellipse cx="40" cy="455" rx="380" ry="168"/>
    <ellipse cx="40" cy="455" rx="410" ry="180"/>
    <ellipse cx="40" cy="455" rx="440" ry="192"/>
    <ellipse cx="40" cy="455" rx="470" ry="204"/>
    <ellipse cx="40" cy="455" rx="500" ry="216"/>
    <ellipse cx="40" cy="455" rx="530" ry="228"/>
    <ellipse cx="40" cy="455" rx="560" ry="240"/>
  </g>

  <path d="M 0,334 C 138,308 264,352 422,326 C 504,312 560,310 600,318 L 600,400 L 0,400 Z" fill="url(#hzArcDeep)"/>

  <g clip-path="url(#hzMidClip)">
    <polygon points="0,330 220,400 0,400" fill="url(#hzLeftDepth)"/>
    <rect width="600" height="400" fill="url(#hzCoralBloom)"/>
    <path d="M 0,334 C 138,308 264,352 422,326 C 504,312 560,310 600,318" fill="none" stroke="#dce6ff" stroke-opacity="0.34" stroke-width="1"/>
  </g>

  <g>
    <line x1="262" y1="190" x2="336" y2="190" stroke="#2350d0" stroke-width="2.2" stroke-linecap="round"/>
    <polyline points="326,181 337,190 326,199" fill="none" stroke="#2350d0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  </g>

  <text x="26" y="376" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif" font-size="10.5" font-weight="500" letter-spacing="0.01em" fill="#dce6ff" fill-opacity="0.88">Drag Open Artifacts to Applications</text>
</svg>
`;

// Liberation Sans Regular glyph outlines (UPM = 2048) for deterministic,
// font-independent caption rasterization across Linux and macOS.
const CAPTION_UPM = 2048;
const CAPTION_GLYPHS = {
  " ": { adv: 569, d: "" },
  A: {
    adv: 1366,
    d: "M1167 0 1006 412H364L202 0H4L579 1409H796L1362 0ZM685 1265 676 1237Q651 1154 602 1024L422 561H949L768 1026Q740 1095 712 1182Z",
  },
  D: {
    adv: 1479,
    d: "M1381 719Q1381 501 1296 337.5Q1211 174 1055 87Q899 0 695 0H168V1409H634Q992 1409 1186.5 1229.5Q1381 1050 1381 719ZM1189 719Q1189 981 1045.5 1118.5Q902 1256 630 1256H359V153H673Q828 153 945.5 221Q1063 289 1126 417Q1189 545 1189 719Z",
  },
  O: {
    adv: 1593,
    d: "M1495 711Q1495 490 1410.5 324Q1326 158 1168 69Q1010 -20 795 -20Q578 -20 420.5 68Q263 156 180 322.5Q97 489 97 711Q97 1049 282 1239.5Q467 1430 797 1430Q1012 1430 1170 1344.5Q1328 1259 1411.5 1096Q1495 933 1495 711ZM1300 711Q1300 974 1168.5 1124Q1037 1274 797 1274Q555 1274 423 1126Q291 978 291 711Q291 446 424.5 290.5Q558 135 795 135Q1039 135 1169.5 285.5Q1300 436 1300 711Z",
  },
  a: {
    adv: 1139,
    d: "M414 -20Q251 -20 169 66Q87 152 87 302Q87 470 197.5 560Q308 650 554 656L797 660V719Q797 851 741 908Q685 965 565 965Q444 965 389 924Q334 883 323 793L135 810Q181 1102 569 1102Q773 1102 876 1008.5Q979 915 979 738V272Q979 192 1000 151.5Q1021 111 1080 111Q1106 111 1139 118V6Q1071 -10 1000 -10Q900 -10 854.5 42.5Q809 95 803 207H797Q728 83 636.5 31.5Q545 -20 414 -20ZM455 115Q554 115 631 160Q708 205 752.5 283.5Q797 362 797 445V534L600 530Q473 528 407.5 504Q342 480 307 430Q272 380 272 299Q272 211 319.5 163Q367 115 455 115Z",
  },
  c: {
    adv: 1024,
    d: "M275 546Q275 330 343 226Q411 122 548 122Q644 122 708.5 174Q773 226 788 334L970 322Q949 166 837 73Q725 -20 553 -20Q326 -20 206.5 123.5Q87 267 87 542Q87 815 207 958.5Q327 1102 551 1102Q717 1102 826.5 1016Q936 930 964 779L779 765Q765 855 708 908Q651 961 546 961Q403 961 339 866Q275 771 275 546Z",
  },
  e: {
    adv: 1139,
    d: "M276 503Q276 317 353 216Q430 115 578 115Q695 115 765.5 162Q836 209 861 281L1019 236Q922 -20 578 -20Q338 -20 212.5 123Q87 266 87 548Q87 816 212.5 959Q338 1102 571 1102Q1048 1102 1048 527V503ZM862 641Q847 812 775 890.5Q703 969 568 969Q437 969 360.5 881.5Q284 794 278 641Z",
  },
  f: {
    adv: 569,
    d: "M361 951V0H181V951H29V1082H181V1204Q181 1352 246 1417Q311 1482 445 1482Q520 1482 572 1470V1333Q527 1341 492 1341Q423 1341 392 1306Q361 1271 361 1179V1082H572V951Z",
  },
  g: {
    adv: 1139,
    d: "M548 -425Q371 -425 266 -355.5Q161 -286 131 -158L312 -132Q330 -207 391.5 -247.5Q453 -288 553 -288Q822 -288 822 27V201H820Q769 97 680 44.5Q591 -8 472 -8Q273 -8 179.5 124Q86 256 86 539Q86 826 186.5 962.5Q287 1099 492 1099Q607 1099 691.5 1046.5Q776 994 822 897H824Q824 927 828 1001Q832 1075 836 1082H1007Q1001 1028 1001 858V31Q1001 -425 548 -425ZM822 541Q822 673 786 768.5Q750 864 684.5 914.5Q619 965 536 965Q398 965 335 865Q272 765 272 541Q272 319 331 222Q390 125 533 125Q618 125 684 175Q750 225 786 318.5Q822 412 822 541Z",
  },
  i: {
    adv: 455,
    d: "M137 1312V1484H317V1312ZM137 0V1082H317V0Z",
  },
  l: {
    adv: 455,
    d: "M138 0V1484H318V0Z",
  },
  n: {
    adv: 1139,
    d: "M825 0V686Q825 793 804 852Q783 911 737 937Q691 963 602 963Q472 963 397 874Q322 785 322 627V0H142V851Q142 1040 136 1082H306Q307 1077 308 1055Q309 1033 310.5 1004.5Q312 976 314 897H317Q379 1009 460.5 1055.5Q542 1102 663 1102Q841 1102 923.5 1013.5Q1006 925 1006 721V0Z",
  },
  o: {
    adv: 1139,
    d: "M1053 542Q1053 258 928 119Q803 -20 565 -20Q328 -20 207 124.5Q86 269 86 542Q86 1102 571 1102Q819 1102 936 965.5Q1053 829 1053 542ZM864 542Q864 766 797.5 867.5Q731 969 574 969Q416 969 345.5 865.5Q275 762 275 542Q275 328 344.5 220.5Q414 113 563 113Q725 113 794.5 217Q864 321 864 542Z",
  },
  p: {
    adv: 1139,
    d: "M1053 546Q1053 -20 655 -20Q405 -20 319 168H314Q318 160 318 -2V-425H138V861Q138 1028 132 1082H306Q307 1078 309 1053.5Q311 1029 313.5 978Q316 927 316 908H320Q368 1008 447 1054.5Q526 1101 655 1101Q855 1101 954 967Q1053 833 1053 546ZM864 542Q864 768 803 865Q742 962 609 962Q502 962 441.5 917Q381 872 349.5 776.5Q318 681 318 528Q318 315 386 214Q454 113 607 113Q741 113 802.5 211.5Q864 310 864 542Z",
  },
  r: {
    adv: 682,
    d: "M142 0V830Q142 944 136 1082H306Q314 898 314 861H318Q361 1000 417 1051Q473 1102 575 1102Q611 1102 648 1092V927Q612 937 552 937Q440 937 381 840.5Q322 744 322 564V0Z",
  },
  s: {
    adv: 1024,
    d: "M950 299Q950 146 834.5 63Q719 -20 511 -20Q309 -20 199.5 46.5Q90 113 57 254L216 285Q239 198 311 157.5Q383 117 511 117Q648 117 711.5 159Q775 201 775 285Q775 349 731 389Q687 429 589 455L460 489Q305 529 239.5 567.5Q174 606 137 661Q100 716 100 796Q100 944 205.5 1021.5Q311 1099 513 1099Q692 1099 797.5 1036Q903 973 931 834L769 814Q754 886 688.5 924.5Q623 963 513 963Q391 963 333 926Q275 889 275 814Q275 768 299 738Q323 708 370 687Q417 666 568 629Q711 593 774 562.5Q837 532 873.5 495Q910 458 930 409.5Q950 361 950 299Z",
  },
  t: {
    adv: 569,
    d: "M554 8Q465 -16 372 -16Q156 -16 156 229V951H31V1082H163L216 1324H336V1082H536V951H336V268Q336 190 361.5 158.5Q387 127 450 127Q486 127 554 141Z",
  },
};

function clamp01(t) {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

function sampleStops(stops, t) {
  const u = clamp01(t);
  if (u <= stops[0][0]) return stops[0];
  for (let i = 1; i < stops.length; i += 1) {
    const a = stops[i - 1];
    const b = stops[i];
    if (u <= b[0]) {
      const f = (u - a[0]) / (b[0] - a[0]);
      return [
        u,
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
        a[4] + (b[4] - a[4]) * f,
      ];
    }
  }
  return stops[stops.length - 1];
}

function cubicAt(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return (
    u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3
  );
}

// Solves y(x) along a sequence of x-monotonic cubic Bezier segments.
function evalHorizonCurve(segments, x) {
  for (let s = 0; s < segments.length; s += 1) {
    const seg = segments[s];
    if (x <= seg[6] || s === segments.length - 1) {
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 24; i += 1) {
        const mid = (lo + hi) * 0.5;
        if (cubicAt(seg[0], seg[2], seg[4], seg[6], mid) < x) lo = mid;
        else hi = mid;
      }
      const t = (lo + hi) * 0.5;
      return cubicAt(seg[1], seg[3], seg[5], seg[7], t);
    }
  }
  return DMG_BG_HEIGHT;
}

const ARC_BACK_SEGMENTS = [
  [0, 294, 148, 272, 288, 324, 446, 300],
  [446, 300, 516, 289, 566, 288, 600, 296],
];
const ARC_MID_SEGMENTS = [
  [0, 308, 122, 286, 248, 332, 396, 314],
  [396, 314, 488, 302, 552, 294, 600, 304],
];
const ARC_DEEP_SEGMENTS = [
  [0, 334, 138, 308, 264, 352, 422, 326],
  [422, 326, 504, 312, 560, 310, 600, 318],
];

function computeCurveMinY(segments) {
  let minY = DMG_BG_HEIGHT;
  for (const seg of segments) {
    for (let i = 0; i <= 200; i += 1) {
      const y = cubicAt(seg[1], seg[3], seg[5], seg[7], i / 200);
      if (y < minY) minY = y;
    }
  }
  return minY;
}

const ARC_BACK_MIN_Y = computeCurveMinY(ARC_BACK_SEGMENTS);
const ARC_MID_MIN_Y = computeCurveMinY(ARC_MID_SEGMENTS);
const ARC_DEEP_MIN_Y = computeCurveMinY(ARC_DEEP_SEGMENTS);

const HZ_BASE_STOPS = [
  [0.0, 247, 249, 255, 1],
  [0.48, 239, 243, 255, 1],
  [0.76, 221, 230, 255, 1],
  [1.0, 195, 212, 255, 1],
];
const HZ_TOP_GLOW_STOPS = [
  [0.0, 130, 190, 223, 0.16],
  [0.55, 94, 131, 246, 0.06],
  [1.0, 94, 131, 246, 0.0],
];
const HZ_ARC_BACK_STOPS = [
  [0.0, 201, 216, 255, 0.92 * 0.58],
  [0.48, 139, 168, 255, 0.88 * 0.58],
  [1.0, 94, 131, 246, 0.92 * 0.58],
];
const HZ_ARC_MID_STOPS = [
  [0.0, 94, 131, 246, 1],
  [0.44, 56, 92, 255, 1],
  [1.0, 35, 80, 208, 1],
];
const HZ_ARC_DEEP_STOPS = [
  [0.0, 24, 52, 215, 1],
  [0.52, 35, 80, 208, 1],
  [1.0, 16, 36, 207, 1],
];
const HZ_LEFT_DEPTH_STOPS = [
  [0.0, 4, 11, 109, 0.62],
  [0.55, 24, 52, 215, 0.18],
  [1.0, 24, 52, 215, 0.0],
];
const HZ_CORAL_BLOOM_STOPS = [
  [0.0, 255, 98, 55, 0.58],
  [0.36, 255, 146, 122, 0.38],
  [0.62, 255, 170, 200, 0.2],
  [1.0, 255, 170, 200, 0.0],
];

const RIB_ELLIPSES = Array.from({ length: 11 }, (_, k) => ({
  cx: 40,
  cy: 455,
  rx: 260 + 30 * k,
  ry: 120 + 12 * k,
}));

function objectBoxLinearT(x, y, xMin, yMin, width, height, x1, y1, x2, y2) {
  const u = (x - xMin) / width;
  const v = (y - yMin) / height;
  const gx = x2 - x1;
  const gy = y2 - y1;
  return ((u - x1) * gx + (v - y1) * gy) / (gx * gx + gy * gy);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t =
    lenSq === 0 ? 0 : clamp01(((px - x1) * dx + (py - y1) * dy) / lenSq);
  const qx = x1 + t * dx;
  const qy = y1 + t * dy;
  return Math.hypot(px - qx, py - qy);
}

// Parse compact SVG path (M, L, H, V, Q, Z) into flattened polyline edges for
// exact non-zero winding rasterization.
function parseGlyphEdges(d, offsetX, baselineY, fontScale) {
  if (!d) return [];
  const tokens = d.match(/[A-Za-z]|-?\d*\.?\d+/g) ?? [];
  const edges = [];
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  const toCanvas = (gx, gy) => [
    offsetX + gx * fontScale,
    baselineY - gy * fontScale,
  ];
  const pushLine = (x0, y0, x1, y1) => {
    const [ax, ay] = toCanvas(x0, y0);
    const [bx, by] = toCanvas(x1, y1);
    if (ay !== by) edges.push([ax, ay, bx, by]);
  };

  while (i < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[i])) {
      cmd = tokens[i];
      i += 1;
      if (cmd === "Z") {
        pushLine(cx, cy, sx, sy);
        cx = sx;
        cy = sy;
      }
      continue;
    }
    if (cmd === "M") {
      cx = Number(tokens[i]);
      cy = Number(tokens[i + 1]);
      sx = cx;
      sy = cy;
      i += 2;
      cmd = "L";
    } else if (cmd === "L") {
      const nx = Number(tokens[i]);
      const ny = Number(tokens[i + 1]);
      i += 2;
      pushLine(cx, cy, nx, ny);
      cx = nx;
      cy = ny;
    } else if (cmd === "H") {
      const nx = Number(tokens[i]);
      i += 1;
      pushLine(cx, cy, nx, cy);
      cx = nx;
    } else if (cmd === "V") {
      const ny = Number(tokens[i]);
      i += 1;
      pushLine(cx, cy, cx, ny);
      cy = ny;
    } else if (cmd === "Q") {
      const qx = Number(tokens[i]);
      const qy = Number(tokens[i + 1]);
      const nx = Number(tokens[i + 2]);
      const ny = Number(tokens[i + 3]);
      i += 4;
      const steps = 8;
      let px = cx;
      let py = cy;
      for (let k = 1; k <= steps; k += 1) {
        const t = k / steps;
        const u = 1 - t;
        const tx = u * u * cx + 2 * u * t * qx + t * t * nx;
        const ty = u * u * cy + 2 * u * t * qy + t * t * ny;
        pushLine(px, py, tx, ty);
        px = tx;
        py = ty;
      }
      cx = nx;
      cy = ny;
    } else {
      i += 1;
    }
  }
  return edges;
}

function buildCaptionMask(scale) {
  const width = DMG_BG_WIDTH * scale;
  const height = DMG_BG_HEIGHT * scale;
  const fontSize = 10.5;
  const fontScale = fontSize / CAPTION_UPM;
  const letterSpacing = fontSize * 0.01;
  const baselineY = 376;

  // Rasterize only the caption's tight vertical/horizontal bounding box.
  const yMinPx = Math.floor(362 * scale);
  const yMaxPx = Math.ceil(384 * scale);
  const xMinPx = Math.floor(24 * scale);
  const xMaxPx = Math.ceil(232 * scale);

  const mask = new Float32Array(width * height);
  const samples = 4;
  const weight = 1 / (samples * samples);

  let penX = 26;
  for (const ch of DMG_CAPTION) {
    const glyph = CAPTION_GLYPHS[ch];
    if (!glyph) continue;
    const edges = parseGlyphEdges(glyph.d, penX, baselineY, fontScale);
    if (edges.length > 0) {
      let gMinX = Number.POSITIVE_INFINITY;
      let gMaxX = Number.NEGATIVE_INFINITY;
      let gMinY = Number.POSITIVE_INFINITY;
      let gMaxY = Number.NEGATIVE_INFINITY;
      for (const e of edges) {
        if (e[0] < gMinX) gMinX = e[0];
        if (e[2] < gMinX) gMinX = e[2];
        if (e[0] > gMaxX) gMaxX = e[0];
        if (e[2] > gMaxX) gMaxX = e[2];
        if (e[1] < gMinY) gMinY = e[1];
        if (e[3] < gMinY) gMinY = e[3];
        if (e[1] > gMaxY) gMaxY = e[1];
        if (e[3] > gMaxY) gMaxY = e[3];
      }
      const px0 = Math.max(xMinPx, Math.floor(gMinX * scale) - 1);
      const px1 = Math.min(xMaxPx, Math.ceil(gMaxX * scale) + 1);
      const py0 = Math.max(yMinPx, Math.floor(gMinY * scale) - 1);
      const py1 = Math.min(yMaxPx, Math.ceil(gMaxY * scale) + 1);

      for (let py = py0; py < py1; py += 1) {
        for (let px = px0; px < px1; px += 1) {
          let hits = 0;
          for (let sy = 0; sy < samples; sy += 1) {
            const y = (py + (sy + 0.5) / samples) / scale;
            for (let sx = 0; sx < samples; sx += 1) {
              const x = (px + (sx + 0.5) / samples) / scale;
              let winding = 0;
              for (let eIdx = 0; eIdx < edges.length; eIdx += 1) {
                const e = edges[eIdx];
                const y1 = e[1];
                const y2 = e[3];
                if (y1 <= y) {
                  if (y2 > y) {
                    const cross =
                      (e[2] - e[0]) * (y - y1) - (x - e[0]) * (y2 - y1);
                    if (cross > 0) winding += 1;
                  }
                } else if (y2 <= y) {
                  const cross =
                    (e[2] - e[0]) * (y - y1) - (x - e[0]) * (y2 - y1);
                  if (cross < 0) winding -= 1;
                }
              }
              if (winding !== 0) hits += 1;
            }
          }
          if (hits > 0) {
            mask[py * width + px] = Math.min(
              1,
              mask[py * width + px] + hits * weight,
            );
          }
        }
      }
    }
    penX += glyph.adv * fontScale + letterSpacing;
  }
  return mask;
}

// Deterministic tileable subtle grain matching .hero-grain (opacity 0.14 overlay).
function hash2d(ix, iy) {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function grainValue(x, y) {
  const gx = (((x * 0.85) % 240) + 240) % 240;
  const gy = (((y * 0.85) % 240) + 240) % 240;
  const ix = Math.floor(gx);
  const iy = Math.floor(gy);
  const fx = gx - ix;
  const fy = gy - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const n00 = hash2d(ix % 204, iy % 204);
  const n10 = hash2d((ix + 1) % 204, iy % 204);
  const n01 = hash2d(ix % 204, (iy + 1) % 204);
  const n11 = hash2d((ix + 1) % 204, (iy + 1) % 204);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function overlayChannel(base, src, alpha) {
  const b = base / 255;
  const s = src / 255;
  const blended = b < 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
  return (b * (1 - alpha) + blended * alpha) * 255;
}

function compositeOver(dst, r, g, b, a) {
  if (a <= 0) return;
  const inv = 1 - a;
  dst[0] = r * a + dst[0] * inv;
  dst[1] = g * a + dst[1] * inv;
  dst[2] = b * a + dst[2] * inv;
}

export function renderDmgBackgroundPng(scale = 1) {
  if (scale !== 1 && scale !== 2) {
    throw new Error(`Unsupported DMG background scale: ${scale}`);
  }
  const width = DMG_BG_WIDTH * scale;
  const height = DMG_BG_HEIGHT * scale;

  // Precompute the three horizon curve y(x) tables at horizontal sub-pixel resolution.
  const subX = 2;
  const curveCols = width * subX;
  const yBackTable = new Float64Array(curveCols);
  const yMidTable = new Float64Array(curveCols);
  const yDeepTable = new Float64Array(curveCols);
  for (let i = 0; i < curveCols; i += 1) {
    const x = (i + 0.5) / (scale * subX);
    yBackTable[i] = evalHorizonCurve(ARC_BACK_SEGMENTS, x);
    yMidTable[i] = evalHorizonCurve(ARC_MID_SEGMENTS, x);
    yDeepTable[i] = evalHorizonCurve(ARC_DEEP_SEGMENTS, x);
  }

  const captionMask = buildCaptionMask(scale);
  const rgba = Buffer.alloc(width * height * 4);
  const pxRgb = [0, 0, 0];
  const aaStep = 1 / scale;

  for (let py = 0; py < height; py += 1) {
    const y = (py + 0.5) / scale;
    const baseStop = sampleStops(HZ_BASE_STOPS, y / DMG_BG_HEIGHT);
    const inGridBand = y < 318;
    const yMod30 = y % 30;
    const yGridDist = Math.min(yMod30, 30 - yMod30);

    for (let px = 0; px < width; px += 1) {
      const x = (px + 0.5) / scale;

      // 1. Base vertical gradient
      pxRgb[0] = baseStop[1];
      pxRgb[1] = baseStop[2];
      pxRgb[2] = baseStop[3];

      // 2. Top-left radial sky glow
      const glowD = Math.hypot((x - 108) / 348, (y - 16) / 232);
      if (glowD < 1) {
        const gStop = sampleStops(HZ_TOP_GLOW_STOPS, glowD);
        compositeOver(pxRgb, gStop[1], gStop[2], gStop[3], gStop[4]);
      }

      // 3. 30x30 subtle cobalt grid (y < 318)
      if (inGridBand) {
        const xMod30 = x % 30;
        const xGridDist = Math.min(xMod30, 30 - xMod30);
        const gridDist = Math.min(xGridDist, yGridDist);
        const gridCov = clamp01((0.5 - gridDist) * scale + 0.5);
        if (gridCov > 0) {
          compositeOver(pxRgb, 35, 80, 208, 0.045 * gridCov);
        }
      }

      // 4. Corner drafting baseline ticks
      if (y >= 22 && y <= 38) {
        const tickCov =
          (x >= 24 && x <= 36
            ? clamp01((0.5 - Math.abs(y - 24)) * scale + 0.5)
            : 0) +
          (y >= 24 && y <= 36
            ? clamp01((0.5 - Math.abs(x - 24)) * scale + 0.5)
            : 0) +
          (x >= 564 && x <= 576
            ? clamp01((0.5 - Math.abs(y - 24)) * scale + 0.5)
            : 0) +
          (y >= 24 && y <= 36
            ? clamp01((0.5 - Math.abs(x - 576)) * scale + 0.5)
            : 0);
        if (tickCov > 0) {
          compositeOver(pxRgb, 35, 80, 208, 0.18 * Math.min(1, tickCov));
        }
      }

      // 5. Horizon curves (start at y >= 278)
      if (y >= 278) {
        const col0 = px * subX;
        const col1 = col0 + 1;
        const yb = (yBackTable[col0] + yBackTable[col1]) * 0.5;
        const ym = (yMidTable[col0] + yMidTable[col1]) * 0.5;
        const yd = (yDeepTable[col0] + yDeepTable[col1]) * 0.5;

        // 5a. Soft pale periwinkle horizon arc
        const backCov = clamp01((y - yb) * scale + 0.5);
        if (backCov > 0) {
          const t = objectBoxLinearT(
            x,
            y,
            0,
            ARC_BACK_MIN_Y,
            DMG_BG_WIDTH,
            DMG_BG_HEIGHT - ARC_BACK_MIN_Y,
            0,
            0,
            1,
            0.35,
          );
          const s = sampleStops(HZ_ARC_BACK_STOPS, t);
          compositeOver(pxRgb, s[1], s[2], s[3], s[4] * backCov);
        }

        // 5b. Primary Hero cobalt horizon band + curved rib ellipses
        const midCov = clamp01((y - ym) * scale + 0.5);
        if (midCov > 0) {
          const t = objectBoxLinearT(
            x,
            y,
            0,
            ARC_MID_MIN_Y,
            DMG_BG_WIDTH,
            DMG_BG_HEIGHT - ARC_MID_MIN_Y,
            0,
            0.15,
            1,
            0.2,
          );
          const s = sampleStops(HZ_ARC_MID_STOPS, t);
          compositeOver(pxRgb, s[1], s[2], s[3], midCov);

          // Curved white rib arcs clipped to hzBandClip
          let ribAlpha = 0;
          for (let k = 0; k < RIB_ELLIPSES.length; k += 1) {
            const el = RIB_ELLIPSES[k];
            const nx = (x - el.cx) / el.rx;
            const ny = (y - el.cy) / el.ry;
            const f = nx * nx + ny * ny - 1;
            const grad = 2 * Math.hypot(nx / el.rx, ny / el.ry);
            const dist = Math.abs(f) / grad;
            if (dist < 0.5 + aaStep) {
              const cov = clamp01((0.5 - dist) * scale + 0.5);
              if (cov > ribAlpha) ribAlpha = cov;
            }
          }
          if (ribAlpha > 0) {
            compositeOver(pxRgb, 255, 255, 255, 0.22 * ribAlpha * midCov);
          }
        }

        // 5c. Deep cobalt lower ribbon + diagonal depth + coral glow + rim highlight
        const deepCov = clamp01((y - yd) * scale + 0.5);
        if (deepCov > 0) {
          const t = objectBoxLinearT(
            x,
            y,
            0,
            ARC_DEEP_MIN_Y,
            DMG_BG_WIDTH,
            DMG_BG_HEIGHT - ARC_DEEP_MIN_Y,
            0,
            0,
            1,
            0.2,
          );
          const s = sampleStops(HZ_ARC_DEEP_STOPS, t);
          compositeOver(pxRgb, s[1], s[2], s[3], deepCov);

          // Diagonal left depth polygon (0,330)-(220,400)-(0,400)
          if (x <= 222 && y >= 329) {
            const edgeX = (220 * (y - 330)) / 70;
            const triCov = clamp01((edgeX - x) * scale * 0.3 + 0.5);
            if (triCov > 0) {
              const ld = Math.hypot((x - 17.6) / 105.6, (y - 400) / 33.6);
              if (ld < 1) {
                const ls = sampleStops(HZ_LEFT_DEPTH_STOPS, ld);
                compositeOver(
                  pxRgb,
                  ls[1],
                  ls[2],
                  ls[3],
                  ls[4] * triCov * deepCov,
                );
              }
            }
          }

          // Coral horizon bloom bottom-right
          const cd = Math.hypot((x - 570) / 288, (y - 408) / 192);
          if (cd < 1) {
            const cs = sampleStops(HZ_CORAL_BLOOM_STOPS, cd);
            compositeOver(pxRgb, cs[1], cs[2], cs[3], cs[4] * deepCov);
          }

          // Rim highlight along yDeep(x)
          const slope =
            (yDeepTable[Math.min(curveCols - 1, col1)] - yDeepTable[col0]) *
            scale *
            subX;
          const perpDist = Math.abs(y - yd) / Math.hypot(1, slope);
          if (perpDist < 0.5 + aaStep) {
            const rimCov = clamp01((0.5 - perpDist) * scale + 0.5);
            compositeOver(pxRgb, 220, 230, 255, 0.34 * rimCov * deepCov);
          }
        }
      }

      // 6. Drag arrow centered at (300, 190)
      if (x >= 259 && x <= 340 && y >= 178 && y <= 202) {
        const dShaft = distToSegment(x, y, 262, 190, 336, 190);
        const dTop = distToSegment(x, y, 326, 181, 337, 190);
        const dBot = distToSegment(x, y, 337, 190, 326, 199);
        const dArrow = Math.min(dShaft, dTop, dBot);
        if (dArrow < 1.1 + aaStep) {
          const arrowCov = clamp01((1.1 - dArrow) * scale + 0.5);
          compositeOver(pxRgb, 35, 80, 208, arrowCov);
        }
      }

      // 7. Bottom-left caption ("Drag Open Artifacts to Applications")
      const capCov = captionMask[py * width + px];
      if (capCov > 0) {
        compositeOver(pxRgb, 220, 230, 255, 0.88 * capCov);
      }

      // 8. Subtle Hero film grain overlay (opacity 0.14)
      const gAlpha = 0.14 * 0.6 * grainValue(x, y);
      pxRgb[0] = overlayChannel(pxRgb[0], 255, gAlpha);
      pxRgb[1] = overlayChannel(pxRgb[1], 255, gAlpha);
      pxRgb[2] = overlayChannel(pxRgb[2], 255, gAlpha);

      const idx = (py * width + px) * 4;
      rgba[idx] = Math.round(Math.max(0, Math.min(255, pxRgb[0])));
      rgba[idx + 1] = Math.round(Math.max(0, Math.min(255, pxRgb[1])));
      rgba[idx + 2] = Math.round(Math.max(0, Math.min(255, pxRgb[2])));
      rgba[idx + 3] = 255;
    }
  }

  return encodePngRgba(width, height, rgba, 72 * scale);
}

export function generateDmgAssets(rootDir = DESKTOP_ROOT) {
  const dmgDir = join(rootDir, "packaging", "dmg");
  mkdirSync(dmgDir, { recursive: true });

  const svgPath = join(dmgDir, "dmg-bg.svg");
  const png1xPath = join(dmgDir, "dmg-bg@1x.png");
  const png2xPath = join(dmgDir, "dmg-bg@2x.png");

  writeFileSync(svgPath, DMG_BACKGROUND_SVG, "utf8");
  writeFileSync(png1xPath, renderDmgBackgroundPng(1));
  writeFileSync(png2xPath, renderDmgBackgroundPng(2));

  return { dmgDir, svgPath, png1xPath, png2xPath };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const out = generateDmgAssets();
  console.log(`[generate-dmg-assets] Generated DMG artwork in ${out.dmgDir}`);
}
