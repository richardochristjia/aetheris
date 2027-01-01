import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { type ParsedQuestions, replyText, shortForm } from "../../shared/forge-questions";
import { AnswerMarkdown } from "../AnswerMarkdown";
import { useFresh } from "./CardStack";
import type { CardDraft } from "./drafts";

const short = (s: string) => (s.length > 48 ? `${s.slice(0, 47).trimEnd()}…` : s);

/** A worker's lettered text questions, one step each, then a review that sends one labelled reply. */
export function QuestionFlow({
  parsed,
  busy,
  name,
  footer,
  draft,
  onDraft,
  onSend,
}: {
  parsed: ParsedQuestions;
  busy: boolean;
  name: string;
  /** Where the Back / Next buttons go: the card's sticky footer. */
  footer: HTMLElement | null;
  draft: CardDraft;
  onDraft(patch: CardDraft): void;
  onSend(text: string): void;
}) {
  const { questions } = parsed;
  const m = questions.length;
  const step = Math.min(draft.step ?? 0, m);
  const setStep = (step: number) => onDraft({ step });
  const answers = questions.map((_, i) => draft.answers?.[i] ?? {});
  const answer = (change: { letter?: string; text?: string }) =>
    onDraft({ answers: { ...draft.answers, [step]: { ...answers[step], ...change } } });
  const answered = (i: number) => Boolean(answers[i]?.letter || answers[i]?.text?.trim());
  const q = questions[step];
  // The review takes the place of the last question: a second ⌘1 or Enter must not send it unread.
  const unread = useFresh(q ? "question" : "review");
  // The card title already shows the first line.
  const intro = parsed.intro.split("\n").slice(1).join("\n").trim();
  const recLetters = q?.options.filter((o) => o.recommended).map((o) => o.letter);

  let nav: ReactNode;
  let main: ReactNode;
  if (q) {
    const open = !q.options.length;
    main = (
      <>
        <div className="hm-step-head">
          <span>
            Question {step + 1} of {m}
          </span>
          <span>{open ? "open question" : "pick one"}</span>
        </div>
        <div className="hm-seg" aria-hidden>
          {questions.map((x, i) => (
            <span key={x.n} className={i < step ? "done" : i === step ? "cur" : undefined} />
          ))}
        </div>
        <h3 className="hm-q-title">{q.title}</h3>
        {q.body && <AnswerMarkdown text={q.body} />}
        {!open && (
          <div className="hm-options" role="radiogroup" aria-label={q.title}>
            {q.options.map((o) => {
              const on = answers[step]?.letter === o.letter;
              return (
                <button
                  key={o.letter}
                  type="button"
                  {...{ role: "radio", "aria-checked": on }}
                  className="hm-option"
                  disabled={busy}
                  onClick={() => answer({ letter: o.letter })}
                >
                  <span className="hm-ltr" aria-hidden>
                    {o.letter}
                  </span>
                  <span className="hm-option-text">
                    <span>
                      <b>{o.label}</b>
                      {o.recommended && <span className="hm-rec">Recommended</span>}
                    </span>
                    {o.what && <span className="hm-option-desc">{o.what}</span>}
                    {on && (o.why || o.impl) && (
                      <span className="hm-why">
                        {o.why && (
                          <span>
                            <i>Why</i>
                            {o.why}
                          </span>
                        )}
                        {o.impl && (
                          <span>
                            <i>Trade-off</i>
                            {o.impl}
                          </span>
                        )}
                      </span>
                    )}
                  </span>
                  <span className="hm-mark-dot" aria-hidden />
                </button>
              );
            })}
          </div>
        )}
        {q.recommendation && (
          <p className="hm-recline">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z" />
            </svg>
            <span>
              <b>
                {name} recommends{recLetters?.length ? ` ${recLetters.join(", ")}` : ""}.
              </b>{" "}
              {q.recommendation}
            </span>
          </p>
        )}
        <input
          className="hm-field"
          aria-label={open ? `Answer to question ${q.n}` : `Something else for question ${q.n}`}
          placeholder={open ? undefined : "Something else…"}
          maxLength={8000}
          disabled={busy}
          value={answers[step]?.text ?? ""}
          onChange={(e) => answer({ text: e.target.value })}
        />
      </>
    );
    nav = (
      <>
        <button
          type="button"
          className="hm-cbtn"
          disabled={busy || step === 0}
          onClick={() => setStep(step - 1)}
        >
          Back
        </button>
        <button
          type="button"
          className="hm-cbtn hm-cbtn-primary"
          disabled={busy || !answered(step)}
          onClick={() => setStep(step + 1)}
        >
          {step === m - 1 ? "Review answers" : "Next"}
        </button>
      </>
    );
  } else {
    const reply = replyText(questions, answers);
    main = (
      <>
        <h3 className="hm-q-title">Check your answers</h3>
        <ol className="hm-review">
          {questions.map((x, i) => {
            const o = x.options.find((p) => p.letter === answers[i]?.letter);
            const text = answers[i]?.text?.trim();
            return (
              <li key={x.n} className="hm-review-row">
                <span className="hm-ltr" aria-hidden>
                  {x.n}
                </span>
                <span className="hm-review-text">
                  <span className="hm-review-q">{short(x.title)}</span>
                  <span>
                    {o ? `${o.letter} · ${o.label}` : ""}
                    {o && text ? ". " : ""}
                    {text}
                    {!o && !text && "No answer"}
                  </span>
                </span>
                <button
                  type="button"
                  className="hm-cbtn hm-cbtn-small"
                  aria-label={`Change answer to question ${x.n}`}
                  disabled={busy}
                  onClick={() => setStep(i)}
                >
                  Change
                </button>
              </li>
            );
          })}
        </ol>
        <p className="hm-review-note">
          Sends as one reply <code className="hm-reply-chip">{shortForm(questions, answers)}</code>
        </p>
        {parsed.outro && <AnswerMarkdown text={parsed.outro} />}
      </>
    );
    nav = (
      <>
        <button type="button" className="hm-cbtn" disabled={busy} onClick={() => setStep(m - 1)}>
          Back
        </button>
        <button
          type="button"
          className="hm-cbtn hm-cbtn-primary"
          disabled={busy || unread || !reply}
          onClick={() => onSend(reply)}
        >
          Send answers
        </button>
      </>
    );
  }

  return (
    <div className="hm-qflow">
      {step === 0 && intro && (
        <div className="hm-card-md">
          <AnswerMarkdown text={intro} />
        </div>
      )}
      {main}
      {footer && createPortal(nav, footer)}
    </div>
  );
}
