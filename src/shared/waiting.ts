import type { TaskSummary } from "./contracts";
import { cardRef } from "./session";

const offerLabel = {
  permission: "Review permission",
  question: "Answer question",
  plan: "Review plan",
} as const;

/** The open card of a task without a live session that says its turn failed or was cut off. */
export const endCard = (task: TaskSummary) =>
  task.conversation ? undefined : task.cards?.find((card) => card.kind === "end");

/** A reader's answer in the store: its card and its label must agree on it. */
export const hasStoredAnswer = (task: TaskSummary) =>
  Boolean(task.readOnly && (task.answer || task.answerHasAttachments));

/** What a task has open for the user. Decisions count as waiting even when their card is hidden. */
export function openFor(
  task: TaskSummary,
): { label: string; decision: boolean; hidden: boolean } | undefined {
  const live = task.conversation;
  // A Continue on its way still has its old cards in the store: the task is working.
  if (!live && task.state === "starting") return;
  // `task.cards` can hold cards the view no longer shows, so it only says what is hidden.
  const view = live ?? task.saved;
  const found = (label: string, decision: boolean, ref?: string) => ({
    label,
    decision,
    hidden: !!task.cards?.find((card) => card.ref === ref)?.hidden,
  });
  if (live?.review) return found("Review in Lavish", true);
  const offer = view?.offers[0];
  if (offer) return found(offerLabel[offer.kind], true, cardRef(offer));
  const end = endCard(task);
  if (end) {
    if (hasStoredAnswer(task)) return found("Read answer", false, end.ref);
    if (task.state === "failed") return found("See what failed", false, end.ref);
    if (task.state === "interrupted") return found("Continue or drop", false, end.ref);
  }
  if (view?.reply)
    return found(task.readOnly ? "Read answer" : "Read reply", false, cardRef(view.reply));
  if (live?.checkSession || task.state === "awaiting-input") return found("Check session", true);
}

export function waitsOnUser(task: TaskSummary) {
  const open = openFor(task);
  return !!open && (open.decision || !open.hidden);
}

/** What waits on the user: how many tasks, and which cards, so an arrival can be told apart. */
export interface Waiting {
  tasks: number;
  cards: string[];
}

// The cards behind `openFor`'s answer, in its order: an end card and a reply are one arrival.
function cardRefs(task: TaskSummary) {
  const live = task.conversation;
  const view = live ?? task.saved;
  const offers = view?.offers.map(cardRef) ?? [];
  // The review carries its own ref, so one that replaces it counts as new.
  if (live?.review) return [`review:${cardRef(live.review)}`, ...offers];
  if (offers.length) return offers;
  const end = endCard(task);
  if (end && (hasStoredAnswer(task) || task.state === "failed" || task.state === "interrupted"))
    return [end.ref];
  return [view?.reply ? cardRef(view.reply) : "session"];
}

export function waiting(tasks: readonly TaskSummary[]): Waiting {
  const waits = tasks.filter(waitsOnUser);
  return {
    tasks: waits.length,
    cards: waits.flatMap((task) => cardRefs(task).map((ref) => `${task.id}:${ref}`)),
  };
}
