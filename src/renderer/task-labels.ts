import type { TaskOverlap, TaskState, TaskSummary } from "../shared/contracts";
import { endCard, hasStoredAnswer, openFor, waitsOnUser } from "../shared/waiting";

export const stateLabel: Record<TaskState, string> = {
  starting: "Starting",
  prepared: "Prepared",
  active: "Active",
  "awaiting-input": "Waiting on you",
  stopped: "Stopped",
  interrupted: "Interrupted",
  completed: "Completed",
  failed: "Failed",
};

export { endCard, hasStoredAnswer, openFor, waitsOnUser };

export const attention = (task: TaskSummary) => openFor(task)?.label;

/** The status word shown for a task. */
export function stateWord(task: TaskSummary) {
  const failedTurn = endCard(task) && (task.state === "failed" || task.state === "interrupted");
  if (failedTurn) return stateLabel[task.state];
  if (waitsOnUser(task)) return stateLabel["awaiting-input"];
  return openFor(task) ? "Set aside" : stateLabel[task.state];
}

/** Electron prefixes IPC errors with "Error invoking remote method"; keep only the cause. */
export const errorText = (reason: unknown, fallback: string) =>
  (reason instanceof Error && reason.message.split("Error: ").at(-1)) || fallback;

/** "AET-7: a.ts, b.ts and 2 more": the task that changed the same files. */
export const overlapFiles = ({ files, more }: TaskOverlap) =>
  `${files.join(", ")}${more ? ` and ${more} more` : ""}`;

/** Where the task started. Absent for a base the user typed. */
export function startNote({ start }: TaskSummary) {
  if (!start) return;
  // Not "unreachable": an expired sign-in ends here too.
  if (start.from === "last-fetched")
    return `Could not fetch from the remote. Started from the last fetched ${start.branch}.`;
  return `Started from ${start.from === "local" ? "your local " : ""}${start.branch}.`;
}

/** The note a running task must not leave to its record: the fetch failed. */
export const staleStartNote = (task: TaskSummary) =>
  task.start?.from === "last-fetched" ? startNote(task) : undefined;

type Helper = NonNullable<TaskSummary["workflow"]>["helpers"][number];
export interface HelperNode {
  helper: Helper;
  children: HelperNode[];
}

/** Nest helpers under their parent; a missing parent makes a root, and a cycle is cut where it closes. */
export function helperTree(helpers: Helper[]): HelperNode[] {
  const ids = new Set(helpers.map((h) => h.id));
  const kids = new Map<number | undefined, Helper[]>();
  for (const h of helpers) {
    const key = h.parentId !== undefined && ids.has(h.parentId) ? h.parentId : undefined;
    kids.set(key, [...(kids.get(key) ?? []), h]);
  }
  const seen = new Set<number>();
  const build = (parent: number | undefined): HelperNode[] =>
    (kids.get(parent) ?? []).flatMap((helper) => {
      if (seen.has(helper.id)) return [];
      seen.add(helper.id);
      return [{ helper, children: build(helper.id) }];
    });
  const roots = build(undefined);
  // A pure cycle has no root: surface each unseen member as a root so nothing disappears.
  for (const helper of helpers) {
    if (seen.has(helper.id)) continue;
    seen.add(helper.id);
    roots.push({ helper, children: build(helper.id) });
  }
  return roots;
}
