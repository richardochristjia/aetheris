import { type ReactNode, useState } from "react";
import type { ConversationView, TaskSummary } from "../shared/contracts";
import type { Answer, Intervention, Offer } from "../shared/session";
import { AnswerMarkdown } from "./AnswerMarkdown";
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

export function Session({ task }: { task: TaskSummary }) {
  const conversation = task.conversation;
  const { send, busy, error } = useRequest();
  if (!conversation)
    return (
      <section aria-label="Session">
        <p className="muted">Live session text is unavailable.</p>
        {task.recovery === "missing-reference" && (
          <p>No valid session reference was saved. Inspect the worktree with git worktree list.</p>
        )}
        {task.recovery === "try-resume" && (
          <>
            <p>
              Reconnect to the original worker and worktree. Send a new reply to continue. Earlier
              prompts and approvals will not be resent.
            </p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() =>
                send(() => window.aetheris.resume({ taskId: task.id, generation: task.generation }))
              }
            >
              Resume session
            </button>
          </>
        )}
        {error}
      </section>
    );
  const { offers, review, session, text, reply, controls } = conversation;
  // A live session puts Stop task on the first decision row, beside the decision it would cut short.
  const stopAt = controls ? offers.findIndex((offer) => offer.kind !== "question") : -1;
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
          stop={index === stopAt ? <StopTask session={session} /> : undefined}
        />
      ))}
      {text && !offers.some((offer) => offer.kind !== "permission" && offer.text === text) ? (
        <>
          <h3>Latest message</h3>
          <div className="message">{task.readOnly ? <AnswerMarkdown text={text} /> : text}</div>
        </>
      ) : (
        !text &&
        !offers.length &&
        !review && <p className="muted">No message available for this turn.</p>
      )}
      {reply && (
        <Decision
          key={reply.id}
          session={session}
          offer={{ ...reply, kind: "question", text: "" }}
        />
      )}
      {controls && (stopAt < 0 || controls.interventions.length > 0) && (
        <Controls session={session} interventions={controls.interventions} stop={stopAt < 0} />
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

/** Stop task, or its confirm step in the same place; it sits on a decision row or the controls row. */
function StopTask({ session }: { session: Key }) {
  const { busy, send, error } = useRequest();
  const [confirm, setConfirm] = useState(false);
  if (!confirm)
    return (
      <button
        type="button"
        disabled={busy}
        className="btn btn-danger"
        onClick={() => setConfirm(true)}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <rect width="10" height="10" rx="2" fill="currentColor" />
        </svg>
        Stop task
      </button>
    );
  return (
    <>
      <span className="stop-ask">Stop this task? Its worktree and changes will be kept.</span>
      <button
        type="button"
        className="btn btn-well"
        disabled={busy}
        onClick={() => setConfirm(false)}
      >
        Keep running
      </button>
      <button
        type="button"
        disabled={busy}
        className="btn btn-danger"
        onClick={() => send(() => window.aetheris.control({ session, action: "stop" }))}
      >
        Confirm stop
      </button>
      {error}
    </>
  );
}

function Controls({
  session,
  interventions,
  stop,
}: {
  session: Key;
  interventions: readonly Intervention[];
  /** False when Stop task already sits on a decision row. */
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
          <StopTask session={session} />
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
