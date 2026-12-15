import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Repository, TaskSummary } from "../../shared/contracts";
import type { NewTaskDraft } from "../NewTaskForm";
import { ActivityPanel } from "./ActivityPanel";
import { Backdrop } from "./Backdrop";
import { CardStack } from "./CardStack";
import { ChatBar } from "./ChatBar";
import type { CoreState } from "./CoreTile";
import { CrewOrbit } from "./CrewOrbit";
import {
  type ActivityLine,
  activityFrom,
  appendActivity,
  draftedLine,
  groupOf,
  groupTasks,
  nextKey,
  type Proposal,
  proposedRows,
} from "./model";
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
  onNewTask: (draft?: NewTaskDraft) => void;
}) {
  const chatInput = useRef<HTMLInputElement>(null);
  const [panels, setPanels] = useState(() => parsePanels(null));
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [thinking, setThinking] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const proposalId = useRef(0);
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

  // A started task can add a registry entry or change its counts: reload on every change.
  useEffect(() => {
    let disposed = false;
    const load = () =>
      window.aetheris
        .listRepositories()
        .then((list) => !disposed && setRepositories(list))
        .catch(() => {});
    load();
    const off = window.aetheris.onTasksChanged(load);
    return () => {
      disposed = true;
      off();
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

  const addProposal = useCallback(
    async (found: Omit<Proposal, "id" | "question">, question: string) => {
      const id = ++proposalId.current;
      setProposals((all) => [...all, { ...found, id, question }]);
      try {
        // The registry can change without a task change (a folder registered elsewhere): re-read it.
        const list = await window.aetheris.listRepositories();
        setRepositories(list);
        const repository = list.find((r) => r.id === found.repositoryId);
        if (repository) {
          const line = draftedLine(nextKey(repository), id, Date.now());
          setLines((all) => appendActivity(all, [line]));
        }
      } catch {}
    },
    [],
  );

  const live = tasks && !failed ? tasks : undefined;
  const groups = useMemo(() => groupTasks(live ?? []), [live]);
  const showRails = !panels.railsHidden;
  const proposed = proposedRows(proposals, repositories, tasks?.length ?? 0);
  // The newest proposal whose repository is still registered; the others wait in the Tasks panel.
  const open = proposals.findLast((p) => repositories.some((r) => r.id === p.repositoryId));
  const openRepository = repositories.find((r) => r.id === open?.repositoryId);
  const drop = (id: number) => setProposals((all) => all.filter((p) => p.id !== id));
  const coreState: CoreState = thinking ? "think" : "idle";

  return (
    <main className="hm-home">
      <Backdrop />
      <h1 className="hm-sr">Home</h1>
      <TopBar
        counts={countTasks(live ?? [])}
        onNewTask={live ? () => onNewTask() : undefined}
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
              <div className={open ? "hm-stage-layer hm-stage-dim" : "hm-stage-layer"}>
                <CrewOrbit
                  tasks={tasks}
                  labels="model"
                  coreState={coreState}
                  dim={unavailable}
                  onOpen={onOpen}
                />
              </div>
            )}
            {open && openRepository && (
              <div className="hm-card-slot">
                <CardStack
                  key={open.id}
                  proposal={open}
                  repository={openRepository}
                  taskCount={tasks?.length ?? 0}
                  onStarted={() => drop(open.id)}
                  onMore={(draft) => {
                    drop(open.id);
                    onNewTask(draft);
                  }}
                  onDecline={() => drop(open.id)}
                />
              </div>
            )}
          </div>
          {live && (
            <ChatBar
              tasks={live}
              repositories={repositories}
              inputRef={chatInput}
              onThinking={setThinking}
              onUnavailable={setUnavailable}
              onProposal={addProposal}
            />
          )}
        </div>
        {showRails && (groups.length > 0 || proposed.length > 0) && (
          <aside className="hm-rail hm-rail-right" aria-label="Right rail">
            <TasksPanel groups={groups} proposed={proposed} onOpen={onOpen} />
          </aside>
        )}
      </div>
    </main>
  );
}
