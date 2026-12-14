import { useState, type SubmitEvent } from "react";
import type { SelectedProject, SessionBackend, TaskSummary } from "../shared/contracts";

interface Props {
  onCreated(tasks: TaskSummary[]): void;
  onCancel(): void;
}

export function NewTaskForm({ onCreated, onCancel }: Props) {
  const [project, setProject] = useState<SelectedProject>();
  const [base, setBase] = useState("HEAD");
  const [brief, setBrief] = useState("");
  const [backend, setBackend] = useState<SessionBackend>("pi");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function pick() {
    setError(undefined);
    try {
      const selected = await window.aetheris.pickRepository();
      if (selected) setProject(selected);
    } catch {
      setError("Could not open the repository picker. Try again.");
    }
  }

  async function prepare(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !project) return;
    setBusy(true);
    setError(undefined);
    try {
      onCreated(
        await window.aetheris.prepareTask({
          projectToken: project.token,
          base,
          brief,
          backend,
        }),
      );
    } catch (reason) {
      setProject(undefined);
      const detail = reason instanceof Error ? reason.message.split("Error: ").at(-1) : undefined;
      setError(detail || "Could not prepare task. Select the repository and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New task" onSubmit={prepare}>
      <fieldset disabled={busy}>
        <legend>New task</legend>
        <div>
          <button type="button" onClick={pick}>
            Choose repository
          </button>{" "}
          {project?.name}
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
        <label>
          Brief
          <textarea
            required
            rows={3}
            maxLength={8000}
            value={brief}
            onChange={(event) => setBrief(event.target.value)}
          />
        </label>
        <label>
          Worker
          <select
            value={backend}
            onChange={(event) => setBackend(event.target.value as SessionBackend)}
          >
            <option value="pi">Pi</option>
            <option value="claude">Claude</option>
            <option value="antigravity">Antigravity</option>
          </select>
        </label>
        {error && <p role="alert">{error}</p>}
        <p role="status">
          {busy
            ? "Preparing worktree…"
            : "Prepare a separate worktree without starting the worker."}
        </p>
        <div>
          <button type="submit" disabled={!project || !base.trim() || !brief.trim()}>
            Prepare task
          </button>{" "}
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}
