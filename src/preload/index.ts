import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/contracts";

contextBridge.exposeInMainWorld("aetheris", {
  pickRepository: () => ipcRenderer.invoke("repository:pick"),
  briefingModels: () => ipcRenderer.invoke("briefing:models"),
  askFirstMate: (input) => ipcRenderer.invoke("briefing:ask", input),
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
  resume: (input) => ipcRenderer.invoke("tasks:resume", input),
  control: (input) => ipcRenderer.invoke("tasks:control", input),
  respond: (input) => ipcRenderer.invoke("tasks:respond", input),
  openReview: (input) => ipcRenderer.invoke("tasks:review", input),
} satisfies DesktopBridge);
