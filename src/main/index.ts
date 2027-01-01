import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell, utilityProcess } from "electron";
import { z } from "zod";
import {
  actionsRequest,
  attachmentRequest,
  briefingRequest,
  cardQuery,
  cardTask,
  changeRequest,
  changesRequest,
  draftWrite,
  hideRequest,
  homeAsk,
  controlRequest,
  newTask,
  renamePrefixRequest,
  repositoryActionPermissionWrite,
  repositoryBranchWrite,
  repositoryId,
  resumeRequest,
  closeRequest,
  response,
  linkRequest,
  reviewRequest,
  settingKey,
  settingWrite,
} from "../shared/contracts";
import type { Waiting } from "../shared/waiting";
import { bounce, comeForward, inFront, leave, onFront, showCount } from "./attention";
import { chooseApp, copy, openWith, trash } from "./desktop";
import { isTaskFolder } from "./task-folder";
import type { Command, Reply, Request, Results, TrashRequest } from "./worker";

const page = join(import.meta.dirname, "../renderer/index.html");

function openWindow() {
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    // Narrower windows would have to hide the Tasks rail, the only way back to finished tasks,
    // and shorter ones hide a card's result.
    minWidth: 960,
    minHeight: 640,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(import.meta.dirname, "../preload/index.cjs"),
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  void window.loadFile(page);
  return window;
}

const requestTimeoutMs: Partial<Record<Command["type"], number>> = {
  start: 420_000,
  resume: 420_000,
  ask: 65_000,
  "home-ask": 65_000,
  discover: 45_000,
  "briefing-models": 45_000,
  // Registration asks the remote for its default branch.
  "register-repository": 45_000,
  "init-repository": 45_000,
  "set-repository-branch": 45_000,
  // Stop waits up to 10 seconds for the worker's turn to end.
  control: 20_000,
  // Both run Git over the whole worktree, and a removal also moves it.
  "list-changes": 45_000,
  "remove-worktree": 120_000,
};

function startWorker(onChanged: () => void, onWaiting: (next: Waiting) => void) {
  const child = utilityProcess.fork(
    join(import.meta.dirname, "worker.js"),
    [app.getPath("userData")],
    {
      serviceName: "Aetheris local worker",
    },
  );
  let nextId = 0;
  let exited = false;
  const pending = new Map<number, (reply: Reply) => void>();
  child.on("message", (reply: Reply | TrashRequest | { waiting: Waiting } | "changed") => {
    if (reply === "changed") onChanged();
    else if ("trash" in reply) void trashWorktree(reply.trash);
    else if ("waiting" in reply) onWaiting(reply.waiting);
    else pending.get(reply.id)?.(reply);
  });
  child.on("exit", () => {
    exited = true;
    onChanged();
    onWaiting({ tasks: 0, cards: [] });
    for (const [id, done] of pending) done({ id, error: "Local worker stopped." });
  });

  // Also while quitting: the worker waits for the answer before it closes its store.
  async function trashWorktree({ id, path }: TrashRequest["trash"]) {
    let error: string | undefined;
    try {
      if (!(await isTaskFolder(app.getPath("userData"), id, path)))
        throw new Error("That folder is not this task's worktree.");
      await trash(path);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    await request({ type: "trashed", taskId: id, error }).catch(() => {});
  }

  function request<C extends Command>(command: C): Promise<Results[C["type"]]> {
    return new Promise((resolve, reject) => {
      if (exited) throw new Error("Restart Aetheris to reconnect to the local worker.");
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("Local worker did not respond."));
      }, requestTimeoutMs[command.type] ?? 10_000);
      pending.set(id, (reply) => {
        pending.delete(id);
        clearTimeout(timer);
        if ("error" in reply) reject(new Error(reply.error));
        else resolve(reply.result as Results[C["type"]]);
      });
      child.postMessage({ id, command } satisfies Request);
    });
  }
  return { request, stop: () => child.kill() };
}

// Acquire ownership before creating a worker. A second launch must not
// reconcile the first instance's live sessions as orphans.
if (!app.requestSingleInstanceLock()) app.quit();
else void app.whenReady().then(start);

// Lines that a Stop hands back can pass the limit of one message together.
function refusal(error: z.ZodError, otherwise: string) {
  const long = error.issues.find((issue) => issue.code === "too_big");
  return new Error(
    long
      ? `This is over ${long.maximum.toLocaleString("en-US")} characters. Shorten it and send it again.`
      : otherwise,
  );
}

