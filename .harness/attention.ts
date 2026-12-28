// Stands in for src/main/attention.ts, so no test touches the real menu bar or Dock.
type Real = typeof import("../src/main/attention");

const state = {
  count: 0,
  bounces: 0,
  front: !process.env.AETHERIS_FIXTURE_BEHIND,
  click: () => {},
};
export type Attention = typeof state;
// Tests read and drive it through `app.evaluate`.
Object.assign(globalThis, { attention: state });

export const showCount: Real["showCount"] = (count, onClick) => {
  state.count = count;
  state.click = count ? onClick : () => {};
};
export const inFront: Real["inFront"] = () => state.front;
export const bounce: Real["bounce"] = () => {
  state.bounces += 1;
};
export const leave: Real["leave"] = () => {
  state.front = false;
};
export const comeForward: Real["comeForward"] = () => {
  state.front = true;
};
