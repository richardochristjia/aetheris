import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TaskSummary } from "../shared/contracts";
import { NewTaskForm, type NewTaskDraft } from "./NewTaskForm";
import { Home } from "./home/Home";
import { TaskDetail } from "./TaskDetail";

export function App() {
  // `creating` is open while set; More options on a proposal card carries its draft.
  const [creating, setCreating] = useState<{ draft?: NewTaskDraft }>();
  const [selected, setSelected] = useState<string>();
  const [tasks, setTasks] = useState<TaskSummary[]>();
  const [failed, setFailed] = useState(false);
  const task = tasks?.find((t) => t.id === selected);
  const closeNewTask = () => setCreating(undefined);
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

  return (
    <>
      <Home
        tasks={tasks}
        failed={failed}
        onOpen={setSelected}
        onNewTask={(draft) => setCreating({ draft })}
      />
      {creating && (
        <Modal title="New task" close={closeNewTask}>
          <NewTaskForm close={closeNewTask} draft={creating.draft} />
        </Modal>
      )}
      {task && !failed && (
        <Modal title="Task details" close={closeDetails}>
          <TaskDetail task={task} close={closeDetails} />
        </Modal>
      )}
    </>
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
