// Stands in for src/main/desktop.ts, so no test touches the real editor, clipboard or Trash.
import { mkdir, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { app } from "electron";

type Real = typeof import("../src/main/desktop");

const state = {
  /** What the app chooser answers; empty is a cancelled dialog. */
  choice: "/Applications/Editor.app",
  asked: 0,
  opened: [] as { app: string; path: string }[],
  copied: [] as string[],
  /** The chosen app cannot open anything. */
  broken: false,
  refuseTrash: false,
};
export type Desktop = typeof state;
// Tests read and drive it through `app.evaluate`.
Object.assign(globalThis, { desktop: state });

export const openWith: Real["openWith"] = async (chosen, path) => {
  if (state.broken) throw new Error("The app could not be started.");
  state.opened.push({ app: chosen, path });
};
export const chooseApp: Real["chooseApp"] = async () => {
  state.asked += 1;
  return state.choice || undefined;
};
export const copy: Real["copy"] = async (text) => {
  state.copied.push(text);
};
export const trash: Real["trash"] = async (path) => {
  if (state.refuseTrash) throw new Error("The Trash refused.");
  const bin = join(app.getPath("userData"), "trash");
  await mkdir(bin, { recursive: true });
  await rename(path, join(bin, basename(path)));
};
