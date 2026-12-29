import { type SubmitEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type Repository, type SessionBackend, taskBriefLimit } from "../shared/contracts";
import type { Connection, Selection } from "../shared/session";
import { FormIcon } from "./FormIcon";
import { CardFooter, CardFrame } from "./home/CardFrame";
import {
  CREW_NAMES,
  forgeUnavailable,
  forgeWorkerPreference,
  FINDINGS_MARK,
  initialWorkerSelection,
  type NewTaskDraft,
  readWorkerPreference,
  tooLong,
  unavailableWorkerPreference,
  unreadableWorkerPreference,
} from "./home/model";
import { modelKey } from "./home/panels";
import { WorkflowPicker } from "./home/WorkflowPicker";
import { workerName as names } from "./TaskDetail";
import { errorText } from "./task-labels";

export function NewTaskForm({
  id,
  close,
  draft,
  onChange,
  focusBrief,
  onFocused,
}: {
  /** The entry it edits, which the worker drops when the task is stored. */
  id: string;
  close(): void;
  draft?: NewTaskDraft;
  onChange?(draft: NewTaskDraft): void;
  /** New task just opened this draft. */
  focusBrief?: boolean;
  onFocused?(): void;
}) {
  const origin = draft?.origin;
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [project, setProject] = useState(draft?.repositoryId);
  const [base, setBase] = useState(draft?.base);
  const [brief, setBrief] = useState(draft?.brief ?? "");
  const [connections, setConnections] = useState<Connection[]>([]);
  const [selection, setSelection] = useState<Selection | undefined>(draft?.selection);
  const [workerPreference, setWorkerPreference] = useState(draft?.workerPreference);
  const preferenceSnapshot = useRef(draft?.workerPreference);
  const [mode, setMode] = useState<NewTaskDraft["mode"]>(draft?.mode ?? "ordinary");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const briefField = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const repository = repositories.find((r) => r.id === project);
  const backend = selection?.backend;
  const connection = connections.find((c) => c.backend === backend);
  const options = connection?.options ?? [];
  const selectedModel = selection && options.find((o) => modelKey(o) === modelKey(selection));
  const unavailable =
    !loading && !connections.some((c) => c.options.some((o) => o.workflow))
      ? forgeUnavailable(connections)
      : undefined;
  const isDefault =
    workerPreference &&
    workerPreference !== "unreadable" &&
    selection &&
    modelKey(workerPreference) === modelKey(selection);
  const blocked =
    mode === "forge" && selectedModel && !selectedModel.workflow
      ? isDefault
        ? forgeWorkerPreference
        : (connection?.workflowIssue ?? "Choose a Forge-capable worker or switch to Ordinary.")
      : undefined;
  const over = brief.trim().length - taskBriefLimit;
  // Findings alone are not an instruction.
  const unwritten = origin && brief.trim().startsWith(FINDINGS_MARK.trimStart());
  // Why Start is disabled, the first thing missing.
  const missing = loading
    ? "Checking worker connections…"
    : selection && !selectedModel
      ? isDefault
        ? unavailableWorkerPreference
        : "Selected account or model unavailable. Choose a replacement."
      : !selectedModel
        ? workerPreference === "unreadable"
          ? unreadableWorkerPreference
          : "Connect a worker to start a task."
        : blocked
          ? blocked
          : !repository
            ? "Choose a repository."
            : !brief.trim()
              ? "Write a brief."
              : unwritten
                ? "Write what to change above the findings."
                : over > 0
                  ? tooLong(over)
                  : undefined;

  const chosen = useRef(project);
  chosen.current = project;
  /** Counts the user's own repository choices, a started registration included. */
  const picks = useRef(0);
  const report = useRef(onChange);
  report.current = onChange;
  // Before the paint, so Home stores the words with the keystroke: the window can close any time.
  useLayoutEffect(() => {
    report.current?.({
      repositoryId: project,
      brief,
      mode,
      base,
      selection,
      workerPreference,
      origin,
    });
  }, [project, brief, mode, base, selection, workerPreference, origin]);
  useEffect(() => {
    if (origin && briefField.current?.value.startsWith("\n\nQuestion")) {
      briefField.current.focus();
      briefField.current.setSelectionRange(0, 0);
    }
  }, [origin]);
  // Before CardStack's own focus effect, which leaves focus alone inside the stack.
  useEffect(() => {
    if (!focusBrief) return;
    briefField.current?.focus();
    // Findings are written above, not below.
    if (origin) briefField.current?.setSelectionRange(0, 0);
    onFocused?.();
  }, [focusBrief, onFocused, origin]);

  // A draft keeps its preference snapshot and selection when it is hidden or refreshed.
  useEffect(() => {
    if (!loading) return;
    let current = true;
    void Promise.all([
      window.aetheris.discover().catch(() => undefined),
      preferenceSnapshot.current === undefined
        ? readWorkerPreference()
        : preferenceSnapshot.current,
    ]).then(([discovered, preference]) => {
      if (!current) return;
      preferenceSnapshot.current = preference;
      setWorkerPreference(preference);
      if (discovered) {
        const available = discovered.map((c) => ({
          ...c,
          options: c.options.filter((o) => o.roles.includes("worker")),
        }));
        const seedMode = available.some((c) => c.options.some((o) => o.workflow))
          ? mode
          : "ordinary";
        setConnections(available);
        setSelection((explicit) =>
          initialWorkerSelection(available, preference, explicit, seedMode),
        );
      } else {
        setConnections([]);
        setError("Could not reach the local worker. Refresh connections or restart Aetheris.");
      }
      setLoading(false);
    });
    return () => {
      current = false;
    };
  }, [loading, mode]);

  const reload = useCallback(
    async (select?: string) => {
      try {
        const list = await window.aetheris.listRepositories();
        setRepositories(list);
        if (!origin)
          setProject(
            select ?? ((current) => (list.some((r) => r.id === current) ? current : undefined)),
          );
      } catch {
        setError("Could not read the repository list. Try again.");
      }
    },
    [origin],
  );

  // A working branch found after the form opened arrives with a task change.
  useEffect(() => {
    void reload();
    return window.aetheris.onTasksChanged(() => void reload());
  }, [reload]);

  async function pick() {
    setError(undefined);
    const turn = ++picks.current;
    try {
      const added = await window.aetheris.registerRepository();
      if (added) {
        // The form stays usable while the remote is asked, and a repository picked meanwhile wins.
        const picked = picks.current !== turn && chosen.current;
        if (!picked && chosen.current !== added.id) setBase(undefined);
        await reload(picked ? undefined : added.id);
      }
    } catch (reason) {
      setError(errorText(reason, "Could not register the repository. Try again."));
    }
  }

  async function start(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || missing || !selectedModel || !repository) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const { backend, provider, model, account } = selectedModel;
      await window.aetheris.startTask({
        repositoryId: repository.id,
        source: origin?.source,
        draftId: id,
        mode,
        // Only a typed base is sent: without one, the task starts from the working branch.
        base: base?.trim() || undefined,
        brief,
        backend,
        provider,
        model,
        account,
      });
      close();
    } catch (reason) {
      void reload();
      setError(errorText(reason, "Could not start task. Select the repository and try again."));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  const status = busy
    ? "Creating worktree and starting session…"
    : (missing ??
      `Start ${mode === "forge" ? "Forge with " : ""}${selectedModel?.label} in ${origin ? `${origin.key}'s` : "a separate"} worktree. The provider may charge for usage.`);

  return (
    <form className="new-task fx hm-frame-form" aria-label="New task" onSubmit={start}>
      <fieldset className="hm-frame-form" disabled={busy}>
        <CardFrame
          header={
            <>
              <h2>{origin ? `Continue ${origin.key}` : "New task"}</h2>
              {origin && <p className="hm-draft-source">{CREW_NAMES[origin.crew]}</p>}
            </>
          }
          footer={
            <CardFooter
              leading={
                <button
                  type="button"
                  // ⌘1 to ⌘4 skip this: it drops a typed brief without asking.
                  data-unnumbered
                  className="hm-cbtn hm-cbtn-danger"
                  onClick={close}
                >
                  Discard
                </button>
              }
              feedback={
                error ? (
                  <p className="task-error" role="alert">
                    {error}
                  </p>
                ) : (
                  <p role="status">{status}</p>
                )
              }
            >
              <button
                type="button"
                className="hm-cbtn"
                aria-label="Refresh connections"
                onClick={() => {
                  setError(undefined);
                  setLoading(true);
                }}
                disabled={loading}
              >
                Refresh
              </button>
              <button className="hm-cbtn hm-cbtn-primary" type="submit" disabled={!!missing}>
                Start task
              </button>
            </CardFooter>
          }
        >
          <div className="fields">
            <label>
              Repository
              <select
                required
                value={project ?? ""}
                disabled={!!origin}
                onChange={(event) => {
                  picks.current++;
                  setProject(event.target.value || undefined);
                  setBase(undefined);
                }}
              >
                <option value="">
                  {origin ? "Source repository unavailable" : "Choose repository"}
                </option>
                {repositories.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Base branch, tag or commit
              <input
                maxLength={512}
                value={base ?? repository?.branch ?? ""}
                placeholder={repository?.branch ?? "default branch"}
                disabled={!!origin}
                onChange={(event) => setBase(event.target.value)}
              />
            </label>
          </div>
          {!origin && (
            <button type="button" className="btn btn-ghost btn-sm register" onClick={pick}>
              <FormIcon name="plus" />
              Register…
            </button>
          )}
          <label className="brief">
            Brief
            <textarea
              ref={briefField}
              required
              rows={5}
              placeholder="What should the worker do?"
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
            />
          </label>
          {origin && (
            <p className="muted">
              {origin.trimmed ? "Findings were trimmed to leave room for your prompt. " : ""}Add
              your instructions above the findings, or edit the brief.
            </p>
          )}
          <div className="fields">
            <label>
              Worker
              <select
                disabled={loading}
                value={backend ?? ""}
                onChange={(event) => {
                  const chosen = event.target.value as SessionBackend;
                  const option = connections.find((c) => c.backend === chosen)?.options[0];
                  if (option) setSelection(option);
                }}
              >
                {!backend && <option value="">Choose worker</option>}
                {backend && !options.length && (
                  <option value={backend}>{names[backend]} (unavailable)</option>
                )}
                {connections
                  .filter((c) => c.options.length)
                  .map((c) => (
                    <option key={c.backend} value={c.backend}>
                      {names[c.backend]}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Account and model
              <select
                disabled={loading || !options.length}
                value={selectedModel ? modelKey(selectedModel) : ""}
                onChange={(event) => {
                  const option = options.find((o) => modelKey(o) === event.target.value);
                  if (option) setSelection(option);
                }}
              >
                {!selectedModel && <option value="">Choose account and model</option>}
                {options.map((o) => (
                  <option key={modelKey(o)} value={modelKey(o)}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <WorkflowPicker
            mode={mode}
            onChange={setMode}
            unavailable={unavailable}
            blocked={blocked}
            disabled={loading}
          />
          {connections.map(
            (c) =>
              c.issue && (
                <p className="muted" key={c.backend}>
                  {names[c.backend]} · {c.issue}
                </p>
              ),
          )}
        </CardFrame>
      </fieldset>
    </form>
  );
}
