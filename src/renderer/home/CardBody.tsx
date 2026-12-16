import { type FormEvent, type ReactNode, useId, useState } from "react";
import type { Answer } from "../../shared/session";
import { AnswerMarkdown } from "../AnswerMarkdown";
import { errorText, overlapFiles } from "../task-labels";
import { CardThread } from "./CardThread";
import { CREW_NAMES, type TaskCard, type ThreadEntry } from "./model";

/** What Home hands a task card's body. Bodies never touch Home's state directly. */
export interface CardApi {
  /** An answer went through: the card reads "Sent · X is working" until its next snapshot or 2 s. */
  sent: boolean;
  /** The worker replaced the card's content (a new plan) after the card first appeared. */
  revised: boolean;
  /** This task's Home transcript: worker snapshots and the user's replies, oldest first. */
  thread: readonly ThreadEntry[];
  /** Call after `respond` succeeded; `text` joins the thread. */
  answered(text?: string): void;
  /** Close task: the card never returns. */
  dismiss(): void;
  /** Open TaskDetail for this task. */
  open(): void;
}

const PR_MODES = ["pr", "draft-pr"];

export function CardBody({ card, api }: { card: TaskCard; api: CardApi }) {
  const replyId = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [chat, setChat] = useState(false);
  const name = CREW_NAMES[card.task.crew];
  const conversation = card.task.conversation;
  const typed = text.trim();

  async function run(request: () => Promise<void>, sentText?: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await request();
      api.answered(sentText);
    } catch (reason) {
      setError(errorText(reason, "Check the task and try again."));
    } finally {
      setBusy(false);
    }
  }
  const respond = (answer: Answer, sentText?: string) => {
    if (!conversation) return Promise.resolve();
    return run(() => window.aetheris.respond({ session: conversation.session, answer }), sentText);
  };
  const offer = "offer" in card ? card.offer : card.reply;
  const answerText = () =>
    offer && typed ? respond({ ...key(offer), kind: "question", text: typed }, typed) : undefined;
  const sendReply = (event: FormEvent) => {
    event.preventDefault();
    void answerText();
  };

  const field = (placeholder?: string, onEnter?: () => void) => (
    <input
      id={replyId}
      aria-label={`Reply to ${name}`}
      placeholder={placeholder}
      maxLength={card.kind === "permission" ? 2000 : 8000}
      disabled={busy}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && onEnter) {
          event.preventDefault();
          onEnter();
        }
      }}
    />
  );
  const send = (
    <button type="submit" className="hm-cbtn" disabled={busy || !typed}>
      Send
    </button>
  );

  let body: ReactNode;
  let head: ReactNode = card.word;
  switch (card.kind) {
    case "plan":
      body = (
        <>
          <div className="hm-card-text">{card.offer.text}</div>
          <form className="hm-card-reply" onSubmit={sendReply}>
            {field()}
            {send}
          </form>
          <div className="hm-card-actions">
            <button
              type="button"
              className="hm-cbtn hm-cbtn-primary"
              disabled={busy}
              onClick={() => void respond({ ...key(card.offer), kind: "plan", approve: true })}
            >
              Approve plan
            </button>
            <button
              type="button"
              className="hm-cbtn"
              disabled={busy}
              onClick={() =>
                void (typed
                  ? answerText()
                  : respond({ ...key(card.offer), kind: "plan", approve: false }))
              }
            >
              Decline
            </button>
          </div>
        </>
      );
      break;
    case "question":
      body = (
        <>
          <div className="hm-card-text">{card.offer.text}</div>
          {card.offer.options?.length ? (
            <div className="hm-card-actions">
              {card.offer.options.map(({ label: choice }) => (
                <button
                  type="button"
                  className="hm-cbtn"
                  key={choice}
                  disabled={busy}
                  onClick={() => setText(choice)}
                >
                  {choice}
                </button>
              ))}
            </div>
          ) : null}
          <form className="hm-card-reply" onSubmit={sendReply}>
            {field()}
            <button type="submit" className="hm-cbtn hm-cbtn-primary" disabled={busy || !typed}>
              Answer
            </button>
          </form>
        </>
      );
      break;
    case "permission": {
      // The key is omitted when empty: the schema's `message` is min(1).
      const deny = () =>
        void respond({
          ...key(card.offer),
          kind: "permission",
          allow: false,
          ...(typed ? { message: typed } : {}),
        });
      body = (
        <>
          <p>Allow {card.offer.tool}?</p>
          <pre className="hm-card-text">{card.offer.detail}</pre>
          {card.messageable && field("Why not? (optional)", deny)}
          <div className="hm-card-actions">
            <button
              type="button"
              className="hm-cbtn hm-cbtn-primary"
              disabled={busy}
              onClick={() => void respond({ ...key(card.offer), kind: "permission", allow: true })}
            >
              Allow
            </button>
            <button type="button" className="hm-cbtn" disabled={busy} onClick={deny}>
              Deny
            </button>
          </div>
        </>
      );
      break;
    }
    case "check-in":
      body = (
        <>
          {card.task.readOnly && conversation?.text && <AnswerMarkdown text={conversation.text} />}
          <form className="hm-card-reply" onSubmit={sendReply}>
            {card.task.readOnly && <label htmlFor={replyId}>Reply</label>}
            {field()}
            {send}
          </form>
        </>
      );
      break;
    case "result": {
      const review = conversation?.review;
      const mode = card.task.workflow?.delivery?.mode;
      head = card.delivery;
      body = (
        <>
          {card.diff && card.diff.files.length > 0 && (
            <section className="hm-card-section" aria-label="Changed">
              <h3>Changed</h3>
              <ul>
                {card.diff.files.map((file) => (
                  <li key={file.path}>
                    {file.path}{" "}
                    <span className="hm-diff">
                      +{file.added} −{file.removed}
                    </span>
                  </li>
                ))}
                {card.diff.more > 0 && <li>and {card.diff.more} more</li>}
              </ul>
            </section>
          )}
          {card.task.overlaps && (
            <section className="hm-card-section" aria-label="Overlap">
              <h3>Also changed in</h3>
              <ul>
                {card.task.overlaps.map((overlap) => (
                  <li key={overlap.key}>
                    {overlap.key}: {overlapFiles(overlap)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {card.checked.length > 0 && (
            <section className="hm-card-section" aria-label="Checked">
              <h3>Checked</h3>
              <ul>
                {card.checked.map((step) => (
                  <li key={step}>✓ {step}</li>
                ))}
              </ul>
            </section>
          )}
          <div className="hm-card-actions">
            {mode && PR_MODES.includes(mode) ? (
              <button type="button" className="hm-cbtn hm-cbtn-primary" onClick={api.open}>
                Open task ↗
              </button>
            ) : (
              <button
                type="button"
                className="hm-cbtn hm-cbtn-primary"
                disabled={busy}
                onClick={() =>
                  review && conversation
                    ? void run(() =>
                        window.aetheris.openReview({ session: conversation.session, review }),
                      )
                    : api.open()
                }
              >
                Review changes
              </button>
            )}
            <button type="button" className="hm-cbtn hm-cbtn-quiet" onClick={api.dismiss}>
              Close task
            </button>
          </div>
          {card.reply && (
            <form className="hm-card-reply" onSubmit={sendReply}>
              {field()}
              {send}
            </form>
          )}
        </>
      );
    }
  }

  return (
    <div className={chat ? "hm-pair hm-pair-open" : "hm-pair"}>
      <article className="hm-card" aria-busy={busy} aria-label={`${card.key} ${card.word}`}>
        <div className="hm-card-head">
          <b>{card.key}</b> · {name} · <span className="hm-amber">{head}</span>
          {api.revised && " · revised"}
        </div>
        <h2 className="hm-card-title">{card.title}</h2>
        {api.sent ? (
          <p role="status">Sent · {name} is working</p>
        ) : (
          <>
            {body}
            {error && <p role="alert">{error}</p>}
          </>
        )}
        <button
          type="button"
          className="hm-link hm-chat"
          aria-expanded={chat}
          onClick={() => setChat(!chat)}
        >
          Chat
        </button>
      </article>
      {chat && <CardThread card={card} thread={api.thread} revised={api.revised} />}
    </div>
  );
}

const key = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
