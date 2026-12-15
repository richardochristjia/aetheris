import { useEffect, useState } from "react";
import type { TaskSummary } from "../shared/contracts";

import { NewTaskForm } from "./NewTaskForm";

export function App() {
  const [creating, setCreating] = useState(false);
  const [tasks, setTasks] = useState<TaskSummary[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const refresh = () => {
      window.aetheris.listTasks().then(
        (updated) => {
          setTasks(updated);
          setFailed(false);
        },
        () => setFailed(true),
      );
    };
    const unsubscribe = window.aetheris.onTasksChanged(refresh);
    refresh();
    return unsubscribe;
  }, []);
  return (
    <main>
      <h1>Home</h1>
      {tasks &&
        (creating ? (
          <NewTaskForm
            onCreated={(updated) => {
              setTasks(updated);
              setCreating(false);
            }}
            onCancel={() => setCreating(false)}
          />
        ) : (
          <button type="button" onClick={() => setCreating(true)}>
            New task
          </button>
        ))}
      {failed ? (
        <p role="alert">Could not load tasks. Restart Aetheris to reconnect.</p>
      ) : !tasks ? (
        <p role="status">Loading tasks…</p>
      ) : !tasks.length ? (
        <p>No tasks yet.</p>
      ) : (
        <ul>
          {tasks.map((task) => (
            <li key={task.id}>
              {task.brief} · {task.backend} · {task.mode === "forge" && "Forge · "}
              {task.state}
              {task.issue && <p role="alert">{task.issue}</p>}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
