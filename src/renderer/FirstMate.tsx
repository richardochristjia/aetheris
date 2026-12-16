import { FormIcon } from "./FormIcon";
import { useCallback, useEffect, useState, type SubmitEvent } from "react";
import type { Briefing, BriefingModel, TaskSummary } from "../shared/contracts";
import { errorText } from "./task-labels";

export function FirstMate({ task }: { task: TaskSummary }) {
  const [models, setModels] = useState<BriefingModel[]>();
  const [index, setIndex] = useState(0);
  const [question, setQuestion] = useState("");
  const [result, setResult] = useState<Briefing>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const model = models?.[index];

  const refresh = useCallback(async () => {
    setModels(undefined);
    setError(undefined);
    setResult(undefined);
    setIndex(0);
    try {
      setModels(await window.aetheris.briefingModels());
    } catch {
      setModels([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function ask(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!model || pending || !question.trim()) return;
    setPending(true);
    setError(undefined);
    setResult(undefined);
    const { backend, provider, model: name, account } = model;
    try {
      setResult(
        await window.aetheris.askFirstMate({
          taskId: task.id,
          generation: task.generation,
          selection: { backend, provider, model: name, account },
          question,
        }),
      );
    } catch (reason) {
      setError(errorText(reason, "First Mate couldn’t answer. Try again."));
    } finally {
      setPending(false);
    }
  }

  if (!models) return <p role="status">Checking Pi and Claude connections…</p>;
  return (
    <section className="fx" aria-label="First Mate">
      {model ? (
        <form onSubmit={ask}>
          <fieldset disabled={pending}>
            <div className="section-heading">
              <h3>First Mate</h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={refresh}
                disabled={pending}
              >
                <FormIcon name="refresh" />
                Refresh connections
              </button>
            </div>
            <label>
              Account and model
              <select
                value={index}
                disabled={pending}
                onChange={(event) => {
                  setIndex(Number(event.target.value));
                  setResult(undefined);
                  setError(undefined);
                }}
              >
                {models.map((item, i) => (
                  <option key={JSON.stringify(item)} value={i}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Ask about this task
              <textarea
                rows={2}
                required
                maxLength={1000}
                placeholder="What needs my attention?"
                value={question}
                disabled={pending}
                onChange={(event) => {
                  setQuestion(event.target.value);
                  setResult(undefined);
                  setError(undefined);
                }}
              />
            </label>
            <p className="muted">
              The provider receives your question and a snapshot of task status. Keep secrets out of
              your question. Usage may incur charges. First Mate can’t run tools or approve work.
            </p>
            <div className="actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={pending || !question.trim()}
              >
                Ask First Mate
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <p role="status">
            Connect Pi or Claude to ask a question. You can still inspect this task.
          </p>
          <button type="button" className="btn btn-well" onClick={refresh}>
            Refresh connections
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {pending && <p role="status">Checking the task snapshot…</p>}
      <div aria-live="polite">
        {result && (
          <>
            <p className="message">{result.answer}</p>
            <h3>Evidence when you asked</h3>
            <ul>
              {result.citations.map(({ id, fact }) => (
                <li key={id} className="metadata">
                  {fact}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
