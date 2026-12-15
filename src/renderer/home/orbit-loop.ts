// The orbit's animation loop, free of the DOM so tests can drive it with fake timers.
export interface OrbitLoopDeps {
  raf: (callback: (now: number) => void) => number;
  cancel: (handle: number) => void;
  now: () => number;
  isHidden: () => boolean;
  isReduced: () => boolean;
  /** Paints one frame straight to element refs. Returns true while anything is still moving. */
  frame: (now: number) => boolean;
}

export interface OrbitLoop {
  /** Call on mount, visibilitychange, reduced-motion change, hover, resize and task change. */
  wake(): void;
  stop(): void;
}

/**
 * Runs frames only while the window is visible, motion is allowed and `frame` says something moves.
 * Hidden or reduced: no frame is ever requested (reduced paints one settled frame per `wake`).
 */
export function createOrbitLoop(deps: OrbitLoopDeps): OrbitLoop {
  let handle: number | null = null;
  const stop = () => {
    if (handle === null) return;
    deps.cancel(handle);
    handle = null;
  };
  const schedule = () => {
    handle = deps.raf(tick);
  };
  const tick = (now: number) => {
    handle = null;
    if (deps.isHidden() || deps.isReduced()) return;
    if (deps.frame(now)) schedule();
  };
  return {
    stop,
    wake() {
      if (deps.isHidden()) return stop();
      if (deps.isReduced()) {
        stop();
        deps.frame(deps.now());
        return;
      }
      if (handle === null) schedule();
    },
  };
}
