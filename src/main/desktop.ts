import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type BrowserWindow, clipboard, dialog, shell } from "electron";

// Every step that reaches outside the app. Tests swap this module for `.harness/desktop.ts`.

export async function openWith(app: string, path: string): Promise<void> {
  await promisify(execFile)("/usr/bin/open", ["-a", app, path]);
}

/** The app the user picks in `/Applications`, or nothing when they cancel. */
export async function chooseApp(window: BrowserWindow): Promise<string | undefined> {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, {
    title: "Choose an editor",
    defaultPath: "/Applications",
    properties: ["openFile"],
    filters: [{ name: "Applications", extensions: ["app"] }],
  });
  return canceled ? undefined : filePaths[0];
}

export async function copy(text: string): Promise<void> {
  await clipboard.writeText(text);
}

export function trash(path: string): Promise<void> {
  return shell.trashItem(path);
}
