import { type ReactNode, type SubmitEvent, useCallback, useEffect, useId, useState } from "react";
import type { Briefing, BriefingModel, TaskSummary } from "../shared/contracts";
import { CardFooter, CardFrame } from "./home/CardFrame";
import { errorText } from "./task-labels";

export function FirstMate({
  task,
  header,
  notices,
}: {
  task: TaskSummary;
  header: ReactNode;
  notices: ReactNode;
}) {
  const formId = useId();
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

  return (
    <section className="hm-frame-form" aria-label="First Mate" aria-busy={pending}>
      <CardFrame
        header={header}
        footer={
          models && (
            <CardFooter
              feedback={
                error ? (
                  <p role="alert">{error}</p>
                ) : (
                  pending && <p role="status">Checking the task snapshot…</p>
                )
              }
            >
              <button type="button" className="hm-cbtn" onClick={refresh} disabled={pending}>
                Refresh connections
              </button>
              {model && (
                <button
                  type="submit"
                  form={formId}
                  className="hm-cbtn hm-cbtn-primary"
                  disabled={pending || !question.trim()}
                >
                  Ask First Mate
                </button>
              )}
            </CardFooter>
          )
        }
      >
        {notices}
        {!models ? (
          <p role="status">Checking Pi and Claude connections…</p>
        ) : model ? (
          <form id={formId} onSubmit={ask}>
            <fieldset disabled={pending}>
              <h3>First Mate</h3>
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
                The provider receives your question and a snapshot of task status. Keep secrets out
                of your question. Usage may incur charges. First Mate can’t run tools or approve
                work.
              </p>
            </fieldset>
          </form>
        ) : (
          <p role="status">
            Connect Pi or Claude to ask a question. You can still inspect this task.
          </p>
        )}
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
      </CardFrame>
    </section>
  );
}
