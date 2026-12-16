import { isRunning, type TaskOverlap, type TaskState } from "../shared/contracts";

export interface OverlapCandidate {
  id: string;
  key: string;
  project: string;
  readOnly: boolean;
  state: TaskState;
}

// File-level heads-up: editing tasks in one repository, at least one still running, that changed the same path.
export function overlapsFor(
  tasks: OverlapCandidate[],
  paths: ReadonlyMap<string, readonly string[]>,
): Map<string, TaskOverlap[]> {
  const live = tasks.filter(
    (task) =>
      !task.readOnly &&
      (isRunning(task.state) || task.state === "completed") &&
      paths.get(task.id)?.length,
  );
  const result = new Map<string, TaskOverlap[]>();
  for (const [i, a] of live.entries()) {
    const mine = new Set(paths.get(a.id));
    for (const b of live.slice(i + 1)) {
      if (a.project !== b.project || !(isRunning(a.state) || isRunning(b.state))) continue;
      const shared = (paths.get(b.id) ?? []).filter((path) => mine.has(path)).sort();
      if (!shared.length) continue;
      const entry = (other: OverlapCandidate): TaskOverlap => ({
        key: other.key,
        files: shared.slice(0, 3),
        more: Math.max(0, shared.length - 3),
      });
      result.set(a.id, [...(result.get(a.id) ?? []), entry(b)]);
      result.set(b.id, [...(result.get(b.id) ?? []), entry(a)]);
    }
  }
  for (const list of result.values()) list.sort((x, y) => x.key.localeCompare(y.key));
  return result;
}