function start() {
  let quitting = false;
  let allowQuit = false;
  let window: BrowserWindow;
  // A menu-bar click that no window has taken yet.
  let showWaiting = false;
  // The cards that waited before; absent until the first message, so nothing bounces at launch.
  let waited: Set<string> | undefined;
  const worker = startWorker(
    () => {
      if (window && !window.isDestroyed()) window.webContents.send("tasks:changed");
    },
    (next) => {
      showCount(next.tasks, openWaiting);
      if (waited && !inFront()) for (const card of next.cards) if (!waited.has(card)) bounce();
      waited = new Set(next.cards);
    },
  );

  // The task Home has on show. The worker hears of it only while Aetheris is in front, so a merged
  // task closes once the user leaves for the browser.
  let viewed: string | null = null;
  const tellViewed = (taskId: string | null) => {
    worker.request({ type: "view-task", taskId }).catch(() => {});
  };
  // The event's own word: `inFront()` may still say yes while the app is leaving.
  onFront((front) => tellViewed(front ? viewed : null));

  function validate(
    event: Electron.IpcMainInvokeEvent,
    count: number,
    expected = 0,
    readOnly = false,
  ) {
    if (
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame.url !== pathToFileURL(page).href ||
      count !== expected ||
      (quitting && !readOnly)
    ) {
      throw new Error("Invalid task request.");
    }
  }

  ipcMain.handle("repositories:list", (event, ...args) => {
    validate(event, args.length, 0, true);
    return worker.request({ type: "repositories" });
  });
  ipcMain.handle("repositories:register", async (event, ...args) => {
    validate(event, args.length);
    const result = await dialog.showOpenDialog(window, {
      title: "Choose Git repository",
      properties: ["openDirectory"],
    });
    validate(event, args.length);
    if (result.canceled || !result.filePaths[0]) return null;
    const path = result.filePaths[0];
    const name = basename(path);
    // The box is here, so every place that registers says the same reason.
    const refuse = (detail: string, buttons = ["OK"]) =>
      dialog.showMessageBox(window, {
        type: "warning",
        message: `Can't register "${name}"`,
        detail,
        buttons,
        // Return and Esc never start Git.
        defaultId: buttons.length - 1,
        cancelId: buttons.length - 1,
      });
    let outcome: Results["init-repository"] = await worker.request({
      type: "register-repository",
      path,
    });
    if ("refusal" in outcome) {
      const { reason, canInit } = outcome.refusal;
      const { response } = await refuse(reason, canInit ? ["Start Git Here", "Cancel"] : ["OK"]);
      if (!canInit || response !== 0) return null;
      validate(event, args.length);
      outcome = await worker.request({ type: "init-repository", path });
      if ("refusal" in outcome) {
        await refuse(outcome.refusal.reason);
        return null;
      }
      if (outcome.note)
        await dialog.showMessageBox(window, {
          type: "info",
          message: `Git is started in "${name}".`,
          detail: outcome.note,
          buttons: ["OK"],
        });
    }
    return outcome.repository;
  });
  ipcMain.handle("repositories:set-branch", (event, ...args) => {
    validate(event, args.length, 1);
    const input = repositoryBranchWrite.safeParse(args[0]);
    if (!input.success) throw new Error("Enter a branch name of at most 255 characters.");
    return worker.request({ type: "set-repository-branch", input: input.data });
  });
  ipcMain.handle("repositories:rename-prefix", (event, ...args) => {
    validate(event, args.length, 1);
    const input = renamePrefixRequest.safeParse(args[0]);
    if (!input.success)
      throw new Error("Use three capital letters or digits, starting with a letter.");
    return worker.request({ type: "rename-prefix", input: input.data });
  });
  ipcMain.handle("repositories:set-action-permission", (event, ...args) => {
    validate(event, args.length, 1);
    const input = repositoryActionPermissionWrite.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid repository action permission.");
    return worker.request({ type: "set-repository-action-permission", input: input.data });
  });
  ipcMain.handle("repositories:remove", (event, ...args) => {
    validate(event, args.length, 1);
    const id = repositoryId.safeParse(args[0]);
    if (!id.success) throw new Error("Invalid repository.");
    return worker.request({ type: "remove-repository", id: id.data });
  });
  ipcMain.handle("settings:get", (event, ...args) => {
    validate(event, args.length, 1, true);
    const key = settingKey.safeParse(args[0]);
    if (!key.success) throw new Error("Unknown setting.");
    return worker.request({ type: "get-setting", key: key.data });
  });
  ipcMain.handle("settings:set", (event, ...args) => {
    validate(event, args.length, 1);
    const input = settingWrite.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid setting.");
    return worker.request({ type: "set-setting", input: input.data });
  });
  ipcMain.handle("connections:discover", (event, ...args) => {
    validate(event, args.length);
    return worker.request({ type: "discover" });
  });
  ipcMain.handle("briefing:models", (event, ...args) => {
    validate(event, args.length);
    return worker.request({ type: "briefing-models" });
  });
  ipcMain.handle("briefing:ask", (event, ...args) => {
    validate(event, args.length, 1);
    const input = briefingRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid First Mate question.");
    return worker.request({ type: "ask", input: input.data });
  });
  ipcMain.handle("firstmate:ask", (event, ...args) => {
    validate(event, args.length, 1);
    const input = homeAsk.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid First Mate question.");
    return worker.request({ type: "home-ask", input: input.data });
  });
  ipcMain.handle("tasks:start", (event, ...args) => {
    validate(event, args.length, 1);
    const input = newTask.safeParse(args[0]);
    if (!input.success) throw new Error("Check your base, brief and worker.");
    return worker.request({ type: "start", details: input.data });
  });
  ipcMain.handle("tasks:list", (event, ...args) => {
    validate(event, args.length, 0, true);
    return worker.request({ type: "list" });
  });
  // Also while quitting: the user can still keep the app running.
  ipcMain.handle("tasks:view", (event, ...args) => {
    validate(event, args.length, 1, true);
    const taskId = cardTask.nullable().safeParse(args[0]);
    if (!taskId.success) throw new Error("Invalid task request.");
    viewed = taskId.data;
    tellViewed(inFront() ? viewed : null);
  });
  ipcMain.handle("tasks:read-attachment", async (event, ...args) => {
    validate(event, args.length, 1, true);
    const input = attachmentRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid attachment request.");
    const bytes = await worker.request({ type: "read-attachment", input: input.data });
    return bytes && Buffer.from(bytes).toString("base64");
  });
  ipcMain.handle("tasks:resume", (event, ...args) => {
    validate(event, args.length, 1);
    const input = resumeRequest.safeParse(args[0]);
    // The schema's own words ("Reply in plain text.") reach the user.
    if (!input.success)
      throw refusal(
        input.error,
        input.error.issues.find((issue) => issue.code === "custom")?.message ??
          "Invalid resume request.",
      );
    return worker.request({ type: "resume", input: input.data });
  });
  ipcMain.handle("tasks:close", (event, ...args) => {
    validate(event, args.length, 1);
    const input = closeRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid close request.");
    return worker.request({ type: "close", input: input.data });
  });
  ipcMain.handle("tasks:control", (event, ...args) => {
    validate(event, args.length, 1);
    const input = controlRequest.safeParse(args[0]);
    if (!input.success) throw refusal(input.error, "Invalid session control.");
    return worker.request({ type: "control", input: input.data });
  });
  ipcMain.handle("tasks:respond", (event, ...args) => {
    validate(event, args.length, 1);
    const input = response.safeParse(args[0]);
    if (!input.success) throw refusal(input.error, "Invalid answer.");
    return worker.request({ type: "respond", input: input.data });
  });
  ipcMain.handle("tasks:review", async (event, ...args) => {
    validate(event, args.length, 1);
    const input = reviewRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid review request.");
    const url = await worker.request({ type: "review", input: input.data });
    validate(event, args.length, 1);
    await shell.openExternal(url);
  });
  ipcMain.handle("tasks:open-link", async (event, ...args) => {
    validate(event, args.length, 1);
    const input = linkRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid link request.");
    const url = await worker.request({ type: "open-link", input: input.data });
    validate(event, args.length, 1);
    await shell.openExternal(url);
  });
  ipcMain.handle("cards:hide", (event, ...args) => {
    validate(event, args.length, 1);
    const input = hideRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid card request.");
    return worker.request({ type: "hide-cards", input: input.data });
  });
  // The reads are harmless, and a draft typed behind the open quit dialog must still be saved,
  // so these answer while the app is quitting.
  ipcMain.handle("cards:list", (event, ...args) => {
    validate(event, args.length, 1, true);
    const taskId = cardTask.safeParse(args[0]);
    if (!taskId.success) throw new Error("Invalid card request.");
    return worker.request({ type: "list-cards", taskId: taskId.data });
  });
  ipcMain.handle("actions:list", (event, ...args) => {
    validate(event, args.length, 1, true);
    const input = actionsRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid live session request.");
    return worker.request({ type: "list-actions", input: input.data });
  });
  ipcMain.handle("changes:list", (event, ...args) => {
    validate(event, args.length, 1, true);
    const input = changesRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid changes request.");
    return worker.request({ type: "list-changes", input: input.data });
  });
  ipcMain.handle("changes:remove-worktree", (event, ...args) => {
    validate(event, args.length, 1);
    const taskId = cardTask.safeParse(args[0]);
    if (!taskId.success) throw new Error("Invalid task request.");
    return worker.request({ type: "remove-worktree", taskId: taskId.data });
  });
  // The app files open in, picked in a dialog. Null when it is cancelled.
  async function chooseEditor(event: Electron.IpcMainInvokeEvent) {
    const chosen = await chooseApp(window);
    // Asked again: the window can be gone after the dialog.
    validate(event, 0);
    if (chosen) await worker.request({ type: "set-editor", app: chosen });
    return chosen ?? null;
  }
  // The renderer names a task and a file; only a path the worker checked is opened or copied.
  async function checkedPath(event: Electron.IpcMainInvokeEvent, args: unknown[]) {
    const input = changeRequest.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid file request.");
    const path = await worker.request({ type: "change-path", input: input.data });
    validate(event, args.length, 1);
    return path;
  }
  ipcMain.handle("changes:open", async (event, ...args) => {
    validate(event, args.length, 1);
    const saved = z
      .string()
      .nullable()
      .safeParse(await worker.request({ type: "get-setting", key: "editor" }));
    const editor = (saved.success && saved.data) || (await chooseEditor(event));
    if (!editor) return;
    // Asked after the dialog, which can stay open for minutes.
    const path = await checkedPath(event, args);
    await openWith(editor, path).catch(async () => {
      await worker.request({ type: "set-editor", app: null });
      throw new Error(
        `${basename(editor, ".app")} could not open it. Click Open in editor again to choose another app.`,
      );
    });
  });
  ipcMain.handle("changes:copy", async (event, ...args) => {
    validate(event, args.length, 1);
    await copy(await checkedPath(event, args));
  });
  ipcMain.handle("settings:choose-editor", (event, ...args) => {
    validate(event, args.length);
    return chooseEditor(event);
  });
  ipcMain.handle("cards:find", (event, ...args) => {
    validate(event, args.length, 1, true);
    const query = cardQuery.safeParse(args[0]);
    if (!query.success) throw new Error("Invalid search.");
    return worker.request({ type: "find-cards", query: query.data });
  });
  ipcMain.handle("drafts:list", (event, ...args) => {
    validate(event, args.length, 0, true);
    return worker.request({ type: "get-drafts" });
  });
  ipcMain.handle("drafts:save", (event, ...args) => {
    validate(event, args.length, 1, true);
    const input = draftWrite.safeParse(args[0]);
    if (!input.success) throw new Error("Invalid draft.");
    return worker.request({ type: "save-draft", input: input.data });
  });
  ipcMain.handle("waiting:take", (event, ...args) => {
    validate(event, args.length, 0, true);
    const asked = showWaiting;
    showWaiting = false;
    return asked;
  });
  window = openWindow();
  app.on("window-all-closed", () => {
    // Else coming forward would report the closed window's task.
    viewed = null;
    tellViewed(null);
    // The worker belongs to the app, independent of the window's lifetime. The app hides, because
    // macOS ignores a Dock bounce while it is active.
    if (!quitting) leave();
  });
  function activate() {
    if (quitting) return;
    comeForward();
    if (window.isDestroyed()) {
      window = openWindow();
      return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
  // A click on the menu-bar count. A window still loading asks for it when it mounts.
  function openWaiting() {
    if (quitting) return;
    showWaiting = true;
    activate();
    window.webContents.send("waiting:show");
  }
  app.on("activate", activate);
  app.on("second-instance", activate);

  async function confirmQuit() {
    const active = await worker.request({ type: "busy" }).catch(() => null);
    if (active !== false) {
      // A hidden app without a window would show this box to nobody.
      comeForward();
      const choice = await dialog.showMessageBox({
        type: "warning",
        message: active
          ? "Quit and interrupt active tasks?"
          : "Task status is unavailable. Quit anyway?",
        detail: "Your worktrees will be preserved. Close the window to leave tasks running.",
        buttons: ["Keep Running", "Quit"],
        defaultId: 0,
        cancelId: 0,
      });
      if (choice.response !== 1) {
        if (window.isDestroyed()) leave();
        return;
      }
    }
    await worker.request({ type: "shutdown" }).catch(() => {
      // Recovery will reconcile stale rows if the worker is no longer responding.
    });
    worker.stop();
    allowQuit = true;
    app.quit();
  }

  app.on("before-quit", (event) => {
    if (allowQuit) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void confirmQuit().finally(() => {
      quitting = false;
    });
  });
}
