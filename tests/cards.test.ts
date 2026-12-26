import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { savedView } from "../src/main/cards";
import { TaskStore } from "../src/main/storage";
import type { Offer } from "../src/shared/session";
import type { CardRecord, SavedView } from "../src/shared/contracts";

function store(t: TestContext) {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-cards-"));
  const opened = new TaskStore(profile);
  t.after(() => {
    opened.close();
    rmSync(profile, { recursive: true, force: true });
  });
  const task = () => {
    const id = randomUUID();
    opened.insert({
      id,
      mode: "ordinary",
      readOnly: false,
      brief: "Brief",
      project: "/work/alpha",
      base: "main",
      worktree: `/w/${id}`,
      backend: "pi",
      provider: "p",
      model: "m",
      account: "a",
      generation: 1,
      sessionRef: null,
      state: "active",
    });
    return id;
  };
  const raw = () => new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  return { cards: opened.cards, task, raw };
}

const question: Offer = {
  kind: "question",
  id: "tool-0",
  revision: 1,
  text: "Which dates?",
  options: [{ label: "All" }],
};
const permission: Offer = {
  kind: "permission",
  id: "edit",
  revision: 1,
  tool: "Edit",
  detail: "notes.txt",
};
const reply = { id: "chat", revision: 1 };
const view = (over: Partial<SavedView> = {}): SavedView => ({ offers: [], text: "", ...over });
const summary = (cards: CardRecord[]) =>
  cards.map((c) => [c.ref, c.kind, c.closedAt === undefined, c.answer]).reverse();

test("sync inserts a card once, closes what left and never reopens a closed one", (t) => {
  const { cards, task } = store(t);
  const id = task();
  const both = view({
    offers: [question, permission],
    text: "Looking.",
  });
  cards.sync(id, 1, both);
  cards.sync(id, 1, both);
  assert.deepEqual(savedView(cards.open().get(id) ?? []), both);
  cards.sync(id, 1, view({ reply, text: "Done." }));
  assert.deepEqual(summary(cards.all(id)), [
    ["tool-0:1", "question", false, undefined],
    ["edit:1", "permission", false, undefined],
    ["chat:1", "reply", true, undefined],
  ]);
  assert.equal(cards.all(id)[1].text, "Edit: notes.txt");
  cards.sync(id, 1, both);
  assert.deepEqual(cards.open().get(id), undefined);
});

test("sync touches neither end cards nor older generations", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ reply, text: "Report" }));
  cards.settle(id, 2, "failed", "Gone");
  cards.close(id);
  cards.sync(id, 1, view({ reply: { id: "later", revision: 1 }, text: "Old" }));
  cards.settle(id, 2, "failed", "Gone again");
  cards.sync(id, 2, view());
  assert.deepEqual(
    cards
      .open()
      .get(id)
      ?.map((c) => c.ref),
    ["later:1"],
  );
});

test("settle closes what the way a run ended leaves no answer for", (t) => {
  const { cards, task } = store(t);
  const open = (id: string) =>
    (cards.open().get(id) ?? []).map((c) => (c.kind === "end" ? c.text : c.ref));
  const asked = () => {
    const id = task();
    cards.sync(id, 1, view({ offers: [question, permission] }));
    return id;
  };

  const stopped = asked();
  cards.settle(stopped, 1, "stopped");
  assert.deepEqual(open(stopped), []);

  const interrupted = asked();
  cards.settle(interrupted, 1, "interrupted");
  assert.deepEqual(open(interrupted), ["tool-0:1"]);

  const alone = task();
  cards.sync(alone, 1, view({ offers: [permission] }));
  cards.settle(alone, 1, "interrupted");
  assert.deepEqual(open(alone), [
    "This turn was cut off when Aetheris stopped. It was waiting for your permission to use Edit.",
  ]);

  const delivered = task();
  cards.sync(delivered, 1, view({ reply, text: "Report" }));
  cards.settle(delivered, 1, "interrupted");
  cards.settle(delivered, 1, "completed");
  assert.deepEqual(open(delivered), ["chat:1"]);

  const ended = asked();
  cards.settle(ended, 1, "completed");
  assert.deepEqual(open(ended), []);

  const active = asked();
  cards.settle(active, 1, "active");
  assert.equal(open(active).length, 2);
});

test("the cause replaces an end card's words under the same ref", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ offers: [question] }));
  cards.settle(id, 1, "failed");
  cards.settle(id, 1, "failed", "The usage limit was reached.");
  const [end, ...rest] = cards.open().get(id) ?? [];
  assert.equal(rest.length, 0);
  assert.deepEqual([end.ref, end.text], ["end:1", "The usage limit was reached."]);
  // A refused Continue ends its own generation: the older card stays, under its own ref.
  cards.settle(id, 2, "failed");
  assert.equal(cards.open().get(id)?.[0].text, "The usage limit was reached.");
  cards.settle(id, 2, "interrupted", "Original worktree unavailable.");
  assert.deepEqual(
    cards
      .open()
      .get(id)
      ?.map((c) => [c.ref, c.text]),
    [["end:1", "Original worktree unavailable."]],
  );
});

