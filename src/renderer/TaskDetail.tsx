import { useLayoutEffect, useRef, useState } from "react";
import type { TaskSummary } from "../shared/contracts";
import { CardsTab } from "./CardsTab";
import { ChangesTab } from "./ChangesTab";
import { FirstMate } from "./FirstMate";
import { Avatar } from "./home/Avatar";
import { CardFrame } from "./home/CardFrame";
import { Session } from "./Session";
import type { DraftHandle, Unsent } from "./home/drafts";
import { CREW_NAMES } from "./home/model";
import {
  attention,
  type HelperNode,
  helperTree,
  overlapFiles,
  startNote,
  stateWord,
  waitsOnUser,
} from "./task-labels";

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

const views = ["Workflow", "Graph", "Session", "Changes", "Cards", "First Mate"] as const;
const tone: Record<TaskSummary["state"], string> = {
  starting: "run",
  prepared: "run",
  active: "run",
  "awaiting-input": "attn",
  stopped: "idle",
  interrupted: "idle",
  completed: "ok",
  failed: "bad",
};
export function TaskDetail({
  task,
  onShowCard,
  draftOf,
  unsent,
  asked,
  autoAllowed,
  onAutoAllow,
}: {
  task: TaskSummary;
  onShowCard?: () => void;
  /** Home's draft of one of this task's cards. */
  draftOf: (ref: string) => DraftHandle;
  unsent: Unsent;
  /** The view last asked for, and when: by a search result or by "Review changes". */
  asked?: { at: number; view: "Cards" | "Changes" };
  /** Auto-allow is on for the task's repository. */
  autoAllowed?: boolean;
  /** Open Settings at the repositories, where Auto-allow is. */
  onAutoAllow: () => void;
}) {
  const [view, setView] = useState<(typeof views)[number]>(() => {
    if (asked) return asked.view;
    if (task.state === "completed" || task.state === "stopped") return "Cards";
    return attention(task) || task.mode === "ordinary" ? "Session" : "Workflow";
  });
  // A record that is already open switches too.
  const [answered, setAnswered] = useState(asked?.at);
  if (asked?.at !== answered) {
    setAnswered(asked?.at);
    if (asked) setView(asked.view);
  }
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
          <span className={waitsOnUser(task) ? "pill pill-attn" : `pill pill-${tone[task.state]}`}>
            {stateWord(task)}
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
      {task.start && <p className="muted">{startNote(task)}</p>}
      {task.merged && <p className="muted">Merged into {task.merged}.</p>}
      {task.removed && (
        <p className="muted">Its worktree is in the Trash, in the folder {task.id}.</p>
      )}
      {task.kept && <p className="muted">Its worktree stays: {task.kept}</p>}
      {task.issue && <p role="alert">{task.issue}</p>}
      {task.workflow?.issue && view !== "Workflow" && <p role="status">{task.workflow.issue}</p>}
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
          draftOf={draftOf}
          unsent={unsent}
          autoAllowed={autoAllowed}
          onAutoAllow={onAutoAllow}
          header={header}
          notices={notices}
        />
      ) : (
        <CardFrame header={header}>
          {notices}
          {view === "Workflow" ? (
            <Workflow task={task} onShowCard={onShowCard} />
          ) : view === "Graph" ? (
            <Graph task={task} />
          ) : view === "Changes" ? (
            <ChangesTab key={task.id} task={task} />
          ) : (
            <CardsTab task={task} />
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
const countWords = { done: "done", failed: "failed", incomplete: "running", skipped: "skipped" };

function Workflow({ task, onShowCard }: { task: TaskSummary; onShowCard?: () => void }) {
  const { workflow } = task;
  const delivery = workflow?.delivery;
  const steps = workflow?.steps ?? [];
  const counts = (["done", "failed", "incomplete", "skipped"] as const)
    .map((status) => [status, steps.filter((s) => s.status === status).length] as const)
    .filter(([, n]) => n > 0);
  const index = workflow ? order.indexOf(workflow.phase as (typeof order)[number]) : -1;
  const delivered =
    delivery?.status !== undefined && delivery.status !== "planned"
      ? true
      : task.state === "completed" && !steps.some((s) => s.status === "failed");
  const current = delivered ? 3 : index;
  const failed = steps.find((s) => s.status === "failed");
  return (
    <section aria-label="Workflow" className="rec">
      <h3 className={index >= 0 ? "hm-sr" : undefined}>{phases[workflow?.phase ?? task.mode]}</h3>
      {index >= 0 && (
        <ol className="rec-tiles">
          {tiles.map((name, i) => {
            const state = i < current ? "done" : i === current ? "current" : "later";
            return (
              <li key={name} data-state={state}>
                <span>
                  {i + 1}
                  {state === "done" ? " · ✓" : state === "current" ? " · now" : ""}
                </span>
                <b>{name}</b>
              </li>
            );
          })}
        </ol>
      )}
      {workflow?.tier && (
        <p className="rec-tier">
          <span className="rec-tier-chip">Tier {workflow.tier}</span>
          {workflow.loop && <span className="rec-loop">{workflow.loop} loop</span>}
          <span>{tierLine[workflow.tier]}</span>
        </p>
      )}
      {steps.length ? (
        <div className="rec-progress">
          <p className="rec-count">
            <span className="rec-k">{index >= 0 ? `${tiles[index]} steps` : "Steps"}</span>
            <span>{counts.map(([status, n]) => `${n} ${countWords[status]}`).join(" · ")}</span>
          </p>
          <div className="rec-bar" aria-hidden="true">
            {counts.map(([status, n]) => (
              <i key={status} data-state={status} style={{ flex: n }} />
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
        </div>
      ) : (
        <p className="muted">
          {task.mode === "ordinary"
            ? "This task runs without a plan workflow."
            : "No checkpoints recorded yet."}
        </p>
      )}
      {workflow?.issue && (
        <div className="rec-issue" role="status">
          <span aria-hidden="true">✕</span>
          <p>
            <b>{failed ? `${failed.name} failed` : "Workflow issue"}</b>
            <span className="rec-sub">{workflow.issue}</span>
          </p>
        </div>
      )}
      {delivery && (
        <div className="rec-delivery">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="6" r="2.5" />
              <circle cx="6" cy="18" r="2.5" />
              <circle cx="18" cy="18" r="2.5" />
              <path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4M13 4l-2 2 2 2" />
            </g>
          </svg>
          <p>
            <b>
              {deliveryMode[delivery.mode]} · {deliveryWords[delivery.status]}
            </b>
            <small className="rec-sub">
              {delivery.status === "reported" ? "Aetheris hasn’t verified it. " : ""}Aetheris never
              merges.
            </small>
          </p>
          {onShowCard && (
            <button type="button" className="hm-cbtn hm-cbtn-small" onClick={onShowCard}>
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
            <span className="rec-name">{helper.name}</span>
            <code>#{helper.id}</code>
            <span className="rec-w" data-state={helper.state}>
              {helper.state}
            </span>
          </span>
          {children.length > 0 && <Branch nodes={children} />}
        </li>
      ))}
    </ul>
  );
}

const depth = (nodes: HelperNode[]): number =>
  nodes.length ? 1 + Math.max(...nodes.map((n) => depth(n.children))) : 0;

function Graph({ task }: { task: TaskSummary }) {
  const helpers = task.workflow?.helpers ?? [];
  const states = [...new Set(helpers.map((h) => h.state))];
  const tree = helperTree(helpers);
  const levels = depth(tree);
  const phase = task.workflow?.phase;
  return (
    <section aria-label="Graph" className="rec">
      {helpers.length ? (
        <>
          <p className="rec-count rec-counts">
            <span>
              <b>{helpers.length}</b> {helpers.length === 1 ? "helper" : "helpers"}
            </span>
            {states.map((state) => (
              <span key={state}>
                <i className="rec-dot" data-state={state} aria-hidden="true" />
                <b>{helpers.filter((h) => h.state === state).length}</b> {state}
              </span>
            ))}
            {levels > 1 && (
              <span>
                <b>{levels}</b> levels deep
              </span>
            )}
          </p>
          <ul className="rec-tree rec-root">
            <li>
              <span className="rec-node rec-worker">
                <Avatar agent={task.crew} size={22} />
                <span className="rec-who">
                  <b>
                    {CREW_NAMES[task.crew]} · {workerName[task.backend]}
                  </b>
                  <small>
                    the task’s worker
                    {phase && phase !== "ordinary" ? ` · runs ${phase}` : ""}
                  </small>
                </span>
                <span className="rec-w" data-state={task.state}>
                  {stateWord(task).toLowerCase()}
                </span>
              </span>
              <Branch nodes={tree} />
            </li>
          </ul>
        </>
      ) : (
        <p className="muted">No helper activity recorded.</p>
      )}
    </section>
  );
}
