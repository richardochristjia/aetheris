import {
  type ClipboardEvent,
  type Dispatch,
  type SetStateAction,
  type SubmitEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type BriefingModel,
  type HomeReplyFailure,
  messageLimit,
  type NewTask,
  type Repository,
  type TaskSummary,
} from "../../shared/contracts";
import { errorText, waitsOnUser } from "../task-labels";
import { CoreTile } from "./CoreTile";
import { type ChatDraft, chatMessage, longPaste, noMessage } from "./drafts";
import { chatHistory, questionLine, questionTask, type Turn, type WorkProposal } from "./model";
import { pickModel } from "./panels";

// Three turns are kept so two completed ones can go back as history next to the pending one.
const KEPT_TURNS = 3;
const SHOWN_TURNS = 2;

const verificationMessage = "First Mate could not verify the reply or its citations.";
const recoveryMessage: Record<HomeReplyFailure, string> = {
  "invalid-reply": verificationMessage,
  "invalid-route": "First Mate could not verify the code route.",
  "unresolved-repository": "First Mate could not match the reply to one repository in scope.",
  "unknown-citation": verificationMessage,
  "missing-evidence": verificationMessage,
};
const removedRepository = "That repository is no longer registered.";
const readerLaunchError = "Could not start the reader. Check the worker connection.";

type ChatOperation = { id: number; starting: boolean };

