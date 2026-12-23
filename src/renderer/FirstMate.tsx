import { type ReactNode, type SubmitEvent, useCallback, useEffect, useId, useState } from "react";
import type { Briefing, BriefingModel, TaskSummary } from "../shared/contracts";
import { CardFooter, CardFrame } from "./home/CardFrame";
import { clockTime } from "./home/model";
import { errorText } from "./task-labels";

const SUGGESTED = ["What needs my attention?", "Is it safe to merge?", "What changed?"];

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
  const [asked, setAsked] = useState<{ text: string; at: number }>();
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

  async function ask(text: string) {
    if (!model || pending || !text.trim()) return;
    setPending(true);
    setAsked({ text, at: Date.now() });
    setError(undefined);
    setResult(undefined);
    const { backend, provider, model: name, account } = model;
    try {
      setResult(
        await window.aetheris.askFirstMate({
          taskId: task.id,
          generation: task.generation,
          selection: { backend, provider, model: name, account },
          question: text,
        }),
      );
    } catch (reason) {
      setError(errorText(reason, "First Mate couldn’t answer. Try again."));
    } finally {
      setPending(false);
    }
  }

  const pick = (event: { target: { value: string } }) => {
    setIndex(Number(event.target.value));
    setResult(undefined);
    setError(undefined);
  };
  const feedback = error && (
    <div className="hm-foot-feedback">
      <p role="alert">{error}</p>
    </div>
  );

  return (
    <section className="hm-frame-form" aria-label="First Mate" aria-busy={pending}>
      <CardFrame
        header={header}
        footer={
          models &&
          (model ? (
            <footer className="hm-frame-foot rec-fm-foot">
              {feedback}
              <div className="rec-chips">
                {SUGGESTED.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="rec-suggest"
                    disabled={pending}
                    onClick={() => {
                      setQuestion(text);
                      void ask(text);
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
              <form
                id={formId}
                className="rec-composer"
                onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
                  event.preventDefault();
                  void ask(question);
                }}
              >
                <label className="rec-model">
                  Account and model
                  <select value={index} disabled={pending} onChange={pick}>
                    {models.map((item, i) => (
                      <option key={JSON.stringify(item)} value={i}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Ask about this task
                  <input
                    className="rec-field"
                    required
                    maxLength={1000}
                    placeholder="Ask about this task"
                    value={question}
                    disabled={pending}
                    onChange={(event) => {
                      setQuestion(event.target.value);
                      setResult(undefined);
                      setError(undefined);
                    }}
                  />
                </label>
                <button
                  type="submit"
                  className="rec-send"
                  aria-label="Ask First Mate"
                  title="Ask First Mate"
                  disabled={pending || !question.trim()}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path
                      d="M12 19V5M5 12l7-7 7 7"
                      stroke="currentColor"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </form>
              <p className="rec-privacy">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                    <rect x="5" y="11" width="14" height="10" rx="2" />
                    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                  </g>
                </svg>
                <span>
                  Sends your question and a snapshot of task status. No tools, no approvals. Keep
                  secrets out.
                </span>
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-small hm-cbtn-ghost"
                  onClick={refresh}
                  disabled={pending}
                >
                  Refresh connections
                </button>
              </p>
            </footer>
          ) : (
            <CardFooter feedback={error && <p role="alert">{error}</p>}>
              <button type="button" className="hm-cbtn" onClick={refresh} disabled={pending}>
                Refresh connections
              </button>
            </CardFooter>
          ))
        }
      >
        {notices}
        {!models ? (
          <p role="status">Checking Pi and Claude connections…</p>
        ) : !model ? (
          <div className="rec-intro" data-off="">
            <span className="rec-xe" aria-hidden="true">
              Xe
            </span>
            <p role="status">
              Connect Pi or Claude to ask a question. You can still inspect this task.
            </p>
          </div>
        ) : (
          !asked && (
            <div className="rec-intro">
              <span className="rec-xe" aria-hidden="true">
                Xe
              </span>
              <p>
                <b>Ask First Mate about {task.key}</b>
                <span>Answers from the task’s status, steps and record.</span>
              </p>
            </div>
          )
        )}
        <div aria-live="polite" className="rec-chat">
          {asked && (pending || result || error) && <p className="rec-ask">{asked.text}</p>}
          {pending && (
            <p role="status" className="rec-reply">
              <span className="rec-xe" aria-hidden="true">
                Xe
              </span>
              <span className="rec-checking">
                <span className="rec-dots" aria-hidden="true" />
                Checking the task snapshot…
              </span>
            </p>
          )}
          {result && asked && (
            <div className="rec-reply">
              <span className="rec-xe" aria-hidden="true">
                Xe
              </span>
              <div className="rec-answer">
                <p>
                  <span>{result.answer}</span>{" "}
                  {result.citations.map(({ id }, i) => (
                    <sup key={id} className="rec-cite">
                      {i + 1}
                    </sup>
                  ))}
                </p>
                {result.citations.length > 0 && (
                  <div className="rec-evidence">
                    <h3 className="rec-k">Evidence when you asked · {clockTime(asked.at)}</h3>
                    <ol>
                      {result.citations.map(({ id, fact }, i) => (
                        <li key={id}>
                          <span className="rec-cite" aria-hidden="true">
                            {i + 1}
                          </span>
                          <span>{fact}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </CardFrame>
    </section>
  );
}
