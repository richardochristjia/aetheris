import type { TaskOverlap, TaskState, TaskSummary } from "../shared/contracts";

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

/** Electron prefixes IPC errors with "Error invoking remote method"; keep only the cause. */
export const errorText = (reason: unknown, fallback: string) =>
  (reason instanceof Error && reason.message.split("Error: ").at(-1)) || fallback;

/** "AET-7: a.ts, b.ts and 2 more": the task that changed the same files. */
export const overlapFiles = ({ files, more }: TaskOverlap) =>
  `${files.join(", ")}${more ? ` and ${more} more` : ""}`;
