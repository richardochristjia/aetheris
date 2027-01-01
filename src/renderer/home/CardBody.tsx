import {
  type FormEvent,
  Fragment,
  type ReactNode,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { parseForgeQuestions } from "../../shared/forge-questions";
import type { Answer } from "../../shared/session";
import { AnswerMarkdown } from "../AnswerMarkdown";
import { AttachmentGallery } from "../AttachmentGallery";
import { EndTask } from "../Session";
import { errorText, staleStartNote } from "../task-labels";
import { Avatar } from "./Avatar";
import { CardFooter, CardFrame } from "./CardFrame";
import { CardThread } from "./CardThread";
import { type DraftHandle, pickedWords } from "./drafts";
import {
  CREW_NAMES,
  canReply,
  cardText,
  findingsDraft,
  type NewTaskDraft,
  STOPPED_TEXT,
  type TaskCard,
  type ThreadEntry,
} from "./model";
import { AutoAllowNote, PermissionCall, shown } from "./PermissionCall";
import { PlanView } from "./PlanView";
import { type PlanTabId, planSections } from "./plan-tabs";
import { QuestionFlow } from "./QuestionFlow";
import { ResultView } from "./ResultView";
import { parseReport } from "./result-report";

/** What Home hands a task card's body. Bodies never touch Home's state directly. */
export interface CardApi extends DraftHandle {
  /** An answer went through: the card reads "Sent · X is working" until its next snapshot or 2 s. */
  sent: boolean;
  /** The worker replaced the card's content (a new plan) after the card first appeared. */
  revised: boolean;
  /** This task's Home transcript: worker snapshots and the user's replies, oldest first. */
  thread: readonly ThreadEntry[];
  /** Call after `respond` succeeded; `text` joins the thread. */
  answered(text?: string): void;
  /** Open TaskDetail for this task. */
  open(): void;
  /** Open TaskDetail at its changed files. */
  reviewChanges(): void;
  /** Open Settings at the repositories, where Auto-allow is. */
  autoAllow(): void;
  /** Auto-allow is on for the task's repository. */
  autoAllowed?: boolean;
  draftFromFindings(draft: NewTaskDraft): void;
}

const PR_MODES = ["pr", "draft-pr"];
/** Sent by Continue on an empty field, and shown as its placeholder. */
const CONTINUE = "Continue from where you stopped.";
/** Sent from a saved plan card on an empty field. A plan from before a restart can't be approved. */
const SHOW_PLAN = "Show me the plan again, unchanged, so I can approve it.";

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
  const text = api.draft.text ?? "";
  const setText = (text: string) => api.edit({ text });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const selected = api.draft.picked ?? [];
  // The tab belongs to one offer stamp: a revised plan opens on Overview again.
  const [picked, setPicked] = useState<{ stamp: string; id: PlanTabId }>({
    stamp: "",
    id: "overview",
  });
  const replyRef = useRef<HTMLInputElement>(null);
  // The question flow portals its Back / Next buttons into the card footer.
  const [flowFoot, setFlowFoot] = useState<HTMLElement | null>(null);
  const name = CREW_NAMES[card.task.crew];
  const conversation = card.task.conversation;
  // The words come from the live session, else from the stored cards.
  const view = conversation ?? card.task.saved;
  const canSend = canReply(card.task);
  // A turn after the stored answer failed or was cut off: the card keeps the answer.
  const cause = card.kind === "check-in" ? card.cause : undefined;
  const readOnlyAnswer = card.kind === "check-in" && card.task.readOnly;
  const shownAnswer = card.kind === "check-in" ? cardText(card) : undefined;
  // A stopped turn found nothing to use.
  const stopped = card.kind === "check-in" && cause === undefined && !!view?.stopped;
  const answerBody = useRef<HTMLDivElement>(null);
  const [hasFindings, setHasFindings] = useState(false);
  useLayoutEffect(() => {
    setHasFindings(Boolean(!stopped && shownAnswer && answerBody.current?.textContent?.trim()));
  }, [shownAnswer, stopped]);
  const typed = text.trim();
  const report = useMemo(() => parseReport(view?.text ?? ""), [view?.text]);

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
    return run(async () => {
      await window.aetheris.respond({ session: conversation.session, answer });
      // A revised plan keeps this card mounted: sent words must not travel with its Approve.
      api.edit();
    }, sentText);
  };
  const offer = "offer" in card ? card.offer : card.kind === "failure" ? undefined : card.reply;
  // A saved card has no live session: Continue starts one with the words as its first prompt.
  const say = (words: string) => {
    if (card.saved) {
      const { id: taskId, generation } = card.task;
      return run(async () => {
        await window.aetheris.resume({ taskId, generation, text: words, card: card.ref });
        api.edit();
      }, words);
    }
    return offer && respond({ ...key(offer), kind: "question", text: words }, words);
  };
  const sendReply = (event: FormEvent) => {
    event.preventDefault();
    if (typed) void say(typed);
  };
  const lost = card.saved && card.task.recovery === "missing-reference" && (
    <p>No session was saved, so this task cannot continue.</p>
  );
  const closeAsDone = !card.task.readOnly && (
    <EndTask task={card.task} disabled={busy} only="done" />
  );

  const field = (placeholder?: string, onEnter?: () => void) => (
    <input
      id={replyId}
      ref={replyRef}
      aria-label={`Reply to ${name}`}
      placeholder={placeholder}
      maxLength={card.kind === "permission" ? 2000 : 8000}
      disabled={busy}
      // The record's textarea shares this draft: an input would drop its line breaks.
      value={text.replaceAll("\n", " ")}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && onEnter) {
          event.preventDefault();
          onEnter();
        }
      }}
    />
  );
  const send = (primary = true, form?: string) => (
    <button
      type="submit"
      form={form}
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
    if (!parsed || !canSend) return undefined;
    return (
      <QuestionFlow
        key={card.stamp}
        parsed={parsed}
        busy={busy}
        name={name}
        footer={flowFoot}
        draft={api.draft}
        onDraft={api.edit}
        onSend={(reply) => void say(reply)}
      />
    );
  };
  // The worker's last words, unless the card already shows them as the request itself.
  const last = view?.text.trim();
  const lastMessage = (request: string) =>
    last &&
    last !== request.trim() && (
      <>
        <h3 className="rec-k">Last message</h3>
        <div className="hm-card-md">
          <AnswerMarkdown text={last} />
        </div>
      </>
    );
  const flowNext = <span className="hm-flow-foot" ref={setFlowFoot} />;
  const step = card.kind === "question" ? card.offer.step : undefined;
  let body: ReactNode;
  let leading: ReactNode;
  let next: ReactNode;
  let head: ReactNode = card.word;
  let note: ReactNode;
  switch (card.kind) {
    case "plan": {
      const sections = planSections(card.offer.text);
      body = (
        <>
          <PlanView
            sections={sections}
            id={replyId}
            tab={picked.stamp === card.stamp ? picked.id : "overview"}
            onTab={(id) => setPicked({ stamp: card.stamp, id })}
          />
          {card.saved && (
            <p>Aetheris restarted after this plan was shown. Ask for it again to approve it.</p>
          )}
          {lost}
          {canSend && (
            <form
              id={formId}
              className="hm-card-reply"
              onSubmit={
                card.saved
                  ? (event) => {
                      event.preventDefault();
                      void say(typed || SHOW_PLAN);
                    }
                  : sendReply
              }
            >
              {field(
                card.saved
                  ? "Add a note, or ask for the plan again…"
                  : "Reply, or add a note to your decision…",
              )}
            </form>
          )}
        </>
      );
      if (card.saved) {
        next = canSend && (
          <button type="submit" form={formId} className="hm-cbtn hm-cbtn-primary" disabled={busy}>
            Show the plan again
          </button>
        );
        break;
      }
      const decide = (approve: boolean) =>
        void respond(
          { ...key(card.offer), kind: "plan", approve, ...(typed && { message: typed }) },
          typed || undefined,
        );
      // Keyed by the revision: a revised plan gets new buttons, so focus leaves Approve plan.
      leading = (
        <button
          key={card.stamp}
          type="button"
          className="hm-cbtn hm-cbtn-danger"
          disabled={busy}
          onClick={() => decide(false)}
        >
          Decline
        </button>
      );
      next = (
        <Fragment key={card.stamp}>
          {send(false, formId)}
          <button
            type="button"
            className="hm-cbtn hm-cbtn-primary"
            disabled={busy}
            onClick={() => decide(true)}
          >
            Approve plan
          </button>
        </Fragment>
      );
      break;
    }
    case "question": {
      const { options, multiSelect, text: question } = card.offer;
      const chosen = typed || pickedWords(selected, options);
      const choose = (index: number) =>
        api.edit({
          picked: multiSelect
            ? selected.includes(index)
              ? selected.filter((i) => i !== index)
              : [...selected, index]
            : [index],
        });
      const submit = (event: FormEvent) => {
        event.preventDefault();
        if (chosen) void say(chosen);
      };
      // The card title already shows the first line.
      const more = question.trim().split("\n").slice(1).join("\n").trim();
      const asked = options?.length ? undefined : flow(question);
      if (!canSend) {
        body = (
          <>
            <div className="hm-card-md">
              <AnswerMarkdown text={question} />
            </div>
            {lost}
          </>
        );
        break;
      }
      if (asked) {
        body = (
          <>
            {asked}
            {lastMessage(question)}
          </>
        );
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
          {lastMessage(question)}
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
          <p>Allow {shown(card.offer.tool)}?</p>
          <PermissionCall
            tool={card.offer.tool}
            detail={card.offer.detail}
            worktree={conversation?.worktree}
          />
          {card.messageable && field("Why not? (optional)", deny)}
          {lastMessage("")}
        </>
      );
      leading = (
        <button type="button" className="hm-cbtn hm-cbtn-danger" disabled={busy} onClick={deny}>
          Deny
        </button>
      );
      const allow = (all?: true) =>
        void respond({ ...key(card.offer), kind: "permission", allow: true, ...(all && { all }) });
      next = (
        <>
          <button type="button" className="hm-cbtn" disabled={busy} onClick={() => allow(true)}>
            Allow all for this task
          </button>
          <button
            type="button"
            className="hm-cbtn hm-cbtn-primary"
            disabled={busy}
            onClick={() => allow()}
          >
            Allow
          </button>
        </>
      );
      note = (
        <AutoAllowNote
          repository={card.task.repository}
          on={api.autoAllowed}
          onAutoAllow={api.autoAllow}
        />
      );
      break;
    }
    case "check-in": {
      const images =
        cause === undefined
          ? view?.attachments
          : card.task.answerHasAttachments
            ? card.task.attachments
            : undefined;
      const asked = readOnlyAnswer ? undefined : flow(view?.text);
      leading = closeAsDone;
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
          {cause && cause !== error && <p>{cause}</p>}
          {shownAnswer && (
            <div ref={answerBody}>
              <AnswerMarkdown text={shownAnswer} />
            </div>
          )}
          {stopped && !shownAnswer?.trim() && <p>{STOPPED_TEXT}</p>}
          {lost}
        </>
      );
      next = canSend && (
        <form className="hm-card-reply" onSubmit={sendReply}>
          {field(readOnlyAnswer ? "Write a follow-up…" : undefined)}
          {send()}
        </form>
      );
      break;
    }
    case "failure": {
      const carryOn = (event: FormEvent) => {
        event.preventDefault();
        void say(typed || CONTINUE);
      };
      body = (
        <>
          {/* A task without a stored card takes the refusal as its cause: the alert says it already. */}
          {card.cause !== error && <p>{card.cause}</p>}
          <p>Its worktree and changes are kept.</p>
          {lost}
        </>
      );
      leading = <EndTask task={card.task} disabled={busy} only="drop" />;
      next = canSend && (
        <form className="hm-card-reply" onSubmit={carryOn}>
          {field(CONTINUE)}
          <button type="submit" className="hm-cbtn hm-cbtn-primary" disabled={busy}>
            Continue
          </button>
        </form>
      );
      break;
    }
    case "result": {
      const review = conversation?.review;
      const mode = card.task.workflow?.delivery?.mode;
      // GitHub's answer before the report's; number and link from the same one.
      const pr = card.task.pull ?? report.pr;
      const link = pr?.url;
      head = card.delivery;
      body = (
        <>
          <ResultView
            card={card}
            report={report}
            text={view?.text}
            onReply={(prefill) => {
              setText(prefill);
              setChatView("Card");
              requestAnimationFrame(() => replyRef.current?.focus());
            }}
          />
          {lost}
        </>
      );
      // Close as done sits in next, after the reply row, so tab order matches what you see.
      const close = <div className="hm-foot-group hm-foot-left">{closeAsDone}</div>;
      const open = (
        <button type="button" className="hm-cbtn" onClick={api.open}>
          Open task
        </button>
      );
      next = (
        <>
          {card.reply && (
            <form className="hm-card-reply hm-result-reply" onSubmit={sendReply}>
              {field()}
              {send(false)}
            </form>
          )}
          {close}
          {link ? (
            <>
              {open}
              <button
                type="button"
                className="hm-cbtn hm-cbtn-primary"
                disabled={busy}
                onClick={() =>
                  void run(
                    () => window.aetheris.openLink({ taskId: card.task.id, url: link }),
                    undefined,
                    false,
                  )
                }
              >
                Open pull request{pr?.number ? ` #${pr.number}` : ""} ↗
              </button>
            </>
          ) : mode && PR_MODES.includes(mode) ? (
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
                  : card.imagesOnly
                    ? api.open()
                    : api.reviewChanges()
              }
            >
              {card.imagesOnly ? "Open task" : "Review changes"}
            </button>
          )}
        </>
      );
    }
  }

  const stale = staleStartNote(card.task);
  // A refused Continue can remount the card before it shows its own error.
  const saidBefore = card.kind === "failure" || cause !== undefined;
  const problem =
    error ?? card.task.refusal ?? (card.saved && !saidBefore ? card.task.issue : undefined);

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
                · {name} ·{" "}
                {card.kind === "result" ? (
                  <span className="hm-amber hm-card-label" title={card.delivery}>
                    {head}
                  </span>
                ) : (
                  <span className="hm-amber">{head}</span>
                )}
                {card.kind !== "result" && card.task.merged && ` · merged into ${card.task.merged}`}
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
            <CardFooter
              leading={leading}
              feedback={problem && <p role="alert">{problem}</p>}
              note={note}
            >
              {next}
            </CardFooter>
          )
        }
      >
        {stale && <p className="hm-card-crew">{stale}</p>}
        {api.sent ? <p role="status">Sent · {name} is working</p> : body}
      </CardFrame>
    </article>
  );
}

const key = ({ id, revision }: { id: string; revision: number }) => ({ id, revision });
