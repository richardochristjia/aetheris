import { type RefObject, useEffect, useRef, useState } from "react";
import type { ChangeRequest, ChangesReply, TaskSummary } from "../shared/contracts";
import { shown } from "./home/PermissionCall";
import { errorText } from "./task-labels";

type File = ChangesReply["files"][number];

const TESTS = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.|^\.harness\//;
const OTHER =
  /(^|\/)(package(-lock)?\.json|[^/]*\.md|\.agents\/|\.[^/]+rc(\.\w+)?)|lock(file)?\.?\w*$|^\.[^/]+$/;

/** Source, tests, then other; each group keeps the diff's order. */
export function groupFiles(files: File[]) {
  const groups = { Source: [] as File[], Tests: [] as File[], Other: [] as File[] };
  for (const f of files)
    groups[TESTS.test(f.path) ? "Tests" : OTHER.test(f.path) ? "Other" : "Source"].push(f);
  return Object.entries(groups).filter(([, list]) => list.length > 0);
}

/** Read on opening and when the list or the worktree changes, never two reads at once. */
function useChanges(task: TaskSummary) {
  const [changes, setChanges] = useState<ChangesReply>();
  const [failed, setFailed] = useState<string>();
  const read = useRef({ opened: false, busy: false, again: false });
  // A refused removal can leave the task as it was, so the button asks for a re-read itself.
  const [asked, setAsked] = useState(0);
  const { changes: list, generation, state, removed, kept, endedAt } = task;
  const key = JSON.stringify([list, generation, state, removed, kept, endedAt, asked]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` only asks for a re-read
  useEffect(() => {
    const state = read.current;
    state.again = true;
    if (state.busy) return;
    state.busy = true;
    void (async () => {
      while (state.again) {
        state.again = false;
        // Only the first read asks for a fresh look at Git.
        const opened = !state.opened;
        state.opened = true;
        try {
          setChanges(await window.aetheris.listChanges({ taskId: task.id, opened }));
          setFailed(undefined);
        } catch (reason) {
          setFailed(errorText(reason, "Could not load the changes."));
        }
      }
      state.busy = false;
    })();
  }, [key]);
  return { changes, failed, reread: () => setAsked((n) => n + 1) };
}

/** Every changed file and the worktree. Mount it with the task's id as its key. */
export function ChangesTab({ task }: { task: TaskSummary }) {
  const { changes, failed, reread } = useChanges(task);
  // Until the first read, the three files the task list carries.
  const files = changes?.files ?? task.diff?.files ?? [];
  const more = changes?.more ?? task.diff?.more ?? 0;
  const worktree = changes?.worktree;
  const biggest = Math.max(1, ...files.map((f) => f.added + f.removed));
  const [note, setNote] = useState<{ path?: string; text: string; failed?: true }>();
  const busy = useRef(false);
  const [asking, setAsking] = useState(false);
  const [removing, setRemoving] = useState(false);
  const section = useRef<HTMLElement>(null);
  const remover = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const focus = (ref: RefObject<HTMLElement | null>) =>
    requestAnimationFrame(() => ref.current?.focus());

  async function remove() {
    if (busy.current) return;
    busy.current = true;
    setRemoving(true);
    setNote(undefined);
    let why: string | undefined;
    try {
      why = await window.aetheris.removeWorktree(task.id);
    } catch (reason) {
      why = errorText(reason, "Could not remove the worktree.");
    } finally {
      busy.current = false;
      setRemoving(false);
      setAsking(false);
      reread();
    }
    if (why) setNote({ text: why, failed: true });
    // The buttons are gone: keep the focus in place.
    focus(section);
  }

  // Not `disabled`: that would move the focus off the button.
  async function act(path: string | undefined, verb: "open" | "copy") {
    if (busy.current) return;
    busy.current = true;
    setNote(undefined);
    const request: ChangeRequest = { taskId: task.id, ...(path !== undefined && { path }) };
    try {
      if (verb === "open") await window.aetheris.openChange(request);
      else {
        await window.aetheris.copyChange(request);
        setNote({ path, text: "Path copied." });
      }
    } catch (reason) {
      const fallback = verb === "open" ? "Could not open it." : "Could not copy the path.";
      setNote({ path, text: errorText(reason, fallback), failed: true });
    } finally {
      busy.current = false;
    }
  }

  const actions = (path: string | undefined, name: string) =>
    worktree?.state === "here" && (
      <span className="hm-file-actions">
        <button
          type="button"
          className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
          aria-label={`Open in editor: ${name}`}
          onClick={() => void act(path, "open")}
        >
          Open in editor
        </button>
        <button
          type="button"
          className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
          aria-label={`Copy path: ${name}`}
          onClick={() => void act(path, "copy")}
        >
          Copy path
        </button>
      </span>
    );
  const said = (path: string | undefined) =>
    note &&
    note.path === path && (
      <p className="hm-file-note" role={note.failed ? "alert" : "status"}>
        {note.text}
      </p>
    );

  return (
    <div className="hm-changes">
      {/* Between the `h2` of the card or record and the groups' `h4`. */}
      <h3 className="hm-sr">Changes</h3>
      {failed && <p role="alert">{failed}</p>}
      {worktree && (
        <section ref={section} tabIndex={-1} aria-label="Worktree" className="hm-worktree">
          <h4 className="hm-plan-label">Worktree</h4>
          <code className="hm-worktree-path">{shown(worktree.path)}</code>
          {worktree.state === "missing" && <p className="muted">The worktree is missing.</p>}
          {worktree.state === "removed" && <p className="muted">The worktree was removed.</p>}
          {actions(undefined, "worktree")}
          {worktree.why && <p className="muted">{worktree.why}</p>}
          {worktree.removable &&
            (asking ? (
              <div className="hm-worktree-ask">
                <span className="stop-ask">
                  Move this worktree to the Trash? Continue will no longer work.
                  {worktree.branch && " The branch stays in your repository."}
                </span>
                <button
                  ref={keep}
                  data-unnumbered
                  type="button"
                  className="hm-cbtn hm-cbtn-small"
                  disabled={removing}
                  onClick={() => {
                    setAsking(false);
                    focus(remover);
                  }}
                >
                  Keep it
                </button>
                <button
                  data-unnumbered
                  type="button"
                  className="hm-cbtn hm-cbtn-small hm-cbtn-danger"
                  aria-busy={removing}
                  onClick={() => void remove()}
                >
                  Move to Trash
                </button>
              </div>
            ) : (
              <button
                ref={remover}
                data-unnumbered
                type="button"
                className="hm-cbtn hm-cbtn-small"
                onClick={() => {
                  setAsking(true);
                  focus(keep);
                }}
              >
                Remove worktree
              </button>
            ))}
          {said(undefined)}
        </section>
      )}
      {changes && !files.length && <p className="muted">No files changed.</p>}
      {groupFiles(files).map(([group, list]) => (
        <section key={group} aria-label={group}>
          <h4 className="hm-plan-label">
            {group} · {list.length}
          </h4>
          <ul className="hm-file-rows">
            {list.map((f) => (
              <li key={f.path} className="hm-file-row">
                <code className="hm-file-path" title={f.path}>
                  {shown(f.path)}
                </code>
                <span className="hm-bar" aria-hidden>
                  <i className="hm-add" style={{ width: `${(f.added / biggest) * 100}%` }} />
                  <i className="hm-del" style={{ width: `${(f.removed / biggest) * 100}%` }} />
                </span>
                <span className="hm-diff">
                  +{f.added}
                  {f.removed > 0 && ` −${f.removed}`}
                </span>
                {actions(f.path, f.path)}
                {said(f.path)}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!!more && <p className="hm-more">and {more} more</p>}
    </div>
  );
}
