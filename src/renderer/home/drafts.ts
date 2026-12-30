// What the user typed and picked but has not sent. Home keeps it, the store holds it between windows.
import { z } from "zod";
import { type DraftWrite, findingsSource, homeAsk, type TaskSummary } from "../../shared/contracts";
import { cardRef, type QuestionOption, selection } from "../../shared/session";
import { endCard } from "../../shared/waiting";
import type { Proposal, StackEntry, Turn } from "./model";

/** The unsent words and picks of one card. `answers` is keyed by question: JSON has no holes. */
const cardDraft = z.object({
  text: z.string().optional(),
  picked: z.array(z.int().nonnegative()).optional(),
  step: z.int().nonnegative().optional(),
  answers: z
    .record(z.string(), z.object({ letter: z.string().optional(), text: z.string().optional() }))
    .optional(),
});
export type CardDraft = z.infer<typeof cardDraft>;

/** One card's draft and how to change it; no argument drops it. */
export interface DraftHandle {
  draft: CardDraft;
  edit(patch?: CardDraft): void;
}

export const cardKey = (taskId: string, ref: string) => `card:${taskId}:${ref}`;

/** The words typed to a running worker and not sent. */
export interface Unsent {
  text: string;
  edit(next: (old: string) => string): void;
}

export const joinLines = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n");

/** The words picked options send, in the worker's order. */
export const pickedWords = (picked: readonly number[] = [], options?: readonly QuestionOption[]) =>
  [...picked]
    .sort((a, b) => a - b)
    .map((i) => options?.[i]?.label)
    .filter(Boolean)
    .join(", ");

// A worker option carries more than a selection: keep the identity, drop the rest.
const worker = z.object(selection.shape);
const mode = z.enum(["ordinary", "forge"]);

const entry = z.object({
  id: z.string(),
  title: z.string(),
  parked: z.boolean().optional(),
  draft: z.object({
    repositoryId: z.string().optional(),
    brief: z.string(),
    mode,
    base: z.string().optional(),
    selection: worker.optional(),
    workerPreference: z.union([worker, z.null(), z.literal("unreadable")]).optional(),
    origin: z
      .object({
        source: findingsSource,
        key: z.string(),
        crew: z.enum(["he", "ne", "ar", "kr", "rn"]),
        trimmed: z.boolean(),
      })
      .optional(),
  }),
});

const proposal = z.object({
  id: z.int(),
  repositoryId: z.string(),
  repository: z.string(),
  brief: z.string(),
  mode,
  question: z.string(),
  hidden: z.boolean().optional(),
});

const turn = z.object({
  id: z.int(),
  ask: z.string(),
  selection: homeAsk.shape.selection,
  scope: z.object({ id: z.string(), name: z.string() }).optional(),
  recovery: z.object({ repositoryId: z.string().optional() }).optional(),
  reply: z.string().nullable(),
  failed: z.boolean(),
  taskId: z.string().optional(),
});

const chatDraft = z.object({ text: z.string(), pastes: z.array(z.string()) });
/** The unsent chat message: the typed words, and long pastes held as chips. */
export type ChatDraft = z.infer<typeof chatDraft>;
export const noMessage: ChatDraft = { text: "", pastes: [] };

/** What Send sends: the typed words, then each paste, a blank line apart. */
export const chatMessage = ({ text, pastes }: ChatDraft) =>
  [text, ...pastes]
    .filter((part) => part.trim())
    .join("\n\n")
    .trim();

/** A paste this long shows as a chip instead of filling the box. */
export const longPaste = (text: string) => text.length > 2000 || text.split("\n").length > 20;

export interface Drafts {
  entries: StackEntry[];
  proposals: Proposal[];
  turns: Turn[];
  ask: ChatDraft;
  /** Keyed by `cardKey`. */
  cards: Record<string, CardDraft>;
}

const LOST_REPLY = "The window closed before Xenon answered. Ask again.";