export function ChatBar({
  tasks,
  repositories,
  repositoryId,
  turns,
  onTurns,
  question,
  onQuestion,
  onShowCard,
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
  /** The unsent message. */
  question: ChatDraft;
  onQuestion: Dispatch<SetStateAction<ChatDraft>>;
  /** Brings a task's card to the front of the stack. */
  onShowCard: (taskId: string) => void;
  onThinking: (thinking: boolean) => void;
  /** No First Mate model is signed in, so Xenon cannot answer. */
  onUnavailable: (unavailable: boolean) => void;
  /** Xenon drafted work. Nothing starts until the user accepts it. */
  onProposal: (proposal: WorkProposal, question: string) => void;
  /** Opens Settings → Models, where the First Mate model is chosen. */
  onChooseModel: () => void;
  /** Changes when Settings closes: re-read the models and the stored choice. */
  rev: number;
  /** No repository and no task: the placeholder points at registering one. */
  firstRun: boolean;
}) {
  const [models, setModels] = useState<BriefingModel[]>();
  const [stored, setStored] = useState<unknown>();
  const [chosen, setChosen] = useState<string>();
  const [busy, setBusy] = useState<"waiting" | "starting">();
  const historyRef = useRef<HTMLDivElement>(null);
  const nextId = useRef((turns.at(-1)?.id ?? 0) + 1);
  // Identity, not turn ID: a stopped recovery may be retried on the same turn.
  const live = useRef<ChatOperation>(undefined);
  useLayoutEffect(
    () => () => {
      live.current = undefined;
    },
    [],
  );
  const model = models && pickModel(models, stored);
  const message = chatMessage(question);
  const over = message.length - messageLimit;
  const chip = repositories.find((r) => r.id === (chosen ?? repositoryId));
  // A question turn follows its task; only status words, never the crewmate's answer.
  const lineOf = (turn: Turn) => {
    const task = turn.taskId ? tasks.find((t) => t.id === turn.taskId) : undefined;
    return task
      ? questionLine(task)
      : { text: turn.reply ?? "", showCard: false, failed: turn.failed };
  };
  const pending = Boolean(busy);
  const reading = tasks
    .filter((t) => !chip || t.repository === chip.name)
    .sort((a, b) => Number(waitsOnUser(b)) - Number(waitsOnUser(a)))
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

  function patch(id: number, change: Partial<Turn>) {
    onTurns((all) => all.map((turn) => (turn.id === id ? { ...turn, ...change } : turn)));
  }

  function begin(id: number) {
    const operation: ChatOperation = { id, starting: false };
    live.current = operation;
    setBusy("waiting");
    return operation;
  }

  function finish(operation: ChatOperation) {
    if (live.current !== operation) return;
    live.current = undefined;
    setBusy(undefined);
  }

  async function launchReader(
    operation: ChatOperation,
    selection: Turn["selection"],
    route: Pick<NewTask, "repositoryId" | "brief">,
  ) {
    try {
      const connections = await window.aetheris.discover();
      if (live.current !== operation) return;
      const registered = await window.aetheris.listRepositories();
      if (live.current !== operation) return;
      if (!registered.some((r) => r.id === route.repositoryId)) throw new Error(removedRepository);
      const input = questionTask(connections, selection, route);
      // Once IPC starts, Stop can no longer cancel this submission.
      operation.starting = true;
      setBusy("starting");
      const task = await window.aetheris.startTask(input);
      if (live.current !== operation) return;
      const line = questionLine(task);
      patch(operation.id, {
        reply: line.text,
        failed: line.failed,
        taskId: task.id,
        recovery: undefined,
      });
    } catch (error) {
      if (live.current === operation)
        patch(operation.id, { reply: errorText(error, readerLaunchError), failed: true });
    }
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
    if (!longPaste(text)) return;
    event.preventDefault();
    onQuestion((draft) => ({ ...draft, pastes: [...draft.pastes, text] }));
  }

  async function send(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = message;
    // Over the limit nothing is sent and nothing is cut.
    if (!model || pending || live.current || !text || over > 0) return;
    const id = nextId.current++;
    const operation = begin(id);
    const history = chatHistory(turns, (turn) => lineOf(turn).text);
    const { backend, provider, model: name, account } = model;
    const selection = { backend, provider, model: name, account };
    const scope = chip && { id: chip.id, name: chip.name };
    onQuestion(noMessage);
    const turn: Turn = { id, ask: text, selection, scope, reply: null, failed: false };
    onTurns((all) => [...all, turn].slice(-KEPT_TURNS));
    try {
      const result = await window.aetheris.askHome({
        selection,
        question: text,
        repositoryId: scope?.id,
        history,
      });
      if (live.current !== operation) return;
      if ("recovery" in result) {
        patch(id, { reply: recoveryMessage[result.recovery], failed: true, recovery: {} });
        return;
      }
      const { proposal } = result;
      if (proposal?.mode === "question") {
        await launchReader(operation, selection, proposal);
        return;
      }
      patch(id, { reply: result.answer });
      if (proposal) onProposal({ ...proposal, mode: proposal.mode }, text);
    } catch (error) {
      if (live.current === operation)
        patch(id, { reply: errorText(error, "Xenon couldn’t answer. Try again."), failed: true });
    } finally {
      finish(operation);
    }
  }

  async function readCode(turn: Turn, target: Repository | undefined) {
    if (pending || live.current || !turn.recovery || !target) return;
    const operation = begin(turn.id);
    try {
      await launchReader(operation, turn.selection, { repositoryId: target.id, brief: turn.ask });
    } finally {
      finish(operation);
    }
  }

  function stop() {
    const operation = live.current;
    if (!operation || operation.starting) return;
    finish(operation);
    onTurns((all) => all.filter((turn) => turn.id !== operation.id || turn.reply !== null));
  }

  return (
    <div className="hm-chat">
      {turns.length > 0 && (
        <div className="hm-turns" ref={historyRef} aria-live="polite">
          <div className="hm-transcript">
            {turns.slice(-SHOWN_TURNS).map((turn) => {
              const line = lineOf(turn);
              const targetId = turn.scope?.id ?? turn.recovery?.repositoryId;
              const target = repositories.find((r) => r.id === targetId);
              return (
                <div key={turn.id} className="hm-turn">
                  <span className="hm-ask">{turn.ask}</span>
                  <span
                    className="hm-reply"
                    role={line.failed && !turn.recovery ? "alert" : undefined}
                  >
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
                        {turn.recovery ? (
                          <span className="hm-read-recovery">
                            <span role="alert">{line.text}</span>
                            <span className="hm-read-controls">
                              {turn.scope ? (
                                <span>Repository: {turn.scope.name}</span>
                              ) : (
                                <select
                                  className="hm-chip hm-read-target"
                                  aria-label="Repository to read"
                                  title={target?.name ?? "Choose a repository"}
                                  value={target?.id ?? ""}
                                  disabled={pending}
                                  onChange={(event) =>
                                    patch(turn.id, {
                                      recovery: { repositoryId: event.target.value || undefined },
                                    })
                                  }
                                >
                                  <button type="button" className="hm-chip-label">
                                    <span>{target?.name ?? "Choose a repository"}</span>
                                  </button>
                                  <option value="">Choose a repository</option>
                                  {repositories.map((r) => (
                                    <option key={r.id} value={r.id}>
                                      {r.name}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                className="hm-link hm-read-action"
                                disabled={!target || pending}
                                onClick={() => void readCode(turn, target)}
                              >
                                Read code
                              </button>
                            </span>
                            {targetId && !target && <span role="status">{removedRepository}</span>}
                          </span>
                        ) : (
                          line.text
                        )}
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
      {question.pastes.length > 0 && (
        <ul className="hm-pastes" aria-label="Pasted text">
          {question.pastes.map((text, at) => {
            const rows = text.split("\n");
            const first = rows.find((line) => line.trim()) ?? "";
            const lines = rows.length;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: equal pastes differ only by place
              <li key={at} className="hm-paste">
                <span className="hm-paste-first">{first.slice(0, 200)}</span>
                <span className="hm-muted">
                  {lines.toLocaleString("en-US")} {lines === 1 ? "line" : "lines"},{" "}
                  {text.length.toLocaleString("en-US")} characters
                </span>
                <button
                  type="button"
                  className="hm-link"
                  aria-label={`Remove paste ${at + 1}`}
                  onClick={() =>
                    onQuestion((draft) => ({
                      ...draft,
                      pastes: draft.pastes.filter((_, i) => i !== at),
                    }))
                  }
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {over > 0 && (
        <p className="hm-notice" role="alert">
          <span>
            Too long by {over.toLocaleString("en-US")} characters. The limit is{" "}
            {messageLimit.toLocaleString("en-US")}. Nothing was sent.
          </span>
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
        <textarea
          className="hm-input"
          rows={1}
          aria-label="Message Xenon"
          placeholder={
            !model
              ? "Xenon is unavailable"
              : firstRun
                ? "Ask Xenon anything, or register a repository to start work"
                : "Ask Xenon"
          }
          autoComplete="off"
          value={question.text}
          disabled={!model}
          onChange={(event) => {
            const text = event.target.value;
            onQuestion((draft) => ({ ...draft, text }));
          }}
          onPaste={paste}
          onKeyDown={(event) => {
            // Enter inside a composed character picks the character.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
        />
        <span className="hm-pill-model" title={model?.model}>
          {model ? model.model.replace(/^claude-/, "").replace(/-\d{8}$/, "") : "no model"}
        </span>
        {busy === "waiting" ? (
          <button type="button" className="hm-stop" aria-label="Stop Xenon" onClick={stop}>
            <span />
          </button>
        ) : (
          <button
            type="submit"
            className="hm-send"
            aria-label="Send"
            disabled={pending || !model || !message || over > 0}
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
