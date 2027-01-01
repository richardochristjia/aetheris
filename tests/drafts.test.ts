import assert from "node:assert/strict";
import test from "node:test";
import {
  chatMessage,
  longPaste,
  createSaver,
  draftValues,
  openDrafts,
  pickedWords,
  restore,
  settleWords,
  type Words,
} from "../src/renderer/home/drafts";
import { cardKey } from "../src/shared/session";
import { type DraftWrite, draftWrite, type TaskSummary } from "../src/shared/contracts";

const selection = {
  backend: "pi",
  provider: "offline",
  account: "fixture",
  model: "demo",
} as const;
const turn = { id: 1, ask: "what now", selection, reply: null, failed: false };
const proposal = {
  id: 4,
  repositoryId: "r",
  repository: "payroll",
  brief: "Edited",
  mode: "forge" as const,
  question: "add it",
  hidden: true,
};
const entry = {
  id: "draft:1",
  title: "New task",
  parked: true,
  draft: {
    brief: "Keep this",
    mode: "ordinary" as const,
    repositoryId: undefined,
    // A worker option carries more than the selection identity.
    selection: { ...selection, label: "Fixture" },
    workerPreference: null,
    origin: undefined,
  },
};

test("saved drafts come back, and what does not fit is dropped item by item", () => {
  const key = cardKey("task", "a:1");
  const restored = restore({
    entries: [entry, { id: 2 }],
    proposals: [proposal, "broken"],
    turns: [turn],
    ask: 7,
    [key]: { text: "note", answers: { 1: { letter: "B" } } },
    "card:task:b:1": { picked: "no" },
  });
  assert.equal(restored.entries.length, 1);
  assert.equal(restored.entries[0]?.kind, "draft");
  assert.deepEqual(restored.proposals, [proposal]);
  assert.deepEqual(restored.turns, [
    { ...turn, reply: "The window closed before Xenon answered. Ask again.", failed: true },
  ]);
  assert.deepEqual(restored.ask, { text: "", pastes: [] });
  assert.deepEqual(restored.cards, { [key]: { text: "note", answers: { 1: { letter: "B" } } } });
});

test("the chat draft keeps its pastes, and the older form of typed words alone", () => {
  const ask = { text: "see this", pastes: ["line\nline"] };
  assert.deepEqual(restore({ ask }).ask, ask);
  assert.deepEqual(restore({ ask: "typed" }).ask, { text: "typed", pastes: [] });
  assert.deepEqual(draftValues({ ...restore({}), ask: { text: "", pastes: ["x"] } }), {
    ask: { text: "", pastes: ["x"] },
  });
  assert.equal(chatMessage(ask), "see this\n\nline\nline");
  assert.equal(chatMessage({ text: "  ", pastes: ["  ticket\n"] }), "ticket");
  assert.equal(longPaste("x".repeat(2000)), false);
  assert.equal(longPaste("x".repeat(2001)), true);
  assert.equal(longPaste("\n".repeat(19)), false);
  assert.equal(longPaste("\n".repeat(20)), true);
});

test("only drafts with something to keep are stored", () => {
  const empty = restore({});
  assert.deepEqual(draftValues(empty), {});
  const values = draftValues({
    ...empty,
    entries: [
      { ...entry, kind: "draft", word: "draft", key: "New" },
      { kind: "draft", id: "draft:2", word: "draft", key: "New", title: "New task" },
      { kind: "record", id: "record:t", word: "task", key: "P-1", title: "t", taskId: "t" },
    ],
    cards: { "card:t:a:1": { text: "" }, "card:t:b:1": { step: 2 } },
  });
  assert.deepEqual(Object.keys(values), ["card:t:b:1", "entries"]);
  assert.equal((values.entries as unknown[]).length, 1);
});

test("the saver sends each change in order, skips an equal value and deletes what is gone", () => {
  const writes: DraftWrite[] = [];
  const save = createSaver((write) => writes.push(write), { ask: "old", entries: "broken" });
  save({ ask: "old", proposals: [{ ...proposal, hidden: undefined }] });
  save({ ask: "ol", proposals: [{ ...proposal, hidden: undefined }] });
  save({ ask: "ol" });
  assert.deepEqual(
    writes.map((w) => w.key),
    ["entries", "proposals", "ask", "proposals"],
  );
  assert.deepEqual([writes[0]?.value, writes[2]?.value, writes[3]?.value], [null, "ol", null]);
  // The store refuses `undefined` inside a value.
  for (const write of writes) assert.ok(draftWrite.safeParse(write).success, write.key);
});

