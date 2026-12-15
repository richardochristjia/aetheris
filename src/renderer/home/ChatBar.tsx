import { type RefObject, type SubmitEvent, useEffect, useState } from "react";
import type { BriefingModel, TaskSummary } from "../../shared/contracts";
import { attention } from "../task-labels";
import { CoreTile } from "./CoreTile";
import { CREW_NAMES } from "./model";

interface Turn {
  id: number;
  ask: string;
  /** The reply, or null while Xenon is still reading. */
  reply: string | null;
  failed: boolean;
}

const KEPT_TURNS = 2;

/** The chip defaults to the first task that needs you, else the newest. */
function defaultTask(tasks: readonly TaskSummary[]) {
  return tasks.find((task) => attention(task)) ?? tasks[0];
}

export function ChatBar({
  tasks,
  inputRef,
  onThinking,
}: {
  /** Newest first. */
  tasks: readonly TaskSummary[];
  inputRef: RefObject<HTMLInputElement | null>;
  onThinking: (thinking: boolean) => void;
}) {
  const [models, setModels] = useState<BriefingModel[]>();
  const [chosen, setChosen] = useState<string>();
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [nextId, setNextId] = useState(1);
  const model = models?.[0];
  const task = tasks.find((t) => t.id === chosen) ?? defaultTask(tasks);
  const pending = turns.some((turn) => turn.reply === null);
  const ready = Boolean(model && task);

  useEffect(() => {
    let disposed = false;
    window.aetheris
      .briefingModels()
      .then((list) => !disposed && setModels(list))
      .catch(() => !disposed && setModels([]));
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => onThinking(pending), [pending, onThinking]);

  async function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = question.trim();
    if (!model || !task || pending || !text) return;
    const id = nextId;
    const patch = (change: Partial<Turn>) =>
      setTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, ...change } : turn)));
    setNextId(id + 1);
    setQuestion("");
    setTurns((all) => [...all, { id, ask: text, reply: null, failed: false }].slice(-KEPT_TURNS));
    const { backend, provider, model: name, account } = model;
    try {
      const result = await window.aetheris.askFirstMate({
        taskId: task.id,
        generation: task.generation,
        selection: { backend, provider, model: name, account },
        question: text,
      });
      patch({ reply: result.answer });
    } catch {
      patch({ reply: "Xenon couldn’t answer. Check the connection and try again.", failed: true });
    }
  }

  return (
    <div className="hm-chat">
      {turns.length > 0 && (
        <div className="hm-turns" aria-live="polite">
          {turns.map((turn) => (
            <div key={turn.id} className="hm-turn">
              <span className="hm-ask">{turn.ask}</span>
              <span className="hm-reply" role={turn.failed ? "alert" : undefined}>
                <CoreTile size={16} state="idle" />
                {turn.reply ?? <span className="hm-muted">Reading the task…</span>}
              </span>
            </div>
          ))}
        </div>
      )}
      {models && !model && (
        <p className="hm-notice" role="status">
          Xenon can’t answer: no First Mate model is signed in. Running work carries on.
        </p>
      )}
      {model && !task && (
        <p className="hm-notice" role="status">
          Start a task and Xenon can answer questions about it.
        </p>
      )}
      <form className="hm-pill" onSubmit={send}>
        <select
          className="hm-chip"
          aria-label="Selected task"
          value={task?.id ?? ""}
          disabled={!ready}
          onChange={(event) => setChosen(event.target.value)}
        >
          {task ? (
            tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.key} · {CREW_NAMES[t.crew]}
              </option>
            ))
          ) : (
            <option value="">No task</option>
          )}
        </select>
        <input
          ref={inputRef}
          className="hm-input"
          type="text"
          aria-label="Message Xenon"
          placeholder={ready ? "Ask Xenon" : "Xenon is unavailable"}
          maxLength={1000}
          autoComplete="off"
          value={question}
          disabled={!ready}
          onChange={(event) => setQuestion(event.target.value)}
        />
        <span className="hm-pill-model">{model ? model.model : "no model"}</span>
        <button
          type="submit"
          className="hm-send"
          aria-label="Send"
          disabled={!ready || pending || !question.trim()}
        >
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 19V5M5 12l7-7 7 7" />
          </svg>
        </button>
      </form>
    </div>
  );
}
