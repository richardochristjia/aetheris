import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/contracts";

contextBridge.exposeInMainWorld("aetheris", {
  pickRepository: () => ipcRenderer.invoke("repository:pick"),
  discover: () => ipcRenderer.invoke("connections:discover"),
  startTask: (details) => ipcRenderer.invoke("tasks:start", details),
  onTasksChanged(listener) {
    const notify = () => listener();
    ipcRenderer.on("tasks:changed", notify);
    return () => {
      ipcRenderer.removeListener("tasks:changed", notify);
    };
  },
  listTasks: () => ipcRenderer.invoke("tasks:list"),
  respond: (input) => ipcRenderer.invoke("tasks:respond", input),
  openReview: (input) => ipcRenderer.invoke("tasks:review", input),
} satisfies DesktopBridge);
