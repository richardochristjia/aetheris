export type CoreState = "idle" | "think" | "send";

/** Xenon's tile: the full 120 px drawing scaled to `size`, or a flat tile at 40 px and below. */
export function CoreTile({
  size,
  state,
  dim = false,
}: {
  size: number;
  state: CoreState;
  /** Xenon is unavailable: the tile fades and loses its colour. */
  dim?: boolean;
}) {
  const faded = dim ? ({ opacity: 0.35, filter: "grayscale(1)" } as const) : undefined;
  if (size <= 40) {
    return (
      <span
        className="hm-core hm-core-flat"
        role="img"
        aria-label="Xenon, the First Mate"
        style={{
          ...faded,
          width: size,
          height: size,
          borderRadius: Math.round(size * 0.24),
          paddingTop: size >= 24 ? Math.round(size * 0.12) : 0,
          fontSize: Math.max(7, Math.round(size * 0.42)),
        }}
      >
        {size >= 24 && (
          <span
            className="hm-core-num"
            style={{
              left: Math.round(size * 0.12),
              top: Math.round(size * 0.08),
              fontSize: Math.max(6, Math.round(size * 0.2)),
            }}
          >
            54
          </span>
        )}
        Xe
      </span>
    );
  }
  return (
    <span
      className={`hm-core hm-core-${state}`}
      role="img"
      aria-label="Xenon, the First Mate"
      style={{ ...faded, width: size, height: size }}
    >
      <span className="hm-core-scaler" style={{ transform: `scale(${size / 120})` }}>
        <span className="hm-core-ripple" />
        <span className="hm-core-glow" />
        <span className="hm-core-tile">
          <span className="hm-core-edge" />
          <span className="hm-core-face" />
          <span className="hm-core-num hm-core-num-full">54</span>
          <span className="hm-core-sym">Xe</span>
          <span className="hm-core-name">Xenon</span>
        </span>
      </span>
    </span>
  );
}
