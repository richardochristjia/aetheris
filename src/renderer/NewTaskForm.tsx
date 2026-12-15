import { useCallback, useEffect, useRef, useState, type SubmitEvent } from "react";
import type { Repository, SessionBackend } from "../shared/contracts";
import type { Connection } from "../shared/session";

import { workerName as names } from "./TaskDetail";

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
      const detail = reason instanceof Error ? reason.message.split("Error: ").at(-1) : undefined;
      setError(detail || "Could not register the repository. Try again.");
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
      const detail = reason instanceof Error ? reason.message.split("Error: ").at(-1) : undefined;
      setError(detail || "Could not start task. Select the repository and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New task" onSubmit={start}>
      <fieldset disabled={busy}>
        <legend>New task</legend>
        <div className="fields">
          <div className="picker">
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
            </label>{" "}
            <button type="button" onClick={pick}>
              Register…
            </button>
          </div>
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
        <label>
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
        {backend && !loading && (
          <>
            <div className="fields">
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
            </div>
            {selectedModel?.workflow ? (
              <label>
                Workflow
                <select
                  value={forge ? "forge" : "ordinary"}
                  onChange={(event) => setForge(event.target.value === "forge")}
                >
                  <option value="ordinary">Ordinary session</option>
                  <option value="forge">Forge · Review a plan before implementation</option>
                </select>
              </label>
            ) : (
              <p>{connection?.workflowIssue ?? "This worker supports ordinary sessions only."}</p>
            )}
          </>
        )}
        <div className="connections">
          <button type="button" onClick={refresh} disabled={loading}>
            Refresh connections
          </button>
          {connections.map(
            (c) =>
              c.issue && (
                <p key={c.backend}>
                  {names[c.backend]} · {c.issue}
                </p>
              ),
          )}
        </div>
        {error && <p role="alert">{error}</p>}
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
      </fieldset>
    </form>
  );
}