test("an answer lands on a just-closed card of its own generation only", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ offers: [permission] }));
  cards.sync(id, 1, view());
  cards.sync(id, 2, view({ offers: [permission] }));
  cards.sync(id, 2, view());
  cards.answer(id, 2, "edit:1", "Allowed");
  cards.answer(id, 2, "edit:1", "Denied");
  assert.deepEqual(
    cards.all(id).map((c) => [c.generation, c.answer]),
    [
      [2, "Allowed"],
      [1, undefined],
    ],
  );
});

test("close puts the answer on the named card, else on the newest open one", (t) => {
  const { cards, task } = store(t);
  for (const [ref, expected] of [
    ["tool-0:1", ["Words", undefined]],
    [undefined, [undefined, "Words"]],
    ["gone:1", [undefined, "Words"]],
  ] as const) {
    const id = task();
    cards.sync(id, 1, view({ offers: [question, permission] }));
    cards.close(id, "Words", ref);
    assert.deepEqual(
      cards
        .all(id)
        .map((c) => c.answer)
        .reverse(),
      expected,
    );
    assert.equal(cards.open().get(id), undefined);
  }
});

test("hide flags open cards only", (t) => {
  const { cards, task, raw } = store(t);
  const id = task();
  cards.sync(id, 1, view({ offers: [question, permission] }));
  cards.sync(id, 1, view({ offers: [question] }));
  cards.hide(
    [
      { taskId: id, ref: "tool-0:1" },
      { taskId: id, ref: "edit:1" },
    ],
    true,
  );
  assert.equal(cards.open().get(id)?.[0].hidden, true);
  const db = raw();
  t.after(() => db.close());
  assert.deepEqual(
    db
      .prepare("SELECT ref, hidden FROM cards ORDER BY rowid")
      .all()
      .map((row) => [row.ref, row.hidden]),
    [
      ["tool-0:1", 1],
      ["edit:1", 0],
    ],
  );
  cards.hide([{ taskId: id, ref: "tool-0:1" }], false);
  assert.equal(cards.open().get(id)?.[0].hidden, false);
});

test("find treats % and _ as words and returns the matching line", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ reply, text: "Intro\nCoverage is 100% now\nsnake_case kept" }));
  cards.answer(id, 1, "chat:1", "Ship it");
  assert.deepEqual(cards.find("100%"), [
    { taskId: id, ref: "chat:1", line: "Coverage is 100% now" },
  ]);
  assert.equal(cards.find("E_CA")[0].line, "snake_case kept");
  assert.equal(cards.find("ship")[0].line, "Ship it");
  assert.deepEqual(cards.find("1_0"), []);
  assert.deepEqual(cards.find("%Intro"), []);
});

test("find ignores case for accented letters too", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ reply, text: "Über careful" }));
  cards.answer(id, 1, "chat:1", "Keep the Ölder dates");
  assert.equal(cards.find("über")[0]?.line, "Über careful");
  assert.equal(cards.find("ÖLDER")[0]?.line, "Keep the Ölder dates");
});

test("a broken row is skipped, and the newest reply is read open or closed", (t) => {
  const { cards, task, raw } = store(t);
  const id = task();
  cards.sync(id, 1, view({ offers: [question] }));
  cards.sync(id, 1, view({ reply, text: "First report" }));
  cards.sync(id, 2, view({ reply: { id: "next", revision: 1 }, text: "Second report" }));
  cards.close(id);
  assert.equal(cards.lastReply(id), "Second report");
  const db = raw();
  t.after(() => db.close());
  db.exec("UPDATE cards SET data = 'not json', closedAt = NULL WHERE ref = 'chat:1'");
  assert.equal(cards.open().get(id), undefined);
  assert.deepEqual(
    cards.all(id).map((c) => c.ref),
    ["next:1", "tool-0:1"],
  );
  cards.saveDiff(id, {
    files: [],
    more: 0,
    added: 0,
    removed: 0,
    git: { ahead: false, dirty: false, pushed: false },
  });
});

test("the draft sweep keeps the drafts of open cards and every other draft", (t) => {
  const { cards, task } = store(t);
  const id = task();
  cards.sync(id, 1, view({ offers: [question, permission] }));
  cards.sync(id, 1, view({ offers: [question] }));
  for (const key of ["entries", `card:${id}:tool-0:1`, `card:${id}:edit:1`, "ask"])
    cards.saveDraft(key, JSON.stringify({ key }));
  cards.saveDraft("ask", null);
  cards.sweepDrafts();
  assert.deepEqual(Object.keys(cards.drafts()).sort(), [`card:${id}:tool-0:1`, "entries"]);
});

test("startup settles the cards of a task a crash left running", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-crash-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const crashed = new TaskStore(profile);
  const id = randomUUID();
  crashed.insert({
    id,
    mode: "ordinary",
    readOnly: false,
    brief: "Brief",
    project: "/work/alpha",
    base: "main",
    worktree: "/w/crash",
    backend: "pi",
    provider: "p",
    model: "m",
    account: "a",
    generation: 1,
    sessionRef: null,
    state: "awaiting-input",
  });
  crashed.cards.sync(id, 1, view({ offers: [permission] }));
  crashed.close();
  const reopened = new TaskStore(profile);
  t.after(() => reopened.close());
  reopened.interruptRunning();
  reopened.interruptRunning();
  assert.deepEqual(
    reopened.cards
      .open()
      .get(id)
      ?.map((c) => c.ref),
    ["end:1"],
  );
});