test("a card draft is dropped only when its card is no longer open", () => {
  const task = {
    id: "t",
    cards: [{ ref: "stored:1", kind: "reply", hidden: false, at: 1 }],
    conversation: { offers: [{ id: "live", revision: 2 }], reply: { id: "r", revision: 3 } },
  } as unknown as TaskSummary;
  const cards = Object.fromEntries(
    ["stored:1", "live:2", "r:3", "closed:1"].map((ref) => [cardKey("t", ref), { text: ref }]),
  );
  const other = { [cardKey("unknown", "x:1")]: { text: "kept" } };
  assert.deepEqual(Object.keys(openDrafts({ ...cards, ...other }, [task])), [
    "card:t:stored:1",
    "card:t:live:2",
    "card:t:r:3",
    "card:unknown:x:1",
  ]);
  assert.equal(openDrafts(other, [task]), other);
});

const session = { taskId: "t", backend: "claude", sessionId: "s", generation: 1 } as const;
const stored = (ref: string, kind: string) => ({ ref, kind, hidden: false, at: 1 });
// One task, "t": what its snapshot holds.
const summary = (task: object) => ({ id: "t", cards: [], ...task }) as unknown as TaskSummary;
const talking = (view: object, task: object = {}) =>
  summary({ conversation: { session, offers: [], text: "", ...view }, ...task });
const on = (ref: string) => cardKey("t", ref);

test("unsent words go to the reply once the turn is over, before the words already there", () => {
  const words: Words = { cards: { [on("r:1")]: { text: "typed on the card" } }, unsent: {} };
  words.unsent = { t: "typed to the worker", other: "kept" };
  const running = talking({ controls: { interventions: ["steer"], stop: "turn" } });
  assert.equal(settleWords(words, [running]), words);

  const over = talking({ reply: { id: "r", revision: 1 } });
  const moved = settleWords(words, [over]);
  assert.deepEqual(moved.cards, {
    [on("r:1")]: { text: "typed to the worker\ntyped on the card" },
  });
  assert.deepEqual(moved.unsent, { other: "kept" });
  assert.equal(settleWords(moved, [over]), moved);

  // Stop's answer can come after the list: the lines it gives back still go first.
  const late = settleWords({ ...moved, unsent: { ...moved.unsent, t: "cancelled" } }, [over]);
  assert.equal(late.cards[on("r:1")]?.text, "cancelled\ntyped to the worker\ntyped on the card");
});

test("after a failed turn the words go to the card where Continue sends them", () => {
  const words: Words = { cards: {}, unsent: { t: "try again" } };
  const failed = summary({ state: "failed", cards: [stored("end:1", "end")] });
  assert.deepEqual(settleWords(words, [failed]), {
    cards: { [on("end:1")]: { text: "try again" } },
    unsent: {},
  });
  // Cut off with its reply card still open: there is no end card, so that card takes them.
  const cut = summary({
    state: "interrupted",
    cards: [stored("r:1", "reply")],
    saved: { offers: [], reply: { id: "r", revision: 1 }, text: "" },
  });
  assert.deepEqual(Object.keys(settleWords(words, [cut]).cards), [on("r:1")]);
  // A closed task has no card: nothing takes them, and its own drafts go.
  const closed = settleWords({ cards: { [on("r:1")]: { text: "old" } }, unsent: {} }, [
    summary({}),
  ]);
  assert.deepEqual(closed.cards, {});
});

test("a held card's draft moves to the card that replaced it, without its picks", () => {
  const words: Words = {
    cards: { [on("r:1")]: { text: "half a reply", picked: [1], step: 1 } },
    unsent: {},
  };
  // While the unprompted turn runs, the held card is stored but no longer the live reply.
  const running = talking(
    { controls: { interventions: [], stop: "turn" } },
    { cards: [stored("r:1", "reply"), stored("ask:1", "permission")] },
  );
  assert.equal(settleWords(words, [running]), words);
  // A card that closed during the turn waits too: nothing can take its words yet.
  const closed = talking({ controls: { interventions: [], stop: "turn" } });
  assert.equal(settleWords(words, [closed]), words);

  const failed = summary({ cards: [stored("end:1", "end")] });
  const plan = talking({ offers: [{ id: "p", revision: 2, kind: "plan", text: "" }] });
  const question = talking({
    offers: [
      { id: "ask", revision: 1, kind: "permission" },
      { id: "q", revision: 3, kind: "question", text: "" },
    ],
  });
  for (const [task, ref] of [
    [failed, "end:1"],
    [plan, "p:2"],
    [question, "q:3"],
  ] as const)
    assert.deepEqual(settleWords(words, [task]).cards, { [on(ref)]: { text: "half a reply" } });
});

test("picked options send their labels in the worker's order", () => {
  const options = [{ label: "A" }, { label: "B" }, { label: "C" }];
  assert.equal(pickedWords([2, 0, 9], options), "A, C");
  assert.equal(pickedWords(undefined, options), "");
});
