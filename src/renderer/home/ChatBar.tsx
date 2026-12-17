import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  type SubmitEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { BriefingModel, Repository, TaskSummary } from "../../shared/contracts";
import { attention, errorText } from "../task-labels";
import { CoreTile } from "./CoreTile";
import { questionLine, questionTask, questionStatus, type Turn, type WorkProposal } from "./model";
import { pickModel } from "./panels";

// Three turns are kept so two completed ones can go back as history next to the pending one.
const KEPT_TURNS = 3;
const SHOWN_TURNS = 2;

export function ChatBar({
  tasks,
  repositories,
  repositoryId,
  turns,
  onTurns,
  onShowCard,
  inputRef,
  onThinking,
  onUnavailable,
  onProposal,
  onChooseModel,
  rev,
  firstRun,
}: {
  /** Newest first. */
  tasks: readonly TaskSummary[];
  repositories: readonly Repository[];
  /** The chip's default, e.g. the focused repository; absent means "Any". */
  repositoryId?: string;
  turns: readonly Turn[];
  onTurns: Dispatch<SetStateAction<Turn[]>>;
  /** Brings a task's card to the front of the stack. */
  onShowCard: (taskId: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onThinking: (thinking: boolean) => void;
  /** No First Mate model is signed in, so Xenon cannot answer. */
  onUnavailable: (unavailable: boolean) => void;
  /** Xenon drafted work. Nothing starts until the user accepts it. */
  onProposal: (proposal: WorkProposal, question: string) => void;
  /** Opens Settings → Repositories, where the First Mate model is chosen. */
  onChooseModel: () => void;
  /** Changes when Settings closes: re-read the models and the stored choice. */
  rev: number;
  /** No repository and no task: the placeholder points at registering one. */
  firstRun: boolean;
}) {
  const [models, setModels] = useState<BriefingModel[]>();
  const [stored, setStored] = useState<unknown>();
  const [chosen, setChosen] = useState<string>();
  const [question, setQuestion] = useState("");
  const [starting, setStarting] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  // The ask whose result may still land; Stop and a newer ask make an older result stale.
  const live = useRef(0);
  useEffect(
    () => () => {
      live.current = 0;
    },
    [],
  );
  const model = models && pickModel(models, stored);
  const chip = repositories.find((r) => r.id === (chosen ?? repositoryId));
  // A question turn follows its task; only status words, never the crewmate's answer.
  const lineOf = (turn: Turn) => {
    const task = turn.taskId ? tasks.find((t) => t.id === turn.taskId) : undefined;
    return task
      ? questionLine(task)
      : { text: turn.reply ?? "", showCard: false, failed: turn.failed };
  };
  const pending = turns.some((turn) => turn.reply === null);
  const reading = tasks
    .filter((t) => !chip || t.repository === chip.name)
    .sort((a, b) => Number(attention(b)) - Number(attention(a)))
    .slice(0, 2)
    .map((t) => t.key);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `rev` only forces a re-read
  useEffect(() => {
    window.aetheris
      .getSetting("firstMateModel")
      .then(setStored)
      .catch(() => {});
    window.aetheris
      .briefingModels()
      .then(setModels)
      .catch(() => setModels([]));
  }, [rev]);

  const unavailable = Boolean(models) && !model;
  useEffect(() => onUnavailable(unavailable), [unavailable, onUnavailable]);
  // A new default (project focus changed) wins over an earlier pick.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the default is the trigger, not a read
  useEffect(() => setChosen(undefined), [repositoryId]);

  useEffect(() => onThinking(pending), [pending, onThinking]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll only when a turn changes
  useLayoutEffect(() => {
    const history = historyRef.current;
    if (history) history.scrollTop = 0;
  }, [turns]);

  async function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = question.trim();
    if (!model || pending || live.current || !text) return;
    const id = nextId.current++;
    live.current = id;
    const patch = (change: Partial<Turn>) =>
      onTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, ...change } : turn)));
    const history = turns
      .filter((turn) => turn.reply !== null && !turn.failed)
      .slice(-2)
      .map((turn) => ({ ask: turn.ask, answer: lineOf(turn).text.slice(0, 1600) }));
    setQuestion("");
    onTurns((all) => [...all, { id, ask: text, reply: null, failed: false }].slice(-KEPT_TURNS));
    const { backend, provider, model: name, account } = model;
    const selection = { backend, provider, model: name, account };
    let fallback = "Xenon couldn’t answer. Try again.";
    try {
      const result = await window.aetheris.askHome({
        selection,
        question: text,
        repositoryId: chip?.id,
        history,
      });
      if (live.current !== id) return;
      const { proposal } = result;
      if (proposal?.mode === "question") {
        fallback = "Could not start the reader. Check the worker connection.";
        const connections = await window.aetheris.discover();
        if (live.current !== id) return;
        const input = questionTask(connections, selection, proposal);
        // Once IPC starts, Stop can no longer cancel this submission.
        setStarting(true);
        const task = await window.aetheris.startTask(input);
        if (live.current === id) patch({ reply: questionStatus(task), taskId: task.id });
        return;
      }
      patch({ reply: result.answer });
      if (proposal) onProposal({ ...proposal, mode: proposal.mode }, text);
    } catch (error) {
      if (live.current !== id) return;
      patch({ reply: errorText(error, fallback), failed: true });
    } finally {
      if (live.current === id) {
        live.current = 0;
        setStarting(false);
      }
    }
  }

  function stop() {
    live.current = 0;
    onTurns((all) => all.filter((turn) => turn.reply !== null));
  }

  return (
    <div className="hm-chat">
      {turns.length > 0 && (
        <div className="hm-turns" ref={historyRef} aria-live="polite">
          <div className="hm-transcript">
            {turns.slice(-SHOWN_TURNS).map((turn) => {
              const line = lineOf(turn);
              return (
                <div key={turn.id} className="hm-turn">
                  <span className="hm-ask">{turn.ask}</span>
                  <span className="hm-reply" role={line.failed ? "alert" : undefined}>
                    {turn.reply === null ? (
                      <>
                        <span className="hm-think">
                          <CoreTile size={16} state="think" />
                        </span>
                        <span className="hm-shimmer">
                          Reading{reading.length ? ` ${reading.join(" and ")}` : ""}
                        </span>
                        <span className="hm-mono hm-muted">…</span>
                      </>
                    ) : (
                      <>
                        <CoreTile size={16} state="idle" />
                        {line.text}
                        {line.showCard && turn.taskId && (
                          <button
                            type="button"
                            className="hm-link"
                            onClick={() => turn.taskId && onShowCard(turn.taskId)}
                          >
                            Show the card
                          </button>
                        )}
                      </>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {models && !model && (
        <p className="hm-notice" role="status">
          <span>
            Xenon can’t answer: no First Mate model is signed in. Running work carries on.
          </span>
          <button type="button" className="hm-link" onClick={onChooseModel}>
            Choose a model
          </button>
        </p>
      )}
      <form className="hm-pill" onSubmit={send}>
        <select
          className="hm-chip"
          aria-label="Project"
          title={chip?.name ?? "Any"}
          value={chip?.id ?? ""}
          disabled={!model}
          onChange={(event) => setChosen(event.target.value)}
        >
          <button type="button" className="hm-chip-label">
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <circle cx="6" cy="6" r="2.5" />
              <circle cx="6" cy="18" r="2.5" />
              <circle cx="18" cy="8" r="2.5" />
              <path d="M6 8.5v7M18 10.5c0 4-6 3-11 6" />
            </svg>
            <span>{chip?.name ?? "Any"}</span>
          </button>
          <option value="">Any</option>
          {repositories.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
            </option>
          ))}
        </select>
        <input
          ref={inputRef}
          className="hm-input"
          type="text"
          aria-label="Message Xenon"
          placeholder={
            !model
              ? "Xenon is unavailable"
              : firstRun
                ? "Ask Xenon anything, or register a repository to start work"
                : "Ask Xenon"
          }
          maxLength={1000}
          autoComplete="off"
          value={question}
          disabled={!model}
          onChange={(event) => setQuestion(event.target.value)}
        />
        <span className="hm-pill-model" title={model?.model}>
          {model ? model.model.replace(/^claude-/, "").replace(/-\d{8}$/, "") : "no model"}
        </span>
        {pending && !starting ? (
          <button type="button" className="hm-stop" aria-label="Stop Xenon" onClick={stop}>
            <span />
          </button>
        ) : (
          <button
            type="submit"
            className="hm-send"
            aria-label="Send"
            disabled={pending || !model || !question.trim()}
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
        )}
      </form>
    </div>
  );
}
