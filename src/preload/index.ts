import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/contracts";

contextBridge.exposeInMainWorld("aetheris", {
  pickRepository: () => ipcRenderer.invoke("repository:pick"),
  prepareTask: (details) => ipcRenderer.invoke("tasks:prepare", details),
  listTasks: () => ipcRenderer.invoke("tasks:list"),
} satisfies DesktopBridge);
