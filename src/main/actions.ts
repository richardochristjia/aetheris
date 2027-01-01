import { basename } from "node:path";
import { type LiveAction, type LiveDetail, liveActionLimit } from "../shared/contracts";
import type { ActionDetail, SessionEvent } from "../shared/session";
import { displayPatch, displayText, openedPath, privatePath } from "./masking";

// Masked whole, then cut: a cut first could split a secret so that no pattern matches.
const inputLimit = 200_000;
const textLimit = 4000;
const patchLimit = { lines: 200, characters: 16_000 };

// `call` is the client's id until its end arrives; `secret` keeps a later patch out too.
type Entry = { action: LiveAction; call?: string; secret?: boolean };
type Task = { rev: number; serial: number; entries: Entry[]; waiting: Map<string, string> };

function safe(text: string) {
  const masked = displayText(text.slice(0, inputLimit));
  return {
    text: masked.slice(0, textLimit),
    cut: text.length > inputLimit || masked.length > textLimit,
  };
}

function safePatch(patch: string) {
  const lines = patch.split("\n");
  const count = (mark: string) => lines.filter((line) => line.startsWith(mark)).length;
  const counts = { added: count("+"), removed: count("-") };
  const masked = displayPatch(patch.slice(0, inputLimit));
  if (masked === undefined) return { fields: { ...counts, hidden: true as const }, cut: false };
  const shown = masked
    .split("\n")
    .slice(0, patchLimit.lines)
    .join("\n")
    .slice(0, patchLimit.characters);
  return {
    fields: { ...counts, patch: shown },
    cut: patch.length > inputLimit || shown.length < masked.length,
  };
}

// The only place a tool call turns into something that is stored.
function describe(detail: ActionDetail, worktree: string) {
  const local = (path: string) =>
    worktree && path.startsWith(`${worktree}/`) ? path.slice(worktree.length + 1) : path;
  if (detail.kind === "command") {
    const command = safe(detail.command);
    return { detail: { kind: detail.kind, command: command.text }, cut: command.cut };
  }
  if (detail.kind === "tool") {
    const name = safe(detail.name);
    // The name is taken first: masking would replace a private path whole.
    const target =
      detail.target === undefined
        ? undefined
        : safe(
            privatePath(detail.target) ? basename(openedPath(detail.target)) : local(detail.target),
          );
    return {
      detail: { kind: detail.kind, name: name.text, ...(target && { target: target.text }) },
      cut: name.cut || !!target?.cut,
    };
  }
  const opened = openedPath(detail.path);
  const secret = privatePath(detail.path);
  const path = safe(secret ? basename(opened) : local(opened));
  const patch = !secret && detail.patch !== undefined ? safePatch(detail.patch) : undefined;
  const edit: LiveDetail = {
    kind: detail.kind,
    path: path.text,
    ...(detail.write && { write: true }),
    ...(secret ? { hidden: true } : patch?.fields),
  };
  return { detail: edit, cut: path.cut || !!patch?.cut, secret };
}

/** What each task's workers did, masked, in memory until the app quits. */
export class ActionLog {
  private readonly tasks = new Map<string, Task>();

  receive(taskId: string, worktree: string, data: SessionEvent["data"]) {
    switch (data.type) {
      case "action": {
        const { detail, cut, secret } = describe(data.detail, worktree);
        this.add(taskId, { state: "running", ...(data.helper && { helper: true }), detail }, cut, {
          call: data.id,
          secret,
        });
        break;
      }
      case "action-end":
        this.finish(taskId, data);
        break;
      case "line": {
        const { waiting } = this.task(taskId);
        if (data.state === "waiting") {
          waiting.set(data.id, data.text);
          break;
        }
        const text = waiting.get(data.id);
        waiting.delete(data.id);
        if (data.state === "taken" && text !== undefined) {
          const line = safe(text);
          this.add(taskId, { state: "ok", detail: { kind: "line", text: line.text } }, line.cut);
        }
        break;
      }
      case "turn-end":
        this.settle(taskId, data.stopped ? "stopped" : "ok");
        break;
    }
  }

  /** The session is over: nothing runs and no line will be taken. */
  end(taskId: string) {
    this.settle(taskId, "stopped");
    this.tasks.get(taskId)?.waiting.clear();
  }

  since(taskId: string, rev: number) {
    const task = this.tasks.get(taskId);
    const actions = task?.entries.filter(({ action }) => action.rev > rev) ?? [];
    return { actions: actions.map(({ action }) => action), rev: task?.rev ?? 0 };
  }

  rev(taskId: string) {
    return this.tasks.get(taskId)?.rev || undefined;
  }

  private task(taskId: string) {
    let task = this.tasks.get(taskId);
    if (!task) {
      task = { rev: 0, serial: 0, entries: [], waiting: new Map() };
      this.tasks.set(taskId, task);
    }
    return task;
  }

  private add(
    taskId: string,
    action: Pick<LiveAction, "state" | "helper" | "detail">,
    cut: boolean,
    entry: Omit<Entry, "action"> = {},
  ) {
    const task = this.task(taskId);
    task.entries.push({
      ...entry,
      action: {
        id: ++task.serial,
        rev: ++task.rev,
        at: Date.now(),
        ...action,
        ...(cut && { cut: true }),
      },
    });
    if (task.entries.length > liveActionLimit) task.entries.shift();
  }

  // Also an entry that a turn's end has closed: the call's own word wins.
  private finish(taskId: string, end: Extract<SessionEvent["data"], { type: "action-end" }>) {
    const task = this.tasks.get(taskId);
    const entry = task?.entries.findLast(({ call }) => call === end.id);
    if (!task || !entry) return;
    delete entry.call;
    const { action } = entry;
    const stopped = end.stopped || action.state === "stopped";
    let { detail, cut } = action;
    if (detail.kind === "edit") {
      const patch = end.patch !== undefined && !entry.secret ? safePatch(end.patch) : undefined;
      // A real patch replaces the one made from the input, hidden or not.
      if (patch) {
        const { patch: _patch, hidden: _hidden, ...rest } = detail;
        detail = { ...rest, ...patch.fields };
        cut = patch.cut || undefined;
      }
      if (end.created) detail = { ...detail, created: true };
    }
    entry.action = {
      ...action,
      rev: ++task.rev,
      state: end.failed ? (stopped ? "stopped" : "failed") : "ok",
      detail,
      cut,
    };
  }

  private settle(taskId: string, state: "ok" | "stopped") {
    const task = this.tasks.get(taskId);
    if (!task) return;
    for (const entry of task.entries)
      if (entry.action.state === "running")
        entry.action = { ...entry.action, rev: ++task.rev, state };
  }
}
