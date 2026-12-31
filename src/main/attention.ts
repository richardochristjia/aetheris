import { app, nativeImage, Tray } from "electron";

// The fixture build swaps this module for .harness/attention.ts. Keep the same exports.
let tray: Tray | undefined;

/** The number in the menu bar; nothing at zero. */
export function showCount(count: number, onClick: () => void) {
  if (count === 0) {
    tray?.destroy();
    tray = undefined;
    return;
  }
  if (!tray) {
    tray = new Tray(nativeImage.createEmpty());
    tray.on("click", onClick);
  }
  tray.setTitle(`Xe ${count}`);
  tray.setToolTip(count === 1 ? "1 task waits on you" : `${count} tasks wait on you`);
}
export const inFront = () => app.isActive();
/** Calls `changed` each time the app comes to the front or leaves it. */
export const onFront = (changed: (front: boolean) => void) => {
  app.on("did-become-active", () => changed(true));
  app.on("did-resign-active", () => changed(false));
};
export const bounce = () => {
  app.dock?.bounce("informational");
};
/** Without a window the app would stay active. */
export const leave = () => app.hide();
/** Hidden or behind another app: without `app.show()` first a window shows without focus. */
export const comeForward = () => {
  app.show();
  app.focus({ steal: true });
};
