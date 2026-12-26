/**
 * The mark pulled apart into the three things the pitch names (#5959, design
 * of record dq3Yp4PywsnN2wrB v5). Motion is CSS (auth.css); this file only
 * runs the pause/play button.
 */
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";

const X = 316;
const K = 9.4;
/** Seconds into the opening where a still picture rests: fully separated. */
const REST = 2.95;

// One clock per visit: moving between steps never restarts the opening.
let startedAt: number | null = null;
let heldAt: number | null | undefined;

const reducedQuery = () =>
  typeof matchMedia === "function"
    ? matchMedia("(prefers-reduced-motion: reduce)")
    : null;
const played = () => {
  if (heldAt !== null && heldAt !== undefined) return heldAt;
  startedAt ??= performance.now();
  return (performance.now() - startedAt) / 1000;
};
const snapshot = (run: number) => ({
  run,
  held: typeof heldAt === "number",
  offset: -played(),
});
/** Test only: a new visit. */
export const resetLayersClock = () => {
  startedAt = null;
  heldAt = undefined;
};

const F1 =
  "M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z";
const F2 = "M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5z";
const F3 =
  "M12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z";

const iso = (y: number) =>
  `matrix(${0.866 * K} ${0.5 * K} ${-0.866 * K} ${0.5 * K} ${X} ${y - 16 * K})`;

function Solid({
  d,
  y,
  h,
  side,
  top,
}: {
  d: string;
  y: number;
  h: number;
  side: string;
  top: string;
}) {
  return (
    <>
      {Array.from({ length: h }, (_, i) => y - i).map((at) => (
        <path key={at} d={d} transform={iso(at)} fill={side} />
      ))}
      <path d={d} transform={iso(y - h)} fill={top} />
    </>
  );
}

const Plate = ({ y }: { y: number }) => (
  <rect
    width="32"
    height="32"
    rx="4.5"
    transform={iso(y)}
    fill="#0d1f9e"
    fillOpacity=".34"
    stroke="#fff"
    strokeOpacity=".5"
    strokeWidth=".13"
  />
);

const LABEL_WIDTH = { Communication: 140, Memory: 90, Context: 88 };

function Label({
  b,
  y,
  text,
}: {
  b: string;
  y: number;
  text: keyof typeof LABEL_WIDTH;
}) {
  return (
    <g className={`lbl ${b}`}>
      <g className="lt">
        <path
          d={`M${X + 236} ${y}h32`}
          stroke="#fff"
          strokeOpacity=".7"
          strokeWidth="1.5"
        />
        <rect
          x={X + 268}
          y={y - 18}
          width={LABEL_WIDTH[text]}
          height="36"
          rx="18"
          fill="#14205c"
        />
        <text x={X + 282} y={y + 5.5} style={{ fontSize: "15.5px" }}>
          {text}
        </text>
      </g>
    </g>
  );
}

/** One of the three layers: its glass plate, then its piece of the mark. */
const Sheet = ({ n, y }: { n: 1 | 2 | 3; y: number }) => (
  <g className={`mv m${n}`}>
    <g className="pf">
      <Plate y={y} />
    </g>
    <g transform={iso(y)}>
      <rect
        className={`rg q${n}`}
        width="32"
        height="32"
        rx="4.5"
        fill="none"
        stroke="#fff"
        strokeWidth=".3"
      />
    </g>
  </g>
);

const Part = ({ n, children }: { n: 1 | 2 | 3; children: ReactNode }) => (
  <g className={`mv m${n}`}>
    <g className={`up u${n}`}>{children}</g>
  </g>
);

const Token = ({ n, children }: { n: number; children: ReactNode }) => (
  <g className={`pop p${n}`}>
    <g className={`hop h${n}`}>{children}</g>
  </g>
);

const Person = ({ x, y, name }: { x: number; y: number; name: string }) => (
  <g transform={`translate(${x} ${y})`}>
    <circle r="25" fill="#fff" />
    <text
      y={25 * 0.21}
      textAnchor="middle"
      style={{ fontSize: `${25 * 0.62}px`, fontWeight: 600, fill: "#14205c" }}
    >
      {name}
    </text>
  </g>
);

