import { type ReactNode, useId, useRef, useState } from "react";
import type { ConversationView, TaskSummary } from "../shared/contracts";
import type { Answer, Intervention, Offer } from "../shared/session";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { AttachmentGallery } from "./AttachmentGallery";
import { CardFooter, CardFrame } from "./home/CardFrame";
import { CREW_NAMES, clockTime } from "./home/model";
import { errorText } from "./task-labels";

function useRequest(activeDecision?: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; decision?: string }>();
  async function send(request: () => Promise<void>, decision?: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await request();
      return true;
    } catch (error) {
      setError({ text: errorText(error, "Check the current session and try again."), decision });
    } finally {
      setBusy(false);
    }
  }
  return {
    busy,
    send,
    error: error && (!error.decision || error.decision === activeDecision) && (
      <p role="alert">{error.text}</p>
    ),
  };
}

const offerKey = ({ id, revision }: Offer) => JSON.stringify([id, revision]);

function decisionLabel(offer: Offer) {
  switch (offer.kind) {
    case "permission":
      return `Allow ${offer.tool}?`;
    case "plan":
      return "Review plan";
    case "question":
      return offer.text.split("\n", 1)[0] || "Reply to worker";
  }
}

export function Session({
  task,
  onShowCard,
  header,
  notices,
}: {
  task: TaskSummary;
  onShowCard?: () => void;
  header: ReactNode;
  notices: ReactNode;
}) {
  const conversation = task.conversation;
  const formId = useId();
  const [resumeDraft, setResumeDraft] = useState("");
  const [picked, setPicked] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [notice, setNotice] = useState("");
  const ended = task.state === "completed" || task.state === "stopped";
  const pointsAtAnswer = !!onShowCard && task.readOnly && !!conversation?.reply;
  const canShowCard = !!onShowCard && (!conversation || !task.readOnly || pointsAtAnswer);
  const savedAnswer = !conversation && canShowCard && task.readOnly ? task.answer : undefined;
  const savedImages = !conversation && canShowCard && task.readOnly && task.answerHasAttachments;
  const canResume = !conversation && !savedAnswer && !savedImages && task.recovery === "try-resume";
  const canEnd = conversation ? !!conversation.controls || pointsAtAnswer : !ended;
  const decisions = [...(conversation?.offers ?? [])];
  if (conversation?.reply && !pointsAtAnswer) {
    decisions.push({ ...conversation.reply, kind: "question", text: "" });
  }
  const decision = decisions.find((offer) => offerKey(offer) === picked) ?? decisions[0];
  const decisionKey = decision ? offerKey(decision) : undefined;
  const { send, busy, error } = useRequest(decisionKey);
  const draft = decisionKey ? (drafts[decisionKey] ?? "") : "";
  const interventions = conversation?.controls?.interventions ?? [];
  const review = conversation?.review;
  const latest = conversation?.text;
  const showLatest =
    latest &&
    !pointsAtAnswer &&
    !conversation?.offers.some((offer) => offer.kind !== "permission" && offer.text === latest);

  function respond(answer: Answer) {
    if (conversation)
      return send(
        () => window.aetheris.respond({ session: conversation.session, answer }),
        decisionKey,
      );
  }

  async function intervene(action: Intervention, session: ConversationView["session"]) {
    setNotice("");
    if (await send(() => window.aetheris.control({ session, action, text: message }))) {
      setMessage("");
      setNotice(action === "steer" ? "Direction sent." : "Follow-up queued.");
    }
  }

  return (
    <section className="hm-frame-form" aria-label="Session" aria-busy={busy}>
      <CardFrame
        header={header}
        footer={
          <CardFooter
            leading={
              (canEnd || decision?.kind === "permission") && (
                <>
                  {canEnd && <EndTask key={decisionKey} task={task} disabled={busy} />}
                  {decision?.kind === "permission" && (
                    <button
                      type="button"
                      className="hm-cbtn hm-cbtn-danger"
                      disabled={busy}
                      onClick={() =>
                        respond({
                          id: decision.id,
                          revision: decision.revision,
                          kind: "permission",
                          allow: false,
                        })
                      }
                    >
                      Deny
                    </button>
                  )}
                </>
              )
            }
            feedback={error || (notice && <p role="status">{notice}</p>)}
          >
            {canShowCard && (
              <button
                type="button"
                className={!decision && !canResume ? "hm-cbtn hm-cbtn-primary" : "hm-cbtn"}
                onClick={onShowCard}
              >
                Show the card
              </button>
            )}
            {conversation && review && (
              <button
                type="button"
                className={decision || canShowCard ? "hm-cbtn" : "hm-cbtn hm-cbtn-primary"}
                disabled={busy}
                onClick={() =>
                  send(() => window.aetheris.openReview({ session: conversation.session, review }))
                }
              >
                Open Lavish review ↗
              </button>
            )}
            {conversation &&
              interventions.map((action, index) => (
                <button
                  key={action}
                  type="button"
                  className={
                    !decision && !canShowCard && !review && index === interventions.length - 1
                      ? "hm-cbtn hm-cbtn-primary"
                      : "hm-cbtn"
                  }
                  disabled={busy}
                  onClick={() => intervene(action, conversation.session)}
                >
                  {action === "steer" ? "Steer now" : "Queue follow-up"}
                </button>
              ))}
            {decision &&
              (decision.kind === "permission" ? (
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-primary"
                  disabled={busy}
                  onClick={() =>
                    respond({
                      id: decision.id,
                      revision: decision.revision,
                      kind: "permission",
                      allow: true,
                    })
                  }
                >
                  Allow once
                </button>
              ) : decision.kind === "plan" ? (
                <>
                  <button
                    type="button"
                    className="hm-cbtn"
                    disabled={busy}
                    onClick={() =>
                      respond({
                        id: decision.id,
                        revision: decision.revision,
                        kind: "plan",
                        approve: false,
                      })
                    }
                  >
                    Request changes
                  </button>
                  <button
                    type="button"
                    className="hm-cbtn hm-cbtn-primary"
                    disabled={busy}
                    onClick={() =>
                      respond({
                        id: decision.id,
                        revision: decision.revision,
                        kind: "plan",
                        approve: true,
                      })
                    }
                  >
                    Approve plan
                  </button>
                </>
              ) : (
                <button
                  type="submit"
                  form={formId}
                  className="hm-cbtn hm-cbtn-primary"
                  disabled={busy || !draft.trim()}
                >
                  {decision.text ? "Send answer" : "Send reply"}
                </button>
              ))}
            {canResume && (
              <button
                type="submit"
                form={formId}
                className="hm-cbtn hm-cbtn-primary"
                disabled={busy || !resumeDraft.trim()}
              >
                Continue
              </button>
            )}
          </CardFooter>
        }
      >
        {notices}
        {!conversation && !savedAnswer && !savedImages && (
          <>
            <p className="muted">Live session text is unavailable.</p>
            {task.recovery === "missing-reference" && (
              <p>
                No valid session reference was saved. Inspect the worktree with git worktree list.
              </p>
            )}
          </>
        )}
        {canResume && (
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              void send(() =>
                window.aetheris.resume({
                  taskId: task.id,
                  generation: task.generation,
                  text: resumeDraft.trim(),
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
                value={resumeDraft}
                onChange={(event) => setResumeDraft(event.target.value)}
              />
            </label>
            <p className="muted">
              Reconnects to the original worker and worktree. Earlier prompts and approvals will not
              be resent.
            </p>
          </form>
        )}
        {decisions.length > 1 && (
          <label>
            Current decision
            <select
              disabled={busy}
              value={decisionKey}
              onChange={(event) => setPicked(event.target.value)}
            >
              {decisions.map((offer) => (
                <option key={offerKey(offer)} value={offerKey(offer)}>
                  {decisionLabel(offer)}
                </option>
              ))}
            </select>
          </label>
        )}
        {decision && (
          <DecisionBody
            key={decisionKey}
            offer={decision}
            formId={formId}
            busy={busy}
            text={draft}
            onChange={(text) =>
              setDrafts((current) => ({ ...current, [offerKey(decision)]: text }))
            }
            onSubmit={() =>
              respond({
                id: decision.id,
                revision: decision.revision,
                kind: "question",
                text: draft,
              })
            }
          />
        )}
        {canShowCard && (
          <CardPreview task={task} answer={pointsAtAnswer ? latest?.trim() : savedAnswer} />
        )}
        {showLatest && (
          <>
            <h3>Latest message</h3>
            <div className="message">
              {task.readOnly ? <AnswerMarkdown text={latest} /> : latest}
            </div>
          </>
        )}
        {!!task.attachments?.length && (
          <AttachmentGallery taskId={task.id} images={task.attachments} />
        )}
        {conversation &&
          !latest &&
          !conversation.attachments?.length &&
          !decisions.length &&
          !review && <p className="muted">No message available for this turn.</p>}
        {interventions.length > 0 && (
          <fieldset className="controls" disabled={busy}>
            <label>
              Message the worker
              <input
                placeholder="Message the worker"
                maxLength={8000}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
              />
            </label>
          </fieldset>
        )}
      </CardFrame>
    </section>
  );
}

function DecisionBody({
  offer,
  formId,
  busy,
  text,
  onChange,
  onSubmit,
}: {
  offer: Offer;
  formId: string;
  busy: boolean;
  text: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
}) {
  return (
    <fieldset className="decision" disabled={busy}>
      {offer.kind === "permission" ? (
        <>
          <h3>Allow {offer.tool}?</h3>
          <pre className="message">{offer.detail}</pre>
        </>
      ) : offer.kind === "plan" ? (
        <>
          <h3 className="decision-label">Review plan</h3>
          <div className="message">
            <AnswerMarkdown text={offer.text} />
          </div>
        </>
      ) : (
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim()) onSubmit();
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
            <div className="hm-foot-group">
              {offer.options.map(({ label: choice }, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat or be empty
                <button type="button" className="hm-cbtn" key={i} onClick={() => onChange(choice)}>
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
              value={text}
              onChange={(event) => onChange(event.target.value)}
            />
          </label>
        </form>
      )}
    </fieldset>
  );
}

function when(at: number) {
  const date = new Date(at);
  const time = clockTime(at);
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

function CardPreview({ task, answer }: { task: TaskSummary; answer?: string }) {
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
    </div>
  );
}

const ENDINGS = {
  done: { label: "Close as done", ask: "Close this task as done?", confirm: "Confirm close" },
  drop: { label: "Drop task", ask: "Drop this task?", confirm: "Confirm drop" },
} as const;

function EndTask({ task, disabled }: { task: TaskSummary; disabled: boolean }) {
  const { busy, send, error } = useRequest();
  const [asked, setAsked] = useState<keyof typeof ENDINGS>();
  const close = useRef<HTMLButtonElement>(null);
  const drop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  if (!asked)
    return (
      <>
        {(["done", "drop"] as const).map((outcome) => (
          <button
            key={outcome}
            ref={outcome === "done" ? close : drop}
            type="button"
            disabled={busy || disabled}
            className={outcome === "done" ? "hm-cbtn" : "hm-cbtn hm-cbtn-danger"}
            onClick={() => {
              setAsked(outcome);
              requestAnimationFrame(() => cancel.current?.focus());
            }}
          >
            {ENDINGS[outcome].label}
          </button>
        ))}
      </>
    );
  const { ask, confirm } = ENDINGS[asked];
  return (
    <>
      <span className="stop-ask">{ask} Its worktree and changes will be kept.</span>
      <button
        ref={cancel}
        type="button"
        className="hm-cbtn"
        disabled={busy || disabled}
        onClick={() => {
          const previous = asked === "done" ? close : drop;
          setAsked(undefined);
          requestAnimationFrame(() => previous.current?.focus());
        }}
      >
        Keep it
      </button>
      <button
        type="button"
        disabled={busy || disabled}
        aria-busy={busy}
        className={asked === "drop" ? "hm-cbtn hm-cbtn-danger" : "hm-cbtn"}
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
