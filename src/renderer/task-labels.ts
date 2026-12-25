import { isRunning, type TaskOverlap, type TaskState, type TaskSummary } from "../shared/contracts";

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

/** A saved answer outlives the session; it waits for Done until the user closes the task. */
export const hasSavedAnswer = (task: TaskSummary) =>
  Boolean(
    task.readOnly &&
      (task.answer || task.answerHasAttachments) &&
      (task.state === "interrupted" || task.state === "failed"),
  );

export function attention(task: TaskSummary) {
  const view = task.conversation;
  if (hasSavedAnswer(task)) return "Read answer";
  // Only while the cause is known: older failures must not flood "Waiting on you".
  if (task.state === "failed" && task.issue) return "See what failed";
  if (task.state === "interrupted") return "Inspect session";
  if (view?.review) return "Review in Lavish";
  switch (view?.offers[0]?.kind) {
    case "permission":
      return "Review permission";
    case "question":
      return "Answer question";
    case "plan":
      return "Review plan";
  }
  if (view?.checkSession || task.state === "awaiting-input" || task.workflow?.issue)
    return "Check session";
}

/** A working Ship Plan sets `workflow.issue` until its step ends, so that alone is not waiting. */
export const waitsOnUser = (task: TaskSummary) =>
  isRunning(task.state) && Boolean(attention({ ...task, workflow: undefined }));

/** The status word shown for a task: a running one that waits on the user says so. */
export const stateWord = (task: TaskSummary) =>
  stateLabel[waitsOnUser(task) ? "awaiting-input" : task.state];

/** Electron prefixes IPC errors with "Error invoking remote method"; keep only the cause. */
export const errorText = (reason: unknown, fallback: string) =>
  (reason instanceof Error && reason.message.split("Error: ").at(-1)) || fallback;

/** "AET-7: a.ts, b.ts and 2 more": the task that changed the same files. */
export const overlapFiles = ({ files, more }: TaskOverlap) =>
  `${files.join(", ")}${more ? ` and ${more} more` : ""}`;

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
