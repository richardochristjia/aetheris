import { useLayoutEffect, useRef, useState } from "react";
import type { TaskSummary } from "../shared/contracts";
import { FirstMate } from "./FirstMate";
import { Avatar } from "./home/Avatar";
import { CardFrame } from "./home/CardFrame";
import { Session } from "./Session";
import { CREW_NAMES } from "./home/model";
import { attention, type HelperNode, helperTree, overlapFiles, stateLabel } from "./task-labels";

export const workerName = {
  pi: "Pi",
  claude: "Claude",
  antigravity: "Antigravity",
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
          {view === "Workflow" ? (
            <Workflow task={task} onShowCard={onShowCard} />
          ) : (
            <Graph task={task} />
          )}
        </CardFrame>
      )}
    </section>
  );
}

const order = ["forge", "approve-plan", "ship-plan"] as const;
const tiles = ["Forge", "Approve plan", "Ship plan", "Delivered"];
const tierLine = {
  S: "Small change: build, test, commit.",
  M: "Everyday change: one review and verify.",
  L: "Full pipeline: four-angle review, falsify, browser walkthrough.",
};
const deliveryWords = {
  planned: "planned",
  reported: "reported by the worker",
  verified: "verified",
};
const marks = { done: "✓", failed: "✕", skipped: "–", incomplete: "•" };

function Workflow({ task, onShowCard }: { task: TaskSummary; onShowCard?: () => void }) {
  const { workflow } = task;
  const delivery = workflow?.delivery;
  const steps = workflow?.steps ?? [];
  const count = (status: string) => steps.filter((s) => s.status === status).length;
  const index = workflow ? order.indexOf(workflow.phase as (typeof order)[number]) : -1;
  const delivered =
    delivery?.status !== undefined && delivery.status !== "planned"
      ? true
      : task.state === "completed" && !steps.some((s) => s.status === "failed");
  const current = delivered ? 3 : index;
  return (
    <section aria-label="Workflow" className="rec">
      <h3>{phases[workflow?.phase ?? task.mode]}</h3>
      {index >= 0 && (
        <ol className="rec-tiles">
          {tiles.map((name, i) => (
            <li key={name} data-state={i < current ? "done" : i === current ? "current" : "later"}>
              {name}
            </li>
          ))}
        </ol>
      )}
      {workflow?.tier && (
        <p className="rec-tier">
          <span className="hm-pill-ok">Tier {workflow.tier}</span> {tierLine[workflow.tier]}{" "}
          <span className="muted">{workflow.loop} loop</span>
        </p>
      )}
      {steps.length ? (
        <>
          <p className="rec-count">
            {count("done")} done · {count("failed")} failed · {count("skipped")} skipped
          </p>
          <div className="rec-bar" aria-hidden="true">
            {steps.map((s) => (
              <i key={s.name} data-state={s.status} />
            ))}
          </div>
          <ol className="rec-steps">
            {steps.map((step) => (
              <li key={step.name}>
                <span className="rec-mark" data-state={step.status} aria-hidden="true">
                  {marks[step.status]}
                </span>
                <span>{step.name}</span>
                <strong data-state={step.status}>{step.status}</strong>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="muted">
          {task.mode === "ordinary"
            ? "This task runs without a plan workflow."
            : "No checkpoints recorded yet."}
        </p>
      )}
      {delivery && (
        <div className="rec-delivery">
          <span aria-hidden="true">⎇</span>
          <p>
            {deliveryMode[delivery.mode]} · {deliveryWords[delivery.status]}
            <small>Aetheris never merges</small>
          </p>
          {onShowCard && (
            <button type="button" className="hm-cbtn" onClick={onShowCard}>
              Show the card
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function Branch({ nodes }: { nodes: HelperNode[] }) {
  return (
    <ul className="rec-tree">
      {nodes.map(({ helper, children }) => (
        <li key={helper.id}>
          <span className="rec-node">
            <i className="rec-dot" data-state={helper.state} aria-hidden="true" />
            <b>{helper.name}</b>
            <code>#{helper.id}</code>
            <span className="muted">{helper.state}</span>
          </span>
          {children.length > 0 && <Branch nodes={children} />}
        </li>
      ))}
    </ul>
  );
}

function Graph({ task }: { task: TaskSummary }) {
  const helpers = task.workflow?.helpers ?? [];
  const states = [...new Set(helpers.map((h) => h.state))];
  return (
    <section aria-label="Graph" className="rec">
      {helpers.length ? (
        <>
          <p className="rec-count">
            {states.map((s) => `${helpers.filter((h) => h.state === s).length} ${s}`).join(" · ")}
          </p>
          <ul className="rec-tree rec-root">
            <li>
              <span className="rec-node">
                <Avatar agent={task.crew} size={22} />
                <b>
                  {CREW_NAMES[task.crew]} · {workerName[task.backend]}
                </b>
                <span className="muted">{stateLabel[task.state]}</span>
              </span>
              <Branch nodes={helperTree(helpers)} />
            </li>
          </ul>
        </>
      ) : (
        <p className="muted">No helper activity recorded.</p>
      )}
    </section>
  );
}
