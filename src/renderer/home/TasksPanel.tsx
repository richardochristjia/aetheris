import type { TaskSummary } from "../../shared/contracts";
import { Avatar } from "./Avatar";
import {
  briefTitle,
  FOCUS_DIM,
  groupOf,
  isDimmed,
  type ProposedRow,
  rowName,
  type TaskGroup,
} from "./model";

export function TasksPanel({
  groups,
  proposed,
  onOpen,
  focus = null,
}: {
  groups: readonly TaskGroup[];
  /** Drafts Xenon proposed that nobody has started yet. */
  proposed: readonly ProposedRow[];
  onOpen: (taskId: string) => void;
  /** Repository name kept lit; the others' rows dim. */
  focus?: string | null;
}) {
  const group = (g: TaskGroup) => (
    <section key={g.id} className={`hm-group hm-group-${g.id}`} aria-label={g.label}>
      <div className="hm-group-title" aria-hidden="true">
        {g.label} · {g.tasks.length}
      </div>
      <ul>
        {g.tasks.map((task) => (
          <li key={task.id}>
            <TaskRow task={task} onOpen={onOpen} dim={isDimmed(focus, task.repository)} />
          </li>
        ))}
      </ul>
    </section>
  );
  // Proposed sits after Waiting on you and before the rest.
  const split = groups.findIndex((g) => g.id !== "waiting");
  const head = split < 0 ? groups : groups.slice(0, split);
  const tail = split < 0 ? [] : groups.slice(split);
  return (
    <section className="hm-panel" aria-label="Tasks">
      <h2 className="hm-panel-title">Tasks</h2>
      {head.map(group)}
      {proposed.length > 0 && (
        <section className="hm-group" aria-label="Proposed">
          <div className="hm-group-title" aria-hidden="true">
            Proposed · {proposed.length}
          </div>
          <ul>
            {proposed.map((row) => (
              <li key={row.id} className="hm-row hm-row-draft">
                <span className="hm-mark" aria-hidden="true" />
                <span className="hm-row-key">{row.key}</span>
                <span className="hm-row-title">{row.title}</span>
                <Avatar agent={row.crew} size={16} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {tail.map(group)}
    </section>
  );
}

function TaskRow({
  task,
  onOpen,
  dim,
}: {
  task: TaskSummary;
  onOpen: (taskId: string) => void;
  dim: boolean;
}) {
  const group = groupOf(task);
  return (
    <button
      type="button"
      className={`hm-row hm-row-${group}`}
      aria-label={rowName(task)}
      style={dim ? { opacity: FOCUS_DIM } : undefined}
      onClick={() => onOpen(task.id)}
    >
      <span className="hm-mark" aria-hidden="true" />
      <span className="hm-row-key" aria-hidden="true">
        {task.key}
      </span>{" "}
      <span className="hm-row-title">{briefTitle(task.brief)}</span>
      <Avatar agent={task.crew} size={16} />
    </button>
  );
}
