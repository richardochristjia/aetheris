import { useEffect, useRef, useState } from "react";
import type { LiveAction, LiveDetail, TaskSummary } from "../shared/contracts";
import { shown } from "./home/PermissionCall";

const PAGE = 50;
// The worker's own limit. A read never says what was dropped, so the list trims itself.
const KEPT = 500;
const LINES = 12;
const STATES = { running: "Running", ok: "Done", failed: "Failed", stopped: "Stopped" };
// Claude's and Pi's tools that only look.
const READS = new Set("Read Glob Grep WebFetch WebSearch read find grep ls".split(" "));

function merge(now: LiveAction[], next: LiveAction[]) {
  const all = new Map(now.map((action) => [action.id, action]));
  for (const action of next) all.set(action.id, action);
  return [...all.values()].sort((a, b) => b.id - a.id).slice(0, KEPT);
}

/** Never two reads at once: a change that comes during one asks for one more. */
function useActions(taskId: string, rev: number | undefined) {
  const [actions, setActions] = useState<LiveAction[]>([]);
  const [failed, setFailed] = useState(false);
  const read = useRef({ rev: 0, busy: false, again: false });
  useEffect(() => {
    if (!rev) return;
    const state = read.current;
    state.again = true;
    if (state.busy) return;
    state.busy = true;
    void (async () => {
      while (state.again) {
        state.again = false;
        try {
          const next = await window.aetheris.listActions({ taskId, since: state.rev });
          state.rev = next.rev;
          setActions((now) => merge(now, next.actions));
          setFailed(false);
        } catch {
          setFailed(true);
        }
      }
      state.busy = false;
    })();
  }, [taskId, rev]);
  return { actions, failed };
}

function Edit({ detail }: { detail: Extract<LiveDetail, { kind: "edit" }> }) {
  const [whole, setWhole] = useState(false);
  const lines = detail.patch ? detail.patch.split("\n") : [];
  return (
    <>
      <p>
        {detail.created ? "Created" : detail.write ? "Wrote" : "Edited"}{" "}
        <code>{shown(detail.path)}</code>
        {detail.added !== undefined && ` +${detail.added} −${detail.removed}`}
      </p>
      {detail.hidden && <p>Contents hidden: this file can hold credentials.</p>}
      {!!lines.length && (
        <pre className="rec-diff">
          {(whole ? lines : lines.slice(0, LINES)).map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one patch never move
            <span key={i} data-mark={line[0]}>
              {shown(line)}
              {"\n"}
            </span>
          ))}
        </pre>
      )}
      {lines.length > LINES && (
        <button
          type="button"
          className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
          onClick={() => setWhole(!whole)}
        >
          {whole ? "Show fewer lines" : `Show all ${lines.length} lines`}
        </button>
      )}
    </>
  );
}

function Detail({ detail }: { detail: LiveDetail }) {
  switch (detail.kind) {
    case "command":
      return <pre className="hm-command">$ {shown(detail.command)}</pre>;
    case "edit":
      return <Edit detail={detail} />;
    case "tool":
      return (
        <p>
          {shown(detail.name)} {detail.target && <code>{shown(detail.target)}</code>}
        </p>
      );
    case "line":
      return <p className="rec-line">{shown(detail.text)}</p>;
  }
}

/** The live session of a task: every command and edit, newest first. Never on a Home card. */
export function ActionList({ task }: { task: TaskSummary }) {
  const { actions, failed } = useActions(task.id, task.actions);
  const [count, setCount] = useState(PAGE);
  return (
    <section aria-label="Live session" className="rec-actions">
      <h3 className="rec-k">Live session</h3>
      {failed && <p role="alert">Could not load the live session.</p>}
      {!task.actions && (
        <p className="muted">
          The live session starts empty after a restart. Cards keeps what was said.
        </p>
      )}
      {!!actions.length && (
        <ol>
          {actions.slice(0, count).map(({ id, detail, state, helper, cut }) => (
            <li
              key={id}
              data-state={state}
              data-quiet={detail.kind === "tool" && READS.has(detail.name) ? "" : undefined}
            >
              <Detail detail={detail} />
              <p className="rec-action-note">
                {[
                  detail.kind === "line" ? "You typed" : STATES[state],
                  helper && "helper",
                  cut && "cut short",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </li>
          ))}
        </ol>
      )}
      {actions.length > count && (
        <button
          type="button"
          className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
          onClick={() => setCount(count + PAGE)}
        >
          Show earlier
        </button>
      )}
    </section>
  );
}
