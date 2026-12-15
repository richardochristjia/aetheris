import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TaskSummary } from "../shared/contracts";
import { NewTaskForm } from "./NewTaskForm";
import { TaskDetail, attention, progress, stateLabel, workerName } from "./TaskDetail";

export function App() {
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [tasks, setTasks] = useState<TaskSummary[]>();
  const [failed, setFailed] = useState(false);
  const task = tasks?.find((t) => t.id === selected);
  const closeNewTask = () => setCreating(false);
  const closeDetails = () => setSelected(undefined);

  useEffect(() => {
    // Coalesce streaming updates. Never let a slow earlier snapshot replace a newer decision.
    let disposed = false;
    let loading = false;
    let pending = false;
    async function refresh() {
      if (loading) {
        pending = true;
        return;
      }
      loading = true;
      try {
        const snapshot = await window.aetheris.listTasks();
        if (!disposed) {
          setTasks(snapshot);
          setFailed(false);
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        loading = false;
        if (pending && !disposed) {
          pending = false;
          void refresh();
        }
      }
    }
    const unsubscribe = window.aetheris.onTasksChanged(refresh);
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const groups = {
    "Needs you": [] as TaskSummary[],
    "In progress": [] as TaskSummary[],
    Results: [] as TaskSummary[],
  };
  for (const task of tasks ?? []) {
    if (attention(task)) groups["Needs you"].push(task);
    else if (task.state === "active" || task.state === "starting") groups["In progress"].push(task);
    else groups.Results.push(task);
  }
  return (
    <main>
      <header className="page-header">
        <h1>Home</h1>
        {tasks && !failed && (
          <button
            type="button"
            className="primary"
            aria-hidden={creating}
            onClick={() => setCreating(true)}
          >
            <span aria-hidden="true">＋ </span>New task
          </button>
        )}
      </header>
      {failed ? (
        <p role="alert">Could not load tasks. Restart Aetheris to reconnect.</p>
      ) : !tasks ? (
        <p role="status">Loading tasks…</p>
      ) : !tasks.length ? (
        <div className="empty">
          <svg
            viewBox="0 0 64 64"
            width="64"
            height="64"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
            aria-hidden="true"
          >
            <rect x="11" y="8" width="42" height="48" rx="9" />
            <path
              d="m20 24 4 4 8-9m4 6h8m-24 14 4 4 8-9m4 6h8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <h2>No tasks yet.</h2>
          <p>
            Choose a Git repository and give a worker a brief.
            <br />
            Each task runs in its own worktree.
          </p>
        </div>
      ) : (
        Object.entries(groups).map(([title, group]) =>
          group.length ? (
            <section key={title} aria-label={title} className="group">
              <h2>
                {title} <span>{group.length}</span>
              </h2>
              <ul className="tasks">
                {group.map((task) => {
                  const action = attention(task);
                  return (
                    <li key={task.id}>
                      <button type="button" className="task" onClick={() => setSelected(task.id)}>
                        <span className="dot" data-state={action ? "attention" : task.state} />
                        <span className="summary">
                          <strong>{task.brief}</strong>
                          <span className="metadata">
                            {task.key} · {task.projectName} · {workerName[task.backend]} ·{" "}
                            {stateLabel[task.state]}
                            {progress(task)}
                          </span>
                        </span>
                        <span className="action">
                          {action ?? "Details"} <span aria-hidden="true">›</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null,
        )
      )}
      {creating && (
        <Modal title="New task" close={closeNewTask}>
          <NewTaskForm close={closeNewTask} />
        </Modal>
      )}
      {task && !failed && (
        <Modal title="Task details" close={closeDetails}>
          <TaskDetail task={task} close={closeDetails} />
        </Modal>
      )}
    </main>
  );
}

function Modal({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!ref.current?.querySelector("fieldset:disabled")) close();
      }}
    >
      {children}
    </dialog>
  );
}
