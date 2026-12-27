import assert from "node:assert/strict";
import test from "node:test";
import {
  cardKey,
  chatMessage,
  longPaste,
  createSaver,
  draftValues,
  openDrafts,
  pickedWords,
  restore,
} from "../src/renderer/home/drafts";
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

test("picked options send their labels in the worker's order", () => {
  const options = [{ label: "A" }, { label: "B" }, { label: "C" }];
  assert.equal(pickedWords([2, 0, 9], options), "A, C");
  assert.equal(pickedWords(undefined, options), "");
});
