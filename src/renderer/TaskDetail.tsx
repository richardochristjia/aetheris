import { useState } from "react";
import type { TaskState, TaskSummary, WorkflowView } from "../shared/contracts";
import { FirstMate } from "./FirstMate";
import { Session } from "./Session";

export const workerName = { pi: "Pi", claude: "Claude", antigravity: "Antigravity" };
export const stateLabel: Record<TaskState, string> = {
  starting: "Starting",
  prepared: "Prepared",
  active: "Active",
  "awaiting-input": "Awaiting input",
  stopped: "Stopped",
  interrupted: "Interrupted",
  completed: "Completed",
  failed: "Failed",
};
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

export function attention(task: TaskSummary) {
  const view = task.conversation;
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

export function progress(task: TaskSummary) {
  const workflow = task.workflow;
  const phase = workflow?.phase ?? task.mode;
  const last = workflow?.steps.at(-1);
  const delivery = workflow?.delivery;
  return [
    workflow?.saved && "Saved progress",
    phase !== "ordinary" && phases[phase],
    last && `${last.name} ${last.status}`,
    delivery && `${deliveryMode[delivery.mode]} ${delivery.status}`,
  ]
    .filter(Boolean)
    .map((item) => ` · ${item}`)
    .join("");
}

const views = ["Workflow", "Graph", "Session", "First Mate"] as const;
export function TaskDetail({ task, close }: { task: TaskSummary; close(): void }) {
  const [view, setView] = useState<(typeof views)[number]>(
    attention(task) || task.mode === "ordinary" ? "Session" : "Workflow",
  );
  return (
    <>
      <header className="detail-header">
        <div>
          <span className="metadata">
            {task.projectName} · {workerName[task.backend]} · {stateLabel[task.state]}
          </span>
          <h2>{task.brief}</h2>
        </div>
        <button type="button" onClick={close}>
          Done
        </button>
      </header>
      <fieldset aria-label="Task views" className="switcher">
        {views.map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={name === view}
            onClick={() => setView(name)}
          >
            {name}
          </button>
        ))}
      </fieldset>
      {task.workflow?.saved && (
        <p className="muted">
          Saved progress from the previous session. Checkpoints and delivery have not been
          rechecked.
        </p>
      )}
      {task.issue && <p role="alert">{task.issue}</p>}
      {task.workflow?.issue && <p role="status">{task.workflow.issue}</p>}
      {view !== "Session" && attention(task) && (
        <button type="button" className="primary" onClick={() => setView("Session")}>
          {attention(task)}
        </button>
      )}
      {view === "Workflow" && <Workflow task={task} />}
      {view === "Graph" && <Graph task={task} />}
      {view === "First Mate" && <FirstMate key={task.generation} task={task} />}
      {view === "Session" && <Session key={task.generation} task={task} />}
    </>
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
                From {h.parentId ? parentName(helpers, h.parentId) : workerName[task.backend]}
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
