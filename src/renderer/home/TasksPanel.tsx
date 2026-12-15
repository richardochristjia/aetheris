import type { TaskSummary } from "../../shared/contracts";
import { Avatar } from "./Avatar";
import { briefTitle, groupOf, rowName, type TaskGroup } from "./model";

export function TasksPanel({
  groups,
  onOpen,
}: {
  groups: readonly TaskGroup[];
  onOpen: (taskId: string) => void;
}) {
  return (
    <section className="hm-panel" aria-label="Tasks">
      <h2 className="hm-panel-title">Tasks</h2>
      {groups.map((group) => (
        <section key={group.id} className="hm-group" aria-label={group.label}>
          <div className="hm-group-title" aria-hidden="true">
            {group.label} · {group.tasks.length}
          </div>
          <ul>
            {group.tasks.map((task) => (
              <li key={task.id}>
                <TaskRow task={task} onOpen={onOpen} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  );
}

function TaskRow({ task, onOpen }: { task: TaskSummary; onOpen: (taskId: string) => void }) {
  const group = groupOf(task);
  return (
    <button
      type="button"
      className={`hm-row hm-row-${group}`}
      aria-label={rowName(task)}
      onClick={() => onOpen(task.id)}
    >
      <span className="hm-mark" aria-hidden="true" />
      <span className="hm-row-key" aria-hidden="true">
        {task.key}
      </span>
      <span className="hm-row-title">{briefTitle(task.brief)}</span>
      <Avatar agent={task.crew} size={16} />
    </button>
  );
}
