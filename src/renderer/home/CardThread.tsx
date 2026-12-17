import { AnswerMarkdown } from "../AnswerMarkdown";
import { CREW_NAMES, type TaskCard, type ThreadEntry } from "./model";

/** The opt-in Chat thread beside a card: what the worker said when the card appeared, and the user's replies. */
export function CardThread({
  id,
  card,
  thread,
  revised,
}: {
  id: string;
  card: TaskCard;
  thread: readonly ThreadEntry[];
  revised: boolean;
}) {
  const name = CREW_NAMES[card.task.crew];
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: allow keyboard scrolling of the transcript
    <aside className="hm-thread" id={id} aria-label={`Thread with ${name}`} tabIndex={0}>
      <div className="hm-card-head">Thread</div>
      {thread.length === 0 && <p className="hm-notice">Nothing said yet.</p>}
      {thread.map((entry) => (
        <div key={entry.id} className={`hm-msg hm-msg-${entry.who}`}>
          <span className="hm-msg-who">{entry.who === "me" ? "You" : name}</span>
          {entry.who === "worker" && entry.answer ? (
            <AnswerMarkdown text={entry.text} />
          ) : (
            <span className="hm-msg-text">{entry.text}</span>
          )}
        </div>
      ))}
      {revised && <p className="hm-msg-note">card revised</p>}
    </aside>
  );
}
