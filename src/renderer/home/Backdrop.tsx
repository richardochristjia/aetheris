import { type CSSProperties, useEffect, useState } from "react";

// Stars + Dawn (Backdrop.dc.html, kind stardawn), CSS only. Everything is built once at import.
type Styled = CSSProperties & Record<`--${string}`, string>;

interface Star {
  id: string;
  twinkle: boolean;
  style: Styled;
  spike?: CSSProperties;
}
interface Layer {
  id: string;
  className: string;
  stars: Star[];
}

// Park-Miller, seed 7: the same sky every launch.
function rng(seed: number) {
  return () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
}

const random = rng(7);
// Each layer is twice the window wide and holds every star twice, so sliding it half its width loops.
function layer(
  id: string,
  count: number,
  [sizeMin, sizeMax]: [number, number],
  [oMin, oMax]: [number, number],
  twinkleOdds: number,
  glow: boolean,
  spikes: number,
): Layer {
  const stars: Star[] = [];
  for (let i = 0; i < count; i++) {
    const x = random() * 50;
    const y = random() * 100;
    const size = sizeMin + random() * (sizeMax - sizeMin);
    const o = oMin + random() * (oMax - oMin);
    const twinkle = random() < twinkleOdds;
    const blue = random() < 0.25;
    const delay = -random() * 6;
    const duration = 4 + random() * 5;
    const spikeDelay = -random() * 5;
    const base: Styled = {
      top: `${y.toFixed(2)}%`,
      width: size,
      height: size,
      margin: `${-size / 2}px 0 0 ${-size / 2}px`,
      background: blue ? "#A9D4FF" : "#EEF2FA",
      opacity: o,
      "--o": o.toFixed(2),
      animationDelay: `${delay.toFixed(1)}s`,
      animationDuration: `${duration.toFixed(1)}s`,
      ...(glow && { boxShadow: `0 0 ${size * 3}px ${size * 0.6}px rgba(150, 200, 255, 0.45)` }),
    };
    for (const [copy, left] of [x, x + 50].entries()) {
      stars.push({
        id: `${id}-${i}-${copy}`,
        twinkle,
        style: { ...base, left: `${left.toFixed(2)}%` },
        ...(i < spikes && { spike: { animationDelay: `${spikeDelay.toFixed(1)}s` } }),
      });
    }
  }
  return { id, className: `hm-bd-${id}`, stars };
}

const LAYERS = [
  layer("par1", 110, [0.8, 1.1], [0.1, 0.32], 0.15, false, 0),
  layer("par2", 45, [1.3, 1.8], [0.25, 0.55], 0.45, false, 0),
  layer("par3", 9, [2.0, 2.8], [0.6, 0.95], 0.6, true, 3),
];

const NEBULA = (
  [
    ["neb1", "18%", "26%", 1300, 360, "rgba(110, 140, 255, 0.075)", 0],
    ["neb2", "58%", "44%", 1100, 300, "rgba(170, 140, 255, 0.055)", -15],
    ["neb3", "82%", "22%", 700, 220, "rgba(94, 214, 220, 0.045)", -30],
  ] as const
).map(([id, left, top, w, h, color, delay]) => ({
  id,
  style: {
    left,
    top,
    width: w,
    height: h,
    margin: `${-h / 2}px 0 0 ${-w / 2}px`,
    background: `radial-gradient(ellipse at 50% 50%, ${color} 0%, rgba(0, 0, 0, 0) 70%)`,
    animationDelay: `${delay}s`,
  } satisfies CSSProperties,
}));

type Pair = readonly [number, number];
interface Shape {
  id: string;
  left: string;
  top: string;
  points: readonly Pair[];
  edges: readonly Pair[];
  delay: number;
}
const SHAPES: readonly Shape[] = [
  {
    id: "c1",
    left: "9%",
    top: "12%",
    points: [
      [0, 40],
      [50, 10],
      [110, 30],
      [160, 0],
      [140, 72],
    ],
    edges: [
      [0, 1],
      [1, 2],
      [2, 3],
      [2, 4],
    ],
    delay: 0,
  },
  {
    id: "c2",
    left: "77%",
    top: "15%",
    points: [
      [0, 0],
      [40, 52],
      [100, 62],
      [150, 30],
      [92, 112],
    ],
    edges: [
      [0, 1],
      [1, 2],
      [2, 3],
      [2, 4],
    ],
    delay: -9,
  },
  {
    id: "c3",
    left: "5%",
    top: "44%",
    points: [
      [0, 64],
      [58, 42],
      [90, 0],
      [132, 52],
    ],
    edges: [
      [0, 1],
      [1, 2],
      [1, 3],
    ],
    delay: -18,
  },
];

const CONSTELLATIONS = SHAPES.map(({ id, left, top, points, edges, delay }) => ({
  id,
  style: { left, top, animationDelay: `${delay}s` } satisfies CSSProperties,
  lines: edges.map(([from, to]) => {
    const [ax, ay] = points[from];
    const [bx, by] = points[to];
    const dx = bx - ax;
    const dy = by - ay;
    return {
      id: `${id}-l${from}-${to}`,
      style: {
        left: ax,
        top: ay,
        width: Math.hypot(dx, dy),
        transform: `rotate(${((Math.atan2(dy, dx) * 180) / Math.PI).toFixed(2)}deg)`,
      } satisfies CSSProperties,
    };
  }),
  points: points.map(([px, py]) => ({
    id: `${id}-p${px}-${py}`,
    style: { left: px - 1.5, top: py - 1.5 } satisfies CSSProperties,
  })),
}));

export function Backdrop() {
  // Pause every animation while the window is hidden.
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const sync = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  return (
    <div className={hidden ? "hm-backdrop paused" : "hm-backdrop"} aria-hidden="true">
      {NEBULA.map((n) => (
        <div key={n.id} className="hm-bd-neb" style={n.style} />
      ))}
      {LAYERS.map((l) => (
        <div key={l.id} className={`hm-bd-layer ${l.className}`}>
          {l.stars.map((s) => (
            <div
              key={s.id}
              className={s.twinkle ? "hm-bd-star hm-bd-tw" : "hm-bd-star"}
              style={s.style}
            >
              {s.spike && (
                <div className="hm-bd-spike" style={s.spike}>
                  <div className="hm-bd-spike-h" />
                  <div className="hm-bd-spike-v" />
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
      {CONSTELLATIONS.map((c) => (
        <div key={c.id} className="hm-bd-const" style={c.style}>
          {c.lines.map((l) => (
            <div key={l.id} className="hm-bd-line" style={l.style} />
          ))}
          {c.points.map((p) => (
            <div key={p.id} className="hm-bd-point" style={p.style} />
          ))}
        </div>
      ))}
      <div className="hm-bd-planet hm-bd-atmosphere" />
      <div className="hm-bd-planet hm-bd-band hm-bd-band1" />
      <div className="hm-bd-planet hm-bd-band hm-bd-band2" />
      <div className="hm-bd-planet hm-bd-body" />
      <div className="hm-bd-planet hm-bd-rim" />
      <div className="hm-bd-rimglow" />
      <div className="hm-bd-planet hm-bd-glint" />
      <div className="hm-bd-planet hm-bd-glint-soft" />
    </div>
  );
}
