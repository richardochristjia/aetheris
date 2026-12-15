import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TaskSummary } from "../../shared/contracts";
import { ActivityPanel } from "./ActivityPanel";
import { Backdrop } from "./Backdrop";
import { ChatBar } from "./ChatBar";
import type { CoreState } from "./CoreTile";
import { CrewOrbit } from "./CrewOrbit";
import { type ActivityLine, activityFrom, appendActivity, groupOf, groupTasks } from "./model";
import { type PanelsSetting, parsePanels } from "./panels";
import { TasksPanel } from "./TasksPanel";
import { TopBar } from "./TopBar";

function countTasks(tasks: readonly TaskSummary[]) {
  const counts = { waiting: 0, working: 0, idle: 0 };
  for (const task of tasks) {
    const group = groupOf(task);
    counts[group === "done" ? "idle" : group] += 1;
  }
  return counts;
}

/** The Home screen. `tasks` is undefined while the first snapshot loads. */
export function Home({
  tasks,
  failed,
  onOpen,
  onNewTask,
}: {
  /** Newest first, as the store lists them. */
  tasks: TaskSummary[] | undefined;
  failed: boolean;
  onOpen: (taskId: string) => void;
  onNewTask: () => void;
}) {
  const chatInput = useRef<HTMLInputElement>(null);
  const [panels, setPanels] = useState(() => parsePanels(null));
  const [thinking, setThinking] = useState(false);
  const [lines, setLines] = useState<ActivityLine[]>([]);
  const previous = useRef<TaskSummary[] | null>(null);

  useEffect(() => {
    let disposed = false;
    window.aetheris
      .getSetting("panels")
      .then((stored) => !disposed && setPanels(parsePanels(stored)))
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, []);

  // The first snapshot is a baseline: later ones add a line per change.
  useEffect(() => {
    if (!tasks) return;
    const added = activityFrom(previous.current, tasks, Date.now());
    previous.current = tasks;
    if (added.length) setLines((all) => appendActivity(all, added));
  }, [tasks]);

  const toggleRails = useCallback(() => {
    const next: PanelsSetting = { ...panels, railsHidden: !panels.railsHidden };
    setPanels(next);
    window.aetheris.setSetting({ key: "panels", value: next }).catch(() => {});
  }, [panels]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key === ".") {
        event.preventDefault();
        toggleRails();
      } else if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        chatInput.current?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleRails]);

  const live = tasks && !failed ? tasks : undefined;
  const groups = useMemo(() => groupTasks(live ?? []), [live]);
  const showRails = !panels.railsHidden;
  const coreState: CoreState = thinking ? "think" : "idle";

  return (
    <main className="hm-home">
      <Backdrop />
      <h1 className="hm-sr">Home</h1>
      <TopBar
        counts={countTasks(live ?? [])}
        onNewTask={live ? onNewTask : undefined}
        onFocusChat={() => chatInput.current?.focus()}
      />
      <div className="hm-body">
        {showRails && lines.length > 0 && (
          <aside className="hm-rail hm-rail-left" aria-label="Left rail">
            <ActivityPanel lines={lines} />
          </aside>
        )}
        <div className="hm-center">
          <div className="hm-stage-wrap">
            {failed ? (
              <p className="hm-status" role="alert">
                Could not load tasks. Restart Aetheris to reconnect.
              </p>
            ) : !tasks ? (
              <p className="hm-status" role="status">
                Loading tasks…
              </p>
            ) : (
              <CrewOrbit tasks={tasks} labels="model" coreState={coreState} onOpen={onOpen} />
            )}
          </div>
          {live && <ChatBar tasks={live} inputRef={chatInput} onThinking={setThinking} />}
        </div>
        {showRails && groups.length > 0 && (
          <aside className="hm-rail hm-rail-right" aria-label="Right rail">
            <TasksPanel groups={groups} onOpen={onOpen} />
          </aside>
        )}
      </div>
    </main>
  );
}
