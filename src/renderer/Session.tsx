import {
  type FormEvent,
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { type ConversationView, isRunning, type TaskSummary } from "../shared/contracts";
import { type Answer, cardRef, type Intervention, type Offer } from "../shared/session";
import { ActionList } from "./ActionList";
import { AnswerMarkdown } from "./AnswerMarkdown";
import { AttachmentGallery } from "./AttachmentGallery";
import { Avatar } from "./home/Avatar";
import { CardFooter, CardFrame } from "./home/CardFrame";
import { type DraftHandle, joinLines, pickedWords, type Unsent } from "./home/drafts";
import { CREW_NAMES, clockTime } from "./home/model";
import { AutoAllowNote, PermissionCall, shown } from "./home/PermissionCall";
import { endCard, errorText, openFor } from "./task-labels";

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
      return `Allow ${shown(offer.tool)}?`;
    case "plan":
      return "Review plan";
    case "question":
      return offer.text.split("\n", 1)[0] || "Reply to worker";
  }
}

export function Session({
  task,
  onShowCard,
  draftOf,
  unsent,
  autoAllowed,
  onAutoAllow,
  header,
  notices,
}: {
  task: TaskSummary;
  onShowCard?: () => void;
  draftOf: (ref: string) => DraftHandle;
  unsent: Unsent;
  autoAllowed?: boolean;
  onAutoAllow: () => void;
  header: ReactNode;
  notices: ReactNode;
}) {
  const conversation = task.conversation;
  const formId = useId();
  const [resumeDraft, setResumeDraft] = useState("");
  const [picked, setPicked] = useState<string>();
  const [notice, setNotice] = useState("");
  const [chosen, setChosen] = useState<Intervention>();
  const [whole, setWhole] = useState(false);
  const ended = task.state === "completed" || task.state === "stopped";
  const pointsAtAnswer = !!onShowCard && task.readOnly && !!conversation?.reply;
  const canShowCard = !!onShowCard && (!conversation || !task.readOnly || pointsAtAnswer);
  const savedAnswer = !conversation && task.readOnly ? task.answer : undefined;
  const savedImages = !conversation && task.readOnly && task.answerHasAttachments;
  // With a saved view the card on Home takes the reply.
  const canResume = !conversation && !task.saved && task.recovery === "try-resume";
  // A finished task with an open card can still be closed.
  const canEnd = conversation
    ? !!conversation.controls || pointsAtAnswer
    : !ended || !!task.cards?.length;
  const decisions = [...(conversation?.offers ?? [])];
  if (conversation?.reply && !pointsAtAnswer) {
    decisions.push({ ...conversation.reply, kind: "question", text: "" });
  }
  const decision = decisions.find((offer) => offerKey(offer) === picked) ?? decisions[0];
  const decisionKey = decision ? offerKey(decision) : undefined;
  // Held, so an arrival never changes the decision on show.
  if (picked !== decisionKey) setPicked(decisionKey);
  const { send, busy, error } = useRequest(decisionKey);
  const held = decision && draftOf(cardRef(decision));
  // Options picked on the card read here as the words they would send.
  const options = decision?.kind === "question" ? decision.options : undefined;
  const draft = held?.draft.text || pickedWords(held?.draft.picked, options);
  // The same card draft as Home's failure card, when there is one.
  const end = endCard(task);
  const ending = end && draftOf(end.ref);
  const resumeText = ending ? (ending.draft.text ?? "") : resumeDraft;
  const note = draft.trim();
  const interventions = conversation?.controls?.interventions ?? [];
  const action = chosen && interventions.includes(chosen) ? chosen : interventions.at(-1);
  const stop = conversation?.controls?.stop;
  const waiting = conversation?.lines;
  // Its own: a line that hangs must not take Stop with it.
  const stopping = useRequest();
  const message = unsent.text;
  const messageBox = useRef<HTMLInputElement>(null);
  const refocus = useRef(false);
  // The box is disabled while a line goes out, so Home moves the focus to the card: take it back.
  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    if (document.activeElement?.matches(".hm-stack-card, body")) messageBox.current?.focus();
  }, [busy]);
  // A permission has no composer: a row of Stop's own would push the command out of view.
  const besideNote = !action && decision?.kind === "permission";
  const review = conversation?.review;
  const latest = conversation?.text;
  const showLatest =
    latest &&
    !pointsAtAnswer &&
    !conversation?.offers.some((offer) => offer.kind !== "permission" && offer.text === latest);

  function respond(answer: Answer) {
    if (conversation)
      return send(async () => {
        await window.aetheris.respond({ session: conversation.session, answer });
        held?.edit();
      }, decisionKey);
  }

  function decide({ id, revision }: Offer, approve: boolean) {
    return respond({ id, revision, kind: "plan", approve, ...(note && { message: note }) });
  }

  async function intervene(action: Intervention, session: ConversationView["session"]) {
    setNotice("");
    // Out of the box before it goes: a turn that ends meanwhile must not move a sent line on.
    unsent.edit(() => "");
    refocus.current = true;
    const sent = await send(async () => {
      await window.aetheris.control({ session, action, text: message });
    });
    if (sent) setNotice(action === "steer" ? "Direction sent." : "Follow-up queued.");
    else unsent.edit((now) => joinLines(message, now));
  }

  function stopTurn(session: ConversationView["session"]) {
    setNotice("");
    return stopping.send(async () => {
      const cancelled = await window.aetheris.control({ session, action: "stop" });
      if (cancelled.length) unsent.edit((now) => joinLines(...cancelled, now));
    });
  }

  const stopButton = conversation && stop && (
    <button
      type="button"
      className="hm-cbtn hm-cbtn-small hm-cbtn-danger"
      data-unnumbered
      disabled={stopping.busy}
      onClick={() => stopTurn(conversation.session)}
    >
      {stop === "turn" ? "Stop" : "Stop session"}
    </button>
  );

  function allow({ id, revision }: Offer, all?: true) {
    return respond({ id, revision, kind: "permission", allow: true, ...(all && { all }) });
  }

  return (
    <section className="hm-frame-form" aria-label="Session" aria-busy={busy}>
      <CardFrame
        header={header}
        footer={
          <CardFooter
            above={
              conversation &&
              !besideNote &&
              (action || stop || waiting) && (
                <>
                  <div className="rec-typing">
                    {action && (
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void intervene(action, conversation.session);
                        }}
                      >
                        <fieldset className="controls rec-composer" disabled={busy}>
                          {interventions.length > 1 && (
                            <fieldset className="rec-switch" aria-label="When to deliver">
                              {interventions.map((name) => (
                                <button
                                  key={name}
                                  type="button"
                                  aria-pressed={name === action}
                                  onClick={() => setChosen(name)}
                                >
                                  {name === "steer" ? "Steer now" : "Queue follow-up"}
                                </button>
                              ))}
                            </fieldset>
                          )}
                          <label>
                            Message the worker
                            <input
                              ref={messageBox}
                              className="rec-field"
                              placeholder="Message the worker"
                              maxLength={8000}
                              // An input would drop the line breaks of lines that came back.
                              value={message.replaceAll("\n", " ")}
                              onChange={(event) => {
                                const { value } = event.target;
                                unsent.edit(() => value);
                              }}
                            />
                          </label>
                          <button
                            type="submit"
                            className="rec-send"
                            aria-label={`Send to ${CREW_NAMES[task.crew]}`}
                            title={`Send to ${CREW_NAMES[task.crew]}`}
                            disabled={!message.trim()}
                          >
                            <svg
                              width="14"
                              height="14"
                              viewBox="0 0 24 24"
                              fill="none"
                              aria-hidden="true"
                            >
                              <path
                                d="M12 19V5M5 12l7-7 7 7"
                                stroke="currentColor"
                                strokeWidth="2.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </button>
                        </fieldset>
                      </form>
                    )}
                    {stopButton}
                  </div>
                  {waiting && (
                    <ul className="rec-waiting" aria-label="Waiting lines">
                      {waiting.map((line, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: the same line can wait twice
                        <li key={i}>
                          <span title={line}>{line}</span>
                          <span className="muted">Waiting</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )
            }
            leading={
              (canEnd || decision?.kind === "permission" || decision?.kind === "plan") && (
                <>
                  {canEnd && <EndTask key={decisionKey} task={task} disabled={busy} />}
                  {decision?.kind === "permission" && (
                    <button
                      key={`deny:${decisionKey}`}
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
                  {decision?.kind === "plan" && (
                    <button
                      key={`decline:${decisionKey}`}
                      type="button"
                      className="hm-cbtn hm-cbtn-danger"
                      disabled={busy}
                      onClick={() => decide(decision, false)}
                    >
                      Decline
                    </button>
                  )}
                </>
              )
            }
            feedback={
              stopping.error ||
              error ||
              (task.refusal && <p role="alert">{task.refusal}</p>) ||
              (notice && <p role="status">{notice}</p>)
            }
            note={
              decision?.kind === "permission" && (
                <div className="rec-note">
                  <AutoAllowNote
                    repository={task.repository}
                    on={autoAllowed}
                    onAutoAllow={onAutoAllow}
                  />
                  {besideNote && stopButton}
                </div>
              )
            }
          >
            {canShowCard && (
              <button
                type="button"
                className={!decision && !canResume ? "hm-cbtn hm-cbtn-primary" : "hm-cbtn"}
                // Beside a decision the numbers are the card's: this would shift Allow all or Send.
                data-unnumbered={!!decision || canResume || undefined}
                onClick={onShowCard}
              >
                Show the card
              </button>
            )}
            {conversation && review && (
              <button
                type="button"
                className={decision || canShowCard ? "hm-cbtn" : "hm-cbtn hm-cbtn-primary"}
                data-unnumbered={!!decision || undefined}
                disabled={busy}
                onClick={() =>
                  send(() => window.aetheris.openReview({ session: conversation.session, review }))
                }
              >
                Open Lavish review ↗
              </button>
            )}
            {/* A new decision gets new buttons, so focus never stays on Allow or Approve plan. */}
            {decision && (
              <Fragment key={decisionKey}>
                {decision.kind === "permission" ? (
                  <>
                    <button
                      type="button"
                      className="hm-cbtn"
                      disabled={busy}
                      onClick={() => allow(decision, true)}
                    >
                      Allow all for this task
                    </button>
                    <button
                      type="button"
                      className="hm-cbtn hm-cbtn-primary"
                      disabled={busy}
                      onClick={() => allow(decision)}
                    >
                      Allow
                    </button>
                  </>
                ) : decision.kind === "plan" ? (
                  <>
                    <button
                      type="submit"
                      form={formId}
                      className="hm-cbtn"
                      disabled={busy || !note}
                    >
                      Send
                    </button>
                    <button
                      type="button"
                      className="hm-cbtn hm-cbtn-primary"
                      disabled={busy}
                      onClick={() => decide(decision, true)}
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
                )}
              </Fragment>
            )}
          </CardFooter>
        }
      >
        {notices}
        {!conversation && !task.saved && !savedAnswer && !savedImages && (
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
            className="rec-resume"
            onSubmit={(event) => {
              event.preventDefault();
              void send(async () => {
                await window.aetheris.resume({
                  taskId: task.id,
                  generation: task.generation,
                  text: resumeText.trim(),
                  card: end?.ref,
                });
                ending?.edit();
              });
            }}
          >
            <p>
              Continue reconnects to the same worker and worktree. Earlier prompts and approvals are
              not resent.
            </p>
            <div className="rec-composer">
              <label>
                Reply to continue
                <input
                  className="rec-field"
                  required
                  maxLength={8000}
                  placeholder="Reply to continue…"
                  disabled={busy}
                  // The words that moved here can be several lines.
                  value={resumeText.replaceAll("\n", " ")}
                  onChange={(event) =>
                    ending
                      ? ending.edit({ text: event.target.value })
                      : setResumeDraft(event.target.value)
                  }
                />
              </label>
              <button
                type="submit"
                className="hm-cbtn hm-cbtn-small hm-cbtn-primary rec-continue"
                disabled={busy || !resumeText.trim()}
              >
                Continue
              </button>
            </div>
          </form>
        )}
        {conversation && isRunning(task.state) && !openFor(task) && <LiveStrip task={task} />}
        {decisions.length > 1 && (
          <fieldset aria-label="Current decision" className="rec-chips">
            {decisions.map((offer) => (
              <button
                key={offerKey(offer)}
                type="button"
                className="rec-chip"
                aria-pressed={offerKey(offer) === decisionKey}
                disabled={busy}
                onClick={() => setPicked(offerKey(offer))}
              >
                {decisionLabel(offer)}
              </button>
            ))}
          </fieldset>
        )}
        {decision && (
          <DecisionBody
            key={decisionKey}
            offer={decision}
            worktree={conversation?.worktree}
            formId={formId}
            busy={busy}
            text={draft}
            onChange={(text) => held?.edit({ text, picked: undefined })}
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
        {(canShowCard || savedAnswer) && (
          <CardPreview task={task} answer={pointsAtAnswer ? latest?.trim() : savedAnswer} />
        )}
        {showLatest && (
          <>
            <h3 className="rec-k">Latest message</h3>
            <div className="rec-said">
              <Avatar agent={task.crew} size={22} />
              <div className="message" data-folded={folds(latest) && !whole ? "" : undefined}>
                <AnswerMarkdown text={latest} />
              </div>
            </div>
            {folds(latest) && (
              <button
                type="button"
                className="hm-cbtn hm-cbtn-small hm-cbtn-ghost rec-unfold"
                onClick={() => setWhole(!whole)}
              >
                {whole ? "Show less" : "Show the whole message"}
              </button>
            )}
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
        <ActionList key={task.id} task={task} />
      </CardFrame>
    </section>
  );
}

const phaseNames = { forge: "Forge", "approve-plan": "Approve plan", "ship-plan": "Ship plan" };
const folds = (text: string) => text.split("\n").length > 12 || text.length > 1200;

function LiveStrip({ task }: { task: TaskSummary }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const steps = task.workflow?.steps ?? [];
  const phase = task.workflow?.phase;
  const where = [
    phase && phase !== "ordinary" ? phaseNames[phase] : undefined,
    steps.find((s) => s.status === "incomplete")?.name,
  ].filter(Boolean);
  const helpers = task.workflow?.helpers.filter((h) => h.state === "running").length ?? 0;
  const minutes =
    task.createdAt === undefined ? 0 : Math.max(0, Math.floor((now - task.createdAt) / 60_000));
  return (
    <p className="rec-live">
      <i className="rec-dot" data-state="running" aria-hidden="true" />
      <span>
        <b>{where.join(" · ") || "Working"}</b>
        {helpers > 0 && (
          <span className="muted">
            {" "}
            · {helpers} {helpers === 1 ? "helper" : "helpers"} running
          </span>
        )}
      </span>
      {task.createdAt !== undefined && <span className="rec-time">{minutes} min</span>}
    </p>
  );
}

function DecisionBody({
  offer,
  worktree,
  formId,
  busy,
  text,
  onChange,
  onSubmit,
}: {
  offer: Offer;
  worktree?: string;
  formId: string;
  busy: boolean;
  text: string;
  onChange: (text: string) => void;
  onSubmit: () => void;
}) {
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (text.trim()) onSubmit();
  };
  const reply = (label: string) => (
    <label>
      {label}
      <textarea
        required
        rows={3}
        maxLength={8000}
        value={text}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
  return (
    <fieldset className="decision" disabled={busy}>
      {offer.kind === "permission" ? (
        <>
          <h3>Allow {shown(offer.tool)}?</h3>
          <PermissionCall tool={offer.tool} detail={offer.detail} worktree={worktree} />
        </>
      ) : offer.kind === "plan" ? (
        <>
          <h3 className="decision-label">Review plan</h3>
          <div className="message">
            <AnswerMarkdown text={offer.text} />
          </div>
          <form id={formId} onSubmit={submit}>
            {reply("Reply to worker")}
          </form>
        </>
      ) : (
        <form id={formId} onSubmit={submit}>
          {offer.text && <h3 className="rec-ask-title">{offer.text}</h3>}
          {offer.multiSelect && <p className="muted">Separate multiple answers with commas.</p>}
          {offer.options?.length ? (
            <div className="rec-opts">
              {offer.options.map(({ label: choice, description, recommended }, i) => {
                const picked = text.split(/,\s*/).includes(choice);
                return (
                  <button
                    type="button"
                    className="rec-opt"
                    // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat or be empty
                    key={i}
                    aria-pressed={picked}
                    onClick={() =>
                      onChange(
                        offer.multiSelect
                          ? (picked
                              ? text.split(/,\s*/).filter((x) => x && x !== choice)
                              : [...text.split(/,\s*/).filter(Boolean), choice]
                            ).join(", ")
                          : choice,
                      )
                    }
                  >
                    <span className="rec-ltr" aria-hidden="true">
                      {String.fromCharCode(65 + i)}
                    </span>
                    <span className="rec-opt-text">
                      <span>
                        <b>{choice}</b>
                        {recommended && <span className="rec-rec">Recommended</span>}
                      </span>
                      {description && <span className="rec-sub">{description}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {reply(offer.text ? "Your answer" : "Reply to worker")}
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

export function EndTask({
  task,
  disabled,
  only,
}: {
  task: TaskSummary;
  disabled: boolean;
  only?: keyof typeof ENDINGS;
}) {
  const { busy, send, error } = useRequest();
  const [asked, setAsked] = useState<keyof typeof ENDINGS>();
  const close = useRef<HTMLButtonElement>(null);
  const drop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  if (!asked)
    return (
      <>
        {(only ? [only] : (["done", "drop"] as const)).map((outcome) => (
          <button
            key={outcome}
            ref={outcome === "done" ? close : drop}
            type="button"
            // ⌘1 to ⌘4 skip these: a second quick press would confirm the drop.
            data-unnumbered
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
        data-unnumbered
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
        data-unnumbered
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
