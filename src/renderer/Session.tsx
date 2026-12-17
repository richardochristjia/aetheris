import { type ReactNode, useState } from "react";
import type { ConversationView, TaskSummary } from "../shared/contracts";
import type { Answer, Intervention, Offer } from "../shared/session";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { CREW_NAMES, clockTime } from "./home/model";
import { errorText } from "./task-labels";

function useRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function send(request: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await request();
      return true;
    } catch (error) {
      setError(errorText(error, "Check the current session and try again."));
    } finally {
      setBusy(false);
    }
  }
  return { busy, send, error: error && <p role="alert">{error}</p> };
}

export function Session({ task, onShowCard }: { task: TaskSummary; onShowCard?: () => void }) {
  const conversation = task.conversation;
  const { send, busy, error } = useRequest();
  const [draft, setDraft] = useState("");
  const ended = task.state === "completed" || task.state === "stopped";
  if (!conversation && onShowCard && task.readOnly && task.answer)
    return (
      <section aria-label="Session">
        <CardPointer task={task} answer={task.answer} onShowCard={onShowCard} end={!ended} />
      </section>
    );
  if (!conversation)
    return (
      <section aria-label="Session">
        <p className="muted">Live session text is unavailable.</p>
        {onShowCard && <CardPointer task={task} onShowCard={onShowCard} end={false} />}
        {task.recovery === "missing-reference" && (
          <p>No valid session reference was saved. Inspect the worktree with git worktree list.</p>
        )}
        {task.recovery === "try-resume" && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void send(() =>
                window.aetheris.resume({
                  taskId: task.id,
                  generation: task.generation,
                  text: draft.trim(),
                }),
              );
            }}
          >
            <label>
              Reply to continue
              <textarea
                required
                rows={3}
                maxLength={8000}
                disabled={busy}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
            <p className="muted">
              Reconnects to the original worker and worktree. Earlier prompts and approvals will not
              be resent.
            </p>
            <div className="actions">
              <button type="submit" className="btn btn-primary" disabled={busy || !draft.trim()}>
                Continue
              </button>
            </div>
          </form>
        )}
        {!ended && (
          <div className="actions">
            <EndTask task={task} />
          </div>
        )}
        {error}
      </section>
    );
  const { offers, review, session, text, reply, controls } = conversation;
  // A live session puts Close as done and Drop task on the first decision row, beside the decision it would cut short.
  const stopAt = controls ? offers.findIndex((offer) => offer.kind !== "question") : -1;
  // A question task's answer card waits: the record shows a preview and the end buttons beside Show the card.
  const pointsAtAnswer = !!onShowCard && task.readOnly && !!reply;
  const endOnControls = stopAt < 0 && !pointsAtAnswer;
  return (
    <section aria-label="Session">
      {review && (
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => send(() => window.aetheris.openReview({ session, review }))}
        >
          Open Lavish review ↗
        </button>
      )}
      {error}
      {offers.map((offer, index) => (
        <Decision
          key={JSON.stringify([offer.id, offer.revision])}
          session={session}
          offer={offer}
          stop={index === stopAt ? <EndTask task={task} /> : undefined}
        />
      ))}
      {onShowCard && !task.readOnly && (
        <CardPointer task={task} onShowCard={onShowCard} end={false} />
      )}
      {pointsAtAnswer && onShowCard ? (
        <CardPointer task={task} answer={text.trim()} onShowCard={onShowCard} end={stopAt < 0} />
      ) : text && !offers.some((offer) => offer.kind !== "permission" && offer.text === text) ? (
        <>
          <h3>Latest message</h3>
          <div className="message">{task.readOnly ? <AnswerMarkdown text={text} /> : text}</div>
        </>
      ) : (
        !text &&
        !offers.length &&
        !review && <p className="muted">No message available for this turn.</p>
      )}
      {reply && !pointsAtAnswer && (
        <Decision
          key={reply.id}
          session={session}
          offer={{ ...reply, kind: "question", text: "" }}
        />
      )}
      {controls && (endOnControls || controls.interventions.length > 0) && (
        <Controls
          task={task}
          session={session}
          interventions={controls.interventions}
          stop={endOnControls}
        />
      )}
    </section>
  );
}

type Key = ConversationView["session"];

function Decision({ offer, session, stop }: { offer: Offer; session: Key; stop?: ReactNode }) {
  const { busy, send, error } = useRequest();
  const [text, setText] = useState("");
  const { id, revision } = offer;
  const respond = (answer: Answer) => send(() => window.aetheris.respond({ session, answer }));
  return (
    <fieldset className="decision" disabled={busy}>
      {offer.kind === "permission" ? (
        <>
          <h3>Allow {offer.tool}?</h3>
          <pre className="message">{offer.detail}</pre>
          <div className="actions">
            <button
              type="button"
              className="btn btn-well"
              disabled={busy}
              onClick={() => respond({ id, revision, kind: "permission", allow: false })}
            >
              Deny
            </button>
            <button
              type="button"
              className="btn btn-well"
              disabled={busy}
              onClick={() => respond({ id, revision, kind: "permission", allow: true })}
            >
              Allow once
            </button>
            {stop && <span className="actions-gap" />}
            {stop}
          </div>
        </>
      ) : offer.kind === "plan" ? (
        <>
          <h3 className="decision-label">Review plan</h3>
          <div className="message">
            <AnswerMarkdown text={offer.text} />
          </div>
          <div className="actions actions-start">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => respond({ id, revision, kind: "plan", approve: true })}
            >
              Approve plan
            </button>
            <button
              type="button"
              className="btn btn-well"
              disabled={busy}
              onClick={() => respond({ id, revision, kind: "plan", approve: false })}
            >
              Request changes
            </button>
            {stop && <span className="actions-gap" />}
            {stop}
          </div>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void respond({ id, revision, kind: "question", text });
          }}
        >
          {offer.text && <div className="message">{offer.text}</div>}
          {offer.options?.some((o) => o.description) && (
            <ul className="muted">
              {offer.options.map(
                (o, i) =>
                  o.description && (
                    // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat or be empty
                    <li key={i}>
                      {o.label} — {o.description}
                    </li>
                  ),
              )}
            </ul>
          )}
          {offer.multiSelect && <p className="muted">Separate multiple answers with commas.</p>}
          {offer.options?.length ? (
            <div className="actions">
              {offer.options.map(({ label: choice }) => (
                <button
                  type="button"
                  className="btn btn-well"
                  key={choice}
                  disabled={busy}
                  onClick={() => setText(choice)}
                >
                  {choice}
                </button>
              ))}
            </div>
          ) : null}
          <label>
            {offer.text ? "Your answer" : "Reply to worker"}
            <textarea
              required
              rows={3}
              maxLength={8000}
              disabled={busy}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <div className="actions">
            <button type="submit" className="btn btn-primary" disabled={busy || !text.trim()}>
              {offer.text ? "Send answer" : "Send reply"}
            </button>
          </div>
        </form>
      )}
      {error}
    </fieldset>
  );
}

