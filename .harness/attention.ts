// Stands in for src/main/attention.ts, so no test touches the real menu bar or Dock.
type Real = typeof import("../src/main/attention");

const state = {
  count: 0,
  bounces: 0,
  front: !process.env.AETHERIS_FIXTURE_BEHIND,
  click: () => {},
  /** Brings the app to the front or sends it behind, as a click on another app does. */
  activate(front: boolean) {
    if (state.front === front) return;
    state.front = front;
    changed(front);
  },
};
let changed: (front: boolean) => void = () => {};
export type Attention = typeof state;
// Tests read and drive it through `app.evaluate`.
Object.assign(globalThis, { attention: state });

export const showCount: Real["showCount"] = (count, onClick) => {
  state.count = count;
  state.click = count ? onClick : () => {};
};
export const inFront: Real["inFront"] = () => state.front;
export const onFront: Real["onFront"] = (listener) => {
  changed = listener;
};
export const bounce: Real["bounce"] = () => {
  state.bounces += 1;
};
export const leave: Real["leave"] = () => state.activate(false);
export const comeForward: Real["comeForward"] = () => state.activate(true);
