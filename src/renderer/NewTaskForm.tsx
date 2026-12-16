import { type SubmitEvent, useCallback, useEffect, useRef, useState } from "react";
import type { Repository, SessionBackend } from "../shared/contracts";
import type { Connection } from "../shared/session";

import { FormIcon } from "./FormIcon";
import { workerName as names } from "./TaskDetail";
import { errorText } from "./task-labels";

/** Work Xenon proposed, carried here by More options. */
export interface NewTaskDraft {
  repositoryId: string;
  brief: string;
  mode: "ordinary" | "forge";
}

export function NewTaskForm({ close, draft }: { close(): void; draft?: NewTaskDraft }) {
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [project, setProject] = useState(draft?.repositoryId);
  const [base, setBase] = useState("HEAD");
  const [brief, setBrief] = useState(draft?.brief ?? "");
  // Forge from the draft applies once, to the first load that offers a workflow.
  const draftForge = useRef(draft?.mode === "forge");
  const [connections, setConnections] = useState<Connection[]>([]);
  const [backend, setBackend] = useState<SessionBackend>();
  const [index, setIndex] = useState(0);
  const [forge, setForge] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const connection = connections.find((c) => c.backend === backend);
  const options = connection?.options ?? [];
  const selectedModel = options[index];

  const refresh = useCallback(async () => {
    setError(undefined);
    setLoading(true);
    setConnections([]);
    setForge(false);
    try {
      const available = (await window.aetheris.discover()).map((c) => ({
        ...c,
        options: c.options.filter((o) => o.roles.includes("worker")),
      }));
      setConnections(available);
      const first = available.find((c) => c.options.length);
      setBackend(first?.backend);
      setIndex(0);
      if (first?.options[0]?.workflow && draftForge.current) setForge(true);
      draftForge.current = false;
    } catch {
      setError("Could not reach the local worker. Refresh connections or restart Aetheris.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const reload = useCallback(async (select?: string) => {
    try {
      const list = await window.aetheris.listRepositories();
      setRepositories(list);
      setProject(
        select ?? ((current) => (list.some((r) => r.id === current) ? current : undefined)),
      );
    } catch {
      setError("Could not read the repository list. Try again.");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function pick() {
    setError(undefined);
    try {
      const added = await window.aetheris.registerRepository();
      if (added) await reload(added.id);
    } catch (reason) {
      setError(errorText(reason, "Could not register the repository. Try again."));
    }
  }

  async function start(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !project || !selectedModel || loading) return;
    setBusy(true);
    setError(undefined);
    try {
      const { backend, provider, model, account } = selectedModel;
      await window.aetheris.startTask({
        repositoryId: project,
        mode: forge ? "forge" : "ordinary",
        base,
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
      setBusy(false);
    }
  }

  return (
    <form className="new-task fx" aria-label="New task" onSubmit={start}>
      <fieldset disabled={busy}>
        <header className="sheet-header">
          <h2>
            <FormIcon name="task" />
            New task
          </h2>
          <button type="button" className="quiet" aria-label="Close" onClick={close}>
            esc <FormIcon name="close" />
          </button>
        </header>
        <div className="task-setup">
          <section>
            <div className="section-heading">
              <h3>Workspace</h3>
              <button type="button" className="quiet" onClick={pick}>
                <FormIcon name="plus" />
                Register…
              </button>
            </div>
            <div className="fields">
              <label>
                Repository
                <select
                  required
                  value={project ?? ""}
                  onChange={(event) => setProject(event.target.value || undefined)}
                >
                  <option value="">Choose repository</option>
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
                  required
                  maxLength={512}
                  value={base}
                  onChange={(event) => setBase(event.target.value)}
                />
              </label>
            </div>
            <label className="brief">
              Brief
              <textarea
                required
                rows={3}
                placeholder="What should the worker do?"
                maxLength={8000}
                value={brief}
                onChange={(event) => setBrief(event.target.value)}
              />
            </label>
          </section>
          <aside>
            <div className="section-heading">
              <h3>Run settings</h3>
              <button type="button" className="quiet" onClick={refresh} disabled={loading}>
                <FormIcon name="refresh" />
                Refresh connections
              </button>
            </div>
            {backend && !loading && (
              <>
                <label>
                  Worker
                  <select
                    value={backend}
                    onChange={(event) => {
                      setBackend(event.target.value as SessionBackend);
                      setForge(false);
                      setIndex(0);
                    }}
                  >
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
                    value={index}
                    onChange={(event) => {
                      setIndex(Number(event.target.value));
                      setForge(false);
                    }}
                  >
                    {options.map((o, i) => (
                      <option key={JSON.stringify([o.account, o.provider, o.model])} value={i}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                {selectedModel?.workflow ? (
                  <fieldset className="workflow">
                    <legend>Workflow</legend>
                    {[
                      { name: "Ordinary", hint: "Start work right away", plan: false },
                      { name: "Forge", hint: "Review a plan before coding", plan: true },
                    ].map(({ name, hint, plan }) => (
                      <label key={name}>
                        <input
                          type="radio"
                          name="workflow"
                          checked={forge === plan}
                          onChange={() => setForge(plan)}
                        />
                        <span>
                          {name}
                          <small>{hint}</small>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                ) : (
                  <p className="muted">
                    {connection?.workflowIssue ?? "This worker supports ordinary sessions only."}
                  </p>
                )}
              </>
            )}
            {connections.map(
              (c) =>
                c.issue && (
                  <p className="muted" key={c.backend}>
                    {names[c.backend]} · {c.issue}
                  </p>
                ),
            )}
          </aside>
        </div>
        {error && (
          <p className="task-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <p role="status">
            {busy
              ? "Creating worktree and starting session…"
              : loading
                ? "Checking worker connections…"
                : !selectedModel
                  ? "Connect a worker to start a task."
                  : `Start ${forge ? "Forge with " : ""}${selectedModel.label} in a separate worktree. The provider may charge for usage.`}
          </p>
          <div className="actions">
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button
              className="primary"
              type="submit"
              disabled={loading || !selectedModel || !project || !base.trim() || !brief.trim()}
            >
              Start task
            </button>
          </div>
        </footer>
      </fieldset>
    </form>
  );
}
