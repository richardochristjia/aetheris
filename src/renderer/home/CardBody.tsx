import { type FormEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import type { Answer } from "../../shared/session";
import { AnswerMarkdown } from "../AnswerMarkdown";
import { AttachmentGallery } from "../AttachmentGallery";
import { errorText, overlapFiles } from "../task-labels";
import { Avatar } from "./Avatar";
import { CardFooter, CardFrame } from "./CardFrame";
import { CardThread } from "./CardThread";
import { parseForgeQuestions } from "./forge-questions";
import {
  CREW_NAMES,
  findingsDraft,
  type NewTaskDraft,
  type TaskCard,
  type ThreadEntry,
} from "./model";
import { planTabs } from "./plan-tabs";
import { QuestionFlow } from "./QuestionFlow";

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
  draftFromFindings(draft: NewTaskDraft): void;
}

const PR_MODES = ["pr", "draft-pr"];

export function CardBody({
  card,
  api,
  chat,
}: {
  card: TaskCard;
  api: CardApi;
  /** The Chat thread is open; CardStack owns the toggle in the item header. */
  chat: boolean;
}) {
  const replyId = useId();
  const formId = `${replyId}-form`;
  const [chatView, setChatView] = useState<"Card" | "Chat">("Chat");
  const [chatIntroduced, setChatIntroduced] = useState(false);
  if (chat && !chatIntroduced) setChatIntroduced(true);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<number[]>([]);
  // The tab belongs to one offer stamp: a revised plan opens on Plan again.
  const [picked, setPicked] = useState({ stamp: "", id: "plan" });
  const replyRef = useRef<HTMLInputElement>(null);
  // The question flow portals its Back / Next buttons into the card footer.
  const [flowFoot, setFlowFoot] = useState<HTMLElement | null>(null);
  const name = CREW_NAMES[card.task.crew];
  const conversation = card.task.conversation;
  const readOnlyAnswer = card.kind === "check-in" && card.task.readOnly;
  const shownAnswer =
    card.kind === "check-in" ? (card.saved ? card.task.answer : conversation?.text) : undefined;
  const answerBody = useRef<HTMLDivElement>(null);
  const [hasFindings, setHasFindings] = useState(false);
  useLayoutEffect(() => {
    setHasFindings(Boolean(shownAnswer && answerBody.current?.textContent?.trim()));
  }, [shownAnswer]);
  const typed = text.trim();

  async function run(request: () => Promise<void>, sentText?: string, notify = true) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await request();
      if (notify) api.answered(sentText);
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
    // A saved answer has no live session: Continue starts one with the reply as its first prompt.
    if (card.kind === "check-in" && card.saved) {
      if (typed)
        void run(
          () =>
            window.aetheris.resume({
              taskId: card.task.id,
              generation: card.task.generation,
              text: typed,
            }),
          typed,
        );
    } else void answerText();
  };

  const field = (placeholder?: string, onEnter?: () => void) => (
    <input
      id={replyId}
      ref={replyRef}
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
  const send = (primary = true) => (
    <button
      type="submit"
      className={primary ? "hm-cbtn hm-cbtn-primary" : "hm-cbtn"}
      disabled={busy || !typed}
    >
      {readOnlyAnswer && (
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13" />
        </svg>
      )}
      Send
    </button>
  );

  const flow = (text: string | undefined) => {
    const parsed = text ? parseForgeQuestions(text) : undefined;
    if (!parsed || !offer) return undefined;
    return (
      <QuestionFlow
        key={card.stamp}
        parsed={parsed}
        busy={busy}
        name={name}
        footer={flowFoot}
        onSend={(reply) => void respond({ ...key(offer), kind: "question", text: reply }, reply)}
      />
    );
  };
  const flowNext = <span className="hm-flow-foot" ref={setFlowFoot} />;
  const step = card.kind === "question" ? card.offer.step : undefined;
  let body: ReactNode;
  let leading: ReactNode;
  let next: ReactNode;
  let head: ReactNode = card.word;
  switch (card.kind) {
    case "plan": {
      const tabs = planTabs(card.offer.text);
      const active = tabs.find((t) => t.id === (picked.stamp === card.stamp ? picked.id : "plan"));
      const shown = active ?? tabs[0];
      body = (
        <>
          {tabs.length > 1 && (
            <div className="hm-plan-tabs" role="tablist" aria-label="Plan sections">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className="hm-ptab"
                  id={`${replyId}-${tab.id}`}
                  {...{
                    role: "tab",
                    "aria-selected": tab === shown,
                    "aria-controls": `${replyId}-panel`,
                  }}
                  onClick={() => setPicked({ stamp: card.stamp, id: tab.id })}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}
          <div
            id={`${replyId}-panel`}
            className="hm-plan-body"
            {...(tabs.length > 1
              ? { role: "tabpanel", "aria-labelledby": `${replyId}-${shown?.id}` }
              : {})}
          >
            <AnswerMarkdown text={shown?.body ?? card.offer.text} />
          </div>
          <form className="hm-card-reply" onSubmit={sendReply}>
            {field("Request changes…")}
          </form>
        </>
      );
      leading = (
        <button
          type="button"
          className="hm-cbtn hm-cbtn-danger"
          disabled={busy}
          onClick={() => void respond({ ...key(card.offer), kind: "plan", approve: false })}
        >
          Decline
        </button>
      );
      next = (
        <>
          <button
            type="button"
            className="hm-cbtn"
            disabled={busy}
            onClick={() => {
              if (typed) void answerText();
              else {
                setChatView("Card");
                requestAnimationFrame(() => replyRef.current?.focus());
              }
            }}
          >
            Request changes
          </button>
          <button
            type="button"
            className="hm-cbtn hm-cbtn-primary"
            disabled={busy}
            onClick={() => void respond({ ...key(card.offer), kind: "plan", approve: true })}
          >
            Approve plan
          </button>
        </>
      );
      break;
    }
    case "question": {
      const { options, multiSelect, text: question } = card.offer;
      const labels = [...selected].sort((x, y) => x - y).map((i) => options?.[i]?.label ?? "");
      const chosen = typed || labels.filter(Boolean).join(", ");
      const choose = (index: number) =>
        setSelected(
          multiSelect
            ? selected.includes(index)
              ? selected.filter((i) => i !== index)
              : [...selected, index]
            : [index],
        );
      const submit = (event: FormEvent) => {
        event.preventDefault();
        if (chosen) void respond({ ...key(card.offer), kind: "question", text: chosen }, chosen);
      };
      // The card title already shows the first line.
      const more = question.trim().split("\n").slice(1).join("\n").trim();
      const asked = options?.length ? undefined : flow(question);
      if (asked) {
        body = asked;
        next = flowNext;
        break;
      }
      body = (
        <>
          {more && (
            <div className="hm-card-md">
              <AnswerMarkdown text={more} />
            </div>
          )}
          {options?.length ? (
            <div
              className="hm-options"
              {...{ role: multiSelect ? "group" : "radiogroup", "aria-label": question }}
            >
              {options.map((option, index) => {
                const on = selected.includes(index);
                return (
                  <button
                    // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat or be empty
                    key={index}
                    type="button"
                    {...{ role: multiSelect ? "checkbox" : "radio", "aria-checked": on }}
                    className="hm-option"
                    disabled={busy}
                    onClick={() => choose(index)}
                  >
                    <span className="hm-ltr" aria-hidden>
                      {String.fromCharCode(65 + index)}
                    </span>
                    <span className={multiSelect ? "hm-mark-box" : "hm-mark-dot"} aria-hidden />
                    <span className="hm-option-text">
                      <span>
                        <b>{option.label || `Option ${index + 1}`}</b>
                        {option.recommended && <span className="hm-rec">Recommended</span>}
                      </span>
                      {option.description && (
                        <span className="hm-option-desc">{option.description}</span>
                      )}
                      {on && option.preview && (
                        <span className="hm-option-preview">{option.preview}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          <form id={formId} className="hm-card-reply" onSubmit={submit}>
            {field(options?.length ? "Something else…" : undefined)}
          </form>
        </>
      );
      next = (
        <button
          type="submit"
          form={formId}
          className="hm-cbtn hm-cbtn-primary"
          disabled={busy || !chosen}
        >
          Answer
        </button>
      );
      break;
    }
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
        </>
      );
      leading = (
        <button type="button" className="hm-cbtn hm-cbtn-danger" disabled={busy} onClick={deny}>
          Deny
        </button>
      );
      next = (
        <button
          type="button"
          className="hm-cbtn hm-cbtn-primary"
          disabled={busy}
          onClick={() => void respond({ ...key(card.offer), kind: "permission", allow: true })}
        >
          Allow
        </button>
      );
      break;
    }
    case "check-in": {
      const images = card.saved
        ? card.task.answerHasAttachments
          ? card.task.attachments
          : undefined
        : conversation?.attachments;
      const asked = card.saved || readOnlyAnswer ? undefined : flow(conversation?.text);
      if (asked) {
        body = (
          <>
            {!!images?.length && <AttachmentGallery taskId={card.task.id} images={images} />}
            {asked}
          </>
        );
        next = flowNext;
        break;
      }
      body = (
        <>
          {!!images?.length && <AttachmentGallery taskId={card.task.id} images={images} />}
          {readOnlyAnswer && shownAnswer && (
            <div ref={answerBody}>
              <AnswerMarkdown text={shownAnswer} />
            </div>
          )}
        </>
      );
      next = (
        <form className="hm-card-reply" onSubmit={sendReply}>
          {field(readOnlyAnswer ? "Write a follow-up…" : undefined)}
          {send()}
        </form>
      );
      break;
    }
    case "result": {
      const review = conversation?.review;
      const mode = card.task.workflow?.delivery?.mode;
      head = card.delivery;
      body = (
        <>
          {!!conversation?.attachments?.length && (
            <>
              <AttachmentGallery taskId={card.task.id} images={conversation.attachments} />
              {conversation.text && <AnswerMarkdown text={conversation.text} />}
            </>
          )}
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
        </>
      );
      leading = (
        <button type="button" className="hm-cbtn" onClick={api.dismiss}>
          Close task
        </button>
      );
      next = (
        <>
          {card.reply && (
            <form className="hm-card-reply" onSubmit={sendReply}>
              {field()}
              {send(false)}
            </form>
          )}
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
              {card.delivery === "result" ? "Open task" : "Review changes"}
            </button>
          )}
        </>
      );
    }
  }

  return (
    <article
      className="hm-card"
      data-chat-view={chat ? chatView : undefined}
      aria-busy={busy}
      aria-label={`${card.key} ${card.word}`}
      onFocus={(event) => {
        if (!chat) return;
        if (event.target.closest(".hm-thread")) setChatView("Chat");
        else if (event.target.closest(".hm-frame-body")) setChatView("Card");
      }}
    >
      <CardFrame
        bodyId={`${replyId}-card`}
        header={
          <>
            <div className="hm-card-head">
              <Avatar agent={card.task.crew} size={18} />
              <span>
                <button
                  type="button"
                  className="hm-key"
                  aria-label={`Open ${card.key}`}
                  onClick={api.open}
                >
                  <b>{card.key}</b>
                </button>{" "}
                · {name} · <span className="hm-amber">{head}</span>
                {api.revised && " · revised"}
                {step && step.total > 1 && (
                  <>
                    {" · "}
                    <span className="hm-sr">Question </span>
                    {step.index} of {step.total}
                  </>
                )}
              </span>
            </div>
            {readOnlyAnswer && !api.sent ? (
              <div className="hm-answer-heading">
                <h2 className="hm-card-title">{card.title}</h2>
                <div className="hm-answer-actions">
                  {hasFindings && card.task.findings && (
                    <button
                      type="button"
                      className="hm-cbtn hm-use-findings"
                      disabled={busy}
                      onClick={() => {
                        // biome-ignore lint/performance/useDomNodeTextContent: Copy the displayed line breaks, not concatenated DOM text.
                        const draft = findingsDraft(card.task, answerBody.current?.innerText ?? "");
                        if (draft) api.draftFromFindings(draft);
                      }}
                    >
                      Use findings
                    </button>
                  )}
                  <button
                    type="button"
                    className="hm-cbtn hm-finish-task"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          window.aetheris.closeTask({
                            taskId: card.task.id,
                            generation: card.task.generation,
                            outcome: "done",
                          }),
                        undefined,
                        false,
                      )
                    }
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="m5 12 4 4L19 6" />
                    </svg>
                    Finish task
                  </button>
                </div>
              </div>
            ) : (
              <h2 className="hm-card-title">{card.title}</h2>
            )}
            {chat && (
              <fieldset className="hm-chat-views" aria-label="Card and Chat views">
                {(["Card", "Chat"] as const).map((view) => (
                  <button
                    type="button"
                    key={view}
                    className="hm-cbtn"
                    aria-controls={`${replyId}-${view.toLowerCase()}`}
                    aria-pressed={view === chatView}
                    onClick={() => setChatView(view)}
                  >
                    {view}
                  </button>
                ))}
              </fieldset>
            )}
          </>
        }
        alternateBody={
          chatIntroduced && (
            <CardThread
              id={`${replyId}-chat`}
              card={card}
              thread={api.thread}
              revised={api.revised}
            />
          )
        }
        footer={
          api.sent ? undefined : (
            <CardFooter leading={leading} feedback={error && <p role="alert">{error}</p>}>
              {next}
            </CardFooter>
          )
        }
      >
        {api.sent ? <p role="status">Sent · {name} is working</p> : body}
      </CardFrame>
    </article>
  );
}

const key = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
