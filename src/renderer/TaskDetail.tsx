import { useLayoutEffect, useRef, useState } from "react";
import type { TaskSummary, WorkflowView } from "../shared/contracts";
import { FirstMate } from "./FirstMate";
import { Avatar } from "./home/Avatar";
import { CardFrame } from "./home/CardFrame";
import { Session } from "./Session";
import { attention, overlapFiles, stateLabel } from "./task-labels";

export const workerName = { pi: "Pi", claude: "Claude", antigravity: "Antigravity" };
const phases = {
  forge: "Forge",
  "approve-plan": "Approve Plan",
  "ship-plan": "Ship Plan",
  ordinary: "Ordinary session",
};
const deliveryMode = {
  local: "Local branch",
  push: "Push",
  pr: "Pull request",
  "draft-pr": "Draft pull request",
};

const views = ["Workflow", "Graph", "Session", "First Mate"] as const;
export function TaskDetail({ task, onShowCard }: { task: TaskSummary; onShowCard?: () => void }) {
  const [view, setView] = useState<(typeof views)[number]>(
    attention(task) || task.mode === "ordinary" ? "Session" : "Workflow",
  );
  const record = useRef<HTMLElement>(null);
  const positions = useRef<Partial<Record<(typeof views)[number], number>>>({});
  const focusView = useRef(false);
  function select(next: (typeof views)[number]) {
    if (next === view) return;
    positions.current[view] = record.current?.querySelector(".hm-frame-body")?.scrollTop;
    focusView.current = true;
    setView(next);
  }
  useLayoutEffect(() => {
    const body = record.current?.querySelector(".hm-frame-body");
    if (body) body.scrollTop = positions.current[view] ?? 0;
    if (focusView.current) {
      focusView.current = false;
      record.current
        ?.querySelector<HTMLElement>('.switcher [aria-pressed="true"]')
        ?.focus({ preventScroll: true });
    }
  }, [view]);

  const header = (
    <>
      <div className="record-head">
        <span className="metadata record-meta">
          <span className={attention(task) ? "pill pill-attn" : "pill"}>
            {stateLabel[task.state]}
          </span>
          <span>
            <b>{task.key}</b> · {task.projectName} · {workerName[task.backend]}
          </span>
        </span>
        <div className="record-title">
          <Avatar agent={task.crew} size={28} />
          <h2>{task.brief.split("\n", 1)[0]}</h2>
        </div>
      </div>
      <fieldset aria-label="Task views" className="switcher">
        {views.map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={name === view}
            onClick={() => select(name)}
          >
            {name}
          </button>
        ))}
        {view !== "Session" && attention(task) && (
          <button type="button" className="attention" onClick={() => select("Session")}>
            {attention(task)}
          </button>
        )}
      </fieldset>
    </>
  );
  const notices = (
    <>
      {task.workflow?.saved && (
        <p className="muted">
          Saved progress from the previous session. Checkpoints and delivery have not been
          rechecked.
        </p>
      )}
      {task.overlaps && (
        <p className="muted">
          Also changed in {task.overlaps.map((o) => `${o.key}: ${overlapFiles(o)}`).join("; ")}
        </p>
      )}
      {task.issue && <p role="alert">{task.issue}</p>}
      {task.workflow?.issue && <p role="status">{task.workflow.issue}</p>}
    </>
  );
  return (
    <section ref={record} className="record fx hm-frame-form" aria-label="Task details">
      {view === "First Mate" ? (
        <FirstMate key={task.generation} task={task} header={header} notices={notices} />
      ) : view === "Session" ? (
        <Session
          key={task.generation}
          task={task}
          onShowCard={onShowCard}
          header={header}
          notices={notices}
        />
      ) : (
        <CardFrame header={header}>
          {notices}
          {view === "Workflow" ? <Workflow task={task} /> : <Graph task={task} />}
        </CardFrame>
      )}
    </section>
  );
}

function Workflow({ task }: { task: TaskSummary }) {
  const { workflow } = task;
  const delivery = workflow?.delivery;
  return (
    <section aria-label="Workflow">
      <h3>{phases[workflow?.phase ?? task.mode]}</h3>
      {workflow?.tier && (
        <p>
          Tier {workflow.tier} · {workflow.loop} loop
        </p>
      )}
      {workflow?.steps.length ? (
        <ol className="steps">
          {workflow.steps.map((step) => (
            <li key={step.name}>
              <span>{step.name}</span>
              <strong data-state={step.status}>{step.status}</strong>
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted">
          {task.mode === "ordinary"
            ? "This task runs without a plan workflow."
            : "No checkpoints recorded yet."}
        </p>
      )}
      {delivery && (
        <p>
          {deliveryMode[delivery.mode]} ·{" "}
          {delivery.status === "reported" ? "Reported by the worker, unverified" : delivery.status}
        </p>
      )}
    </section>
  );
}

function Graph({ task }: { task: TaskSummary }) {
  const helpers = task.workflow?.helpers ?? [];
  return (
    <section aria-label="Graph">
      <h3>
        {workerName[task.backend]} · {stateLabel[task.state]}
      </h3>
      {helpers.length ? (
        <ul className="tree">
          {helpers.map((h) => (
            <li key={h.id}>
              <strong>
                {h.name} {h.id}
              </strong>{" "}
              · {h.state}
              <span className="metadata">
                {task.key} · From{" "}
                {h.parentId ? parentName(helpers, h.parentId) : workerName[task.backend]}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No helper activity recorded.</p>
      )}
    </section>
  );
}

function parentName(helpers: WorkflowView["helpers"], id: number) {
  return `${helpers.find((h) => h.id === id)?.name ?? "Helper"} ${id}`;
}
