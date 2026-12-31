import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../shared/contracts";

contextBridge.exposeInMainWorld("aetheris", {
  listRepositories: () => ipcRenderer.invoke("repositories:list"),
  registerRepository: () => ipcRenderer.invoke("repositories:register"),
  renamePrefix: (input) => ipcRenderer.invoke("repositories:rename-prefix", input),
  setRepositoryActionPermission: (input) =>
    ipcRenderer.invoke("repositories:set-action-permission", input),
  setRepositoryBranch: (input) => ipcRenderer.invoke("repositories:set-branch", input),
  removeRepository: (id) => ipcRenderer.invoke("repositories:remove", id),
  getSetting: (key) => ipcRenderer.invoke("settings:get", key),
  setSetting: (input) => ipcRenderer.invoke("settings:set", input),
  briefingModels: () => ipcRenderer.invoke("briefing:models"),
  askFirstMate: (input) => ipcRenderer.invoke("briefing:ask", input),
  askHome: (input) => ipcRenderer.invoke("firstmate:ask", input),
  discover: () => ipcRenderer.invoke("connections:discover"),
  startTask: (details) => ipcRenderer.invoke("tasks:start", details),
  onTasksChanged(listener) {
    const notify = () => listener();
    ipcRenderer.on("tasks:changed", notify);
    return () => {
      ipcRenderer.removeListener("tasks:changed", notify);
    };
  },
  onShowWaiting(listener) {
    const notify = () => listener();
    ipcRenderer.on("waiting:show", notify);
    return () => {
      ipcRenderer.removeListener("waiting:show", notify);
    };
  },
  takeShowWaiting: () => ipcRenderer.invoke("waiting:take"),
  viewTask: (taskId) => ipcRenderer.invoke("tasks:view", taskId),
  listTasks: () => ipcRenderer.invoke("tasks:list"),
  readAttachment: (input) => ipcRenderer.invoke("tasks:read-attachment", input),
  resume: (input) => ipcRenderer.invoke("tasks:resume", input),
  closeTask: (input) => ipcRenderer.invoke("tasks:close", input),
  control: (input) => ipcRenderer.invoke("tasks:control", input),
  respond: (input) => ipcRenderer.invoke("tasks:respond", input),
  openReview: (input) => ipcRenderer.invoke("tasks:review", input),
  openLink: (input) => ipcRenderer.invoke("tasks:open-link", input),
  hideCards: (input) => ipcRenderer.invoke("cards:hide", input),
  listCards: (taskId) => ipcRenderer.invoke("cards:list", taskId),
  listActions: (input) => ipcRenderer.invoke("actions:list", input),
  listChanges: (input) => ipcRenderer.invoke("changes:list", input),
  removeWorktree: (taskId) => ipcRenderer.invoke("changes:remove-worktree", taskId),
  openChange: (input) => ipcRenderer.invoke("changes:open", input),
  copyChange: (input) => ipcRenderer.invoke("changes:copy", input),
  chooseEditor: () => ipcRenderer.invoke("settings:choose-editor"),
  findCards: (query) => ipcRenderer.invoke("cards:find", query),
  getDrafts: () => ipcRenderer.invoke("drafts:list"),
  saveDraft: (input) => ipcRenderer.invoke("drafts:save", input),
} satisfies DesktopBridge);