const ANIMALS = {
  bird: [
    "M16 7h.01",
    "M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20",
    "m20 7 2 .5-2 .5",
    "M10 18v3",
    "M14 17.75V21",
    "M7 18a6 6 0 0 0 3.84-10.61",
  ],
  rabbit: [
    "M13 16a3 3 0 0 1 2.24 5",
    "M18 12h.01",
    "M18 21h-8a4 4 0 0 1-4-4 7 7 0 0 1 7-7h.2L9.6 6.4a1 1 0 1 1 2.8-2.8L15.8 7h.2c3.3 0 6 2.7 6 6v1a2 2 0 0 1-2 2h-1a3 3 0 0 0-3 3",
    "M20 8.54V4a2 2 0 1 0-4 0v3",
    "M7.612 12.524a3 3 0 1 0-1.6 4.3",
  ],
};

function Agent({
  x,
  y,
  animal,
  fill,
  stroke,
}: {
  x: number;
  y: number;
  animal: keyof typeof ANIMALS;
  fill: string;
  stroke: string;
}) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect x="-25" y="-25" width="50" height="50" rx="14" fill={fill} />
      <g
        transform={`scale(${(25 * 1.15) / 24}) translate(-12 -12)`}
        fill="none"
        stroke={stroke}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {ANIMALS[animal].map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
    </g>
  );
}

function Picture() {
  return (
    <svg
      viewBox="0 0 752 640"
      preserveAspectRatio="xMidYMin meet"
      aria-hidden="true"
    >
      <g className="pf">
        {[-236, 236].map((d) => (
          <path
            key={d}
            d={`M${X + d} 190V460`}
            stroke="#fff"
            strokeOpacity=".45"
            strokeWidth="1.5"
            strokeDasharray="2 6"
            strokeLinecap="round"
          />
        ))}
      </g>
      <Sheet n={1} y={460} />
      <Part n={1}>
        <Solid d={F1} y={458} h={16} side="#9fb0ee" top="#fff" />
      </Part>
      <Sheet n={2} y={325} />
      <Part n={2}>
        <Solid d={F2} y={323} h={16} side="#5c78e6" top="#a9bcff" />
      </Part>
      <Sheet n={3} y={190} />
      <g className="dot">
        <circle r="15" fill="#fff" fillOpacity=".28" />
        <circle r="7" fill="#fff" />
      </g>
      <Part n={3}>
        <Solid d={F3} y={188} h={26} side="#5c78e6" top="#a9bcff" />
      </Part>
      <Token n={1}>
        <Person x={X - 146} y={178} name="MC" />
      </Token>
      <Token n={2}>
        <Agent
          x={X + 146}
          y={178}
          animal="bird"
          fill="#fbe1ee"
          stroke="#a3205f"
        />
      </Token>
      <Token n={3}>
        <Person x={X} y={284} name="TO" />
      </Token>
      <Token n={4}>
        <Agent x={X} y={82} animal="rabbit" fill="#dcf3e6" stroke="#14683f" />
      </Token>
      <Label b="b3" y={190} text="Communication" />
      <Label b="b2" y={325} text="Memory" />
      <Label b="b1" y={460} text="Context" />
    </svg>
  );
}

/** The animated picture and its pause button. Reduced motion starts it still. */
export function Layers() {
  const [clock, setClock] = useState(() => {
    if (heldAt === undefined) heldAt = reducedQuery()?.matches ? REST : null;
    return snapshot(0);
  });

  useEffect(() => {
    const query = reducedQuery();
    if (!query?.addEventListener) return;
    const onChange = () => {
      if (!query.matches || heldAt !== null) return;
      heldAt = REST;
      setClock((c) => snapshot(c.run + 1));
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const toggle = () => {
    if (heldAt === null || heldAt === undefined) heldAt = played();
    else {
      startedAt = performance.now() - heldAt * 1000;
      heldAt = null;
    }
    setClock((c) => snapshot(c.run + 1));
  };

  return (
    <>
      {/* The key restarts the CSS animations at the new offset. */}
      <div
        key={clock.run}
        className={`scene an${clock.held ? " held" : ""}`}
        aria-hidden="true"
        style={{ "--o": `${clock.offset.toFixed(3)}s` } as CSSProperties}
      >
        <Picture />
      </div>
      <button
        type="button"
        className={`hold0${clock.held ? " txt" : ""}`}
        aria-label={clock.held ? "Play animation" : "Pause animation"}
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          {clock.held ? (
            <path d="M8 5.5v13l11-6.5z" />
          ) : (
            <>
              <rect x="6.5" y="5" width="4" height="14" rx="1.2" />
              <rect x="13.5" y="5" width="4" height="14" rx="1.2" />
            </>
          )}
        </svg>
        {clock.held && <span>Play animation</span>}
      </button>
    </>
  );
}