// One bad item must not drop the others.
function each<T>(schema: z.ZodType<T>, value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export function restore(stored: Record<string, unknown>): Drafts {
  // An older store holds the typed words alone.
  const ask = z
    .union([chatDraft, z.string().transform((text) => ({ text, pastes: [] }))])
    .safeParse(stored.ask);
  return {
    entries: each(entry, stored.entries).map((e) => ({
      ...e,
      kind: "draft",
      word: "draft",
      key: "New",
    })),
    proposals: each(proposal, stored.proposals),
    turns: each(turn, stored.turns).map((t) =>
      t.reply === null ? { ...t, reply: LOST_REPLY, failed: true } : t,
    ),
    ask: ask.success ? ask.data : noMessage,
    cards: Object.fromEntries(
      Object.entries(stored).flatMap(([key, value]) => {
        const parsed = key.startsWith("card:") ? cardDraft.safeParse(value) : undefined;
        return parsed?.success ? [[key, parsed.data]] : [];
      }),
    ),
  };
}

/** The store's keys and values. An absent key means there is nothing to keep. */
export function draftValues({
  entries,
  proposals,
  turns,
  ask,
  cards,
}: Drafts): Record<string, unknown> {
  const briefs = entries.flatMap((e) =>
    e.kind === "draft" && e.draft?.brief.trim()
      ? [{ id: e.id, title: e.title, parked: e.parked, draft: e.draft }]
      : [],
  );
  const held = Object.entries(cards).filter(
    ([, c]) => c.text || c.picked?.length || c.step || Object.keys(c.answers ?? {}).length > 0,
  );
  return {
    ...Object.fromEntries(held),
    ...(briefs.length > 0 && { entries: briefs }),
    ...(proposals.length > 0 && { proposals }),
    ...(turns.length > 0 && { turns }),
    ...((ask.text || ask.pastes.length > 0) && { ask }),
  };
}

// Only a running turn can be stopped.
const turnRuns = (task: TaskSummary) => !!task.conversation?.controls?.stop;

/** Card drafts without those whose card closed; returns `cards` itself when none did. */
export function openDrafts(cards: Drafts["cards"], tasks: readonly TaskSummary[]) {
  const open = new Map(
    // A task whose turn runs keeps them all: the card that takes the words is not there yet.
    tasks
      .filter((task) => !turnRuns(task))
      .map((task) => {
        const { offers = [], reply } = task.conversation ?? {};
        const live = [...offers, ...(reply ? [reply] : [])].map(cardRef);
        return [task.id, new Set([...(task.cards ?? []).map((c) => c.ref), ...live])];
      }),
  );
  const kept = Object.entries(cards).filter(([key]) => {
    const [, taskId = "", ...ref] = key.split(":");
    // A task missing from the list says nothing about its cards.
    return open.get(taskId)?.has(ref.join(":")) ?? true;
  });
  return kept.length === Object.keys(cards).length ? cards : Object.fromEntries(kept);
}

/** What the user typed and has not sent: by card, and to a running worker by task. */
export interface Words {
  cards: Drafts["cards"];
  unsent: Record<string, string>;
}

/** The card that takes words now: where Continue sends them, else the reply, plan or question. */
function nextCard(task: TaskSummary) {
  const end = endCard(task);
  if (end) return end.ref;
  const view = task.conversation ?? task.saved;
  const next = view?.reply ?? view?.offers.find((offer) => offer.kind !== "permission");
  return next && cardRef(next);
}

/**
 * Once a turn is over, moves the words that lost their place to the card that takes them: the
 * unsent line, then the text of a card that closed, then what that card already holds. Picks
 * stay behind, as they count the closed card's options. Returns `words` itself when unchanged.
 */
export function settleWords(words: Words, tasks: readonly TaskSummary[]): Words {
  const kept = openDrafts(words.cards, tasks);
  let cards = kept;
  let { unsent } = words;
  for (const task of tasks) {
    const ref = turnRuns(task) ? undefined : nextCard(task);
    if (!ref) continue;
    const prefix = cardKey(task.id, "");
    const lost = Object.entries(words.cards).flatMap(([key, draft]) =>
      key.startsWith(prefix) && !(key in kept) && draft.text ? [draft.text] : [],
    );
    const { [task.id]: typed, ...rest } = unsent;
    if (!typed?.trim() && lost.length === 0) continue;
    const key = cardKey(task.id, ref);
    cards = {
      ...cards,
      [key]: { ...cards[key], text: joinLines(typed, ...lost, cards[key]?.text) },
    };
    unsent = rest;
  }
  return cards === words.cards && unsent === words.unsent ? words : { cards, unsent };
}

/**
 * Sends each changed value at once and skips one equal to the last sent. No queue and no timer:
 * a value that waits in the renderer dies with the window.
 */
export function createSaver(
  send: (write: DraftWrite) => void,
  stored: Record<string, unknown> = {},
) {
  const sent = new Map(Object.entries(stored).map(([key, v]) => [key, JSON.stringify(v)]));
  return (values: Record<string, unknown>) => {
    for (const key of new Set([...sent.keys(), ...Object.keys(values)])) {
      const json = values[key] === undefined ? undefined : JSON.stringify(values[key]);
      if (json === sent.get(key)) continue;
      if (json === undefined) sent.delete(key);
      else sent.set(key, json);
      // The JSON round trip drops `undefined` properties, which the store's schema refuses.
      send({ key, value: json === undefined ? null : JSON.parse(json) });
    }
  };
}