/** "10:44", or "Dec 16, 10:44" when it was not today. */
function when(at: number) {
  const date = new Date(at);
  const time = clockTime(at);
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/**
 * Points the record at the task's waiting card. A question task also shows when it was asked and
 * answered, who answered, and the start of the answer, faded; the full answer stays on the card.
 */
function CardPointer({
  task,
  answer,
  onShowCard,
  end,
}: {
  task: TaskSummary;
  answer?: string;
  onShowCard: () => void;
  /** Close as done and Drop task share the row, unless they sit on a decision row. */
  end: boolean;
}) {
  const facts = [
    task.createdAt !== undefined && `Asked ${when(task.createdAt)}`,
    task.answeredAt !== undefined && `Answered ${when(task.answeredAt)}`,
    CREW_NAMES[task.crew],
  ].filter(Boolean);
  return (
    <div className="card-pointer">
      {answer ? (
        <>
          <p className="card-pointer-facts">{facts.join(" · ")}</p>
          <div className="card-pointer-peek">
            <AnswerMarkdown text={answer} />
          </div>
        </>
      ) : (
        <p>A card is waiting for you.</p>
      )}
      <div className="actions">
        <button type="button" className="btn btn-well" onClick={onShowCard}>
          Show the card
        </button>
        {end && (
          <>
            <span className="actions-gap" />
            <EndTask task={task} />
          </>
        )}
      </div>
    </div>
  );
}

const ENDINGS = {
  done: { label: "Close as done", ask: "Close this task as done?", confirm: "Confirm close" },
  drop: { label: "Drop task", ask: "Drop this task?", confirm: "Confirm drop" },
} as const;

/** Close as done and Drop task, or the confirm step in the same place. Both keep the worktree. */
function EndTask({ task }: { task: TaskSummary }) {
  const { busy, send, error } = useRequest();
  const [asked, setAsked] = useState<keyof typeof ENDINGS>();
  if (!asked)
    return (
      <>
        <button
          type="button"
          disabled={busy}
          className="btn btn-well"
          onClick={() => setAsked("done")}
        >
          {ENDINGS.done.label}
        </button>
        <button
          type="button"
          disabled={busy}
          className="btn btn-danger"
          onClick={() => setAsked("drop")}
        >
          {ENDINGS.drop.label}
        </button>
      </>
    );
  const { ask, confirm } = ENDINGS[asked];
  return (
    <>
      <span className="stop-ask">{ask} Its worktree and changes will be kept.</span>
      <button
        type="button"
        className="btn btn-well"
        disabled={busy}
        onClick={() => setAsked(undefined)}
      >
        Keep it
      </button>
      <button
        type="button"
        disabled={busy}
        className={asked === "drop" ? "btn btn-danger" : "btn btn-primary"}
        onClick={() =>
          send(() =>
            window.aetheris.closeTask({
              taskId: task.id,
              generation: task.generation,
              outcome: asked,
            }),
          )
        }
      >
        {confirm}
      </button>
      {error}
    </>
  );
}

function Controls({
  task,
  session,
  interventions,
  stop,
}: {
  task: TaskSummary;
  session: Key;
  interventions: readonly Intervention[];
  /** False when the end buttons already sit on a decision row. */
  stop: boolean;
}) {
  const { busy, send, error } = useRequest();
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  async function intervene(action: Intervention) {
    setNotice("");
    if (await send(() => window.aetheris.control({ session, action, text }))) {
      setText("");
      setNotice(action === "steer" ? "Direction sent." : "Follow-up queued.");
    }
  }
  return (
    <fieldset className="controls" disabled={busy}>
      {stop && (
        <div className="actions">
          <EndTask task={task} />
        </div>
      )}
      {interventions.length > 0 && (
        <div className="session-message">
          <input
            aria-label="Message the worker"
            placeholder="Message the worker"
            maxLength={8000}
            disabled={busy}
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
          {interventions.map((action) => (
            <button
              type="button"
              className={action === "steer" ? "btn btn-well" : "btn btn-ghost"}
              key={action}
              disabled={busy || !text.trim()}
              onClick={() => intervene(action)}
            >
              {action === "steer" ? "Steer now" : "Queue follow-up"}
            </button>
          ))}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      {error}
    </fieldset>
  );
}
