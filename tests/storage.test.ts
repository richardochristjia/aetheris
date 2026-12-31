import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Task, TaskStore } from "../src/main/storage";

test("a deleted draft leaves no words in the store file", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-store-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  const key = `sk-${"a1".repeat(10)}`;
  const onDisk = () => readFileSync(join(profile, "tasks", "state.sqlite")).includes(key);
  // As typed: one save for each change, and long enough to spill over one database page.
  for (let i = 1; i <= 200; i++)
    store.cards.saveDraft("ask", JSON.stringify(`Use ${key} ${"for this ".repeat(i * 5)}`));
  assert.ok(onDisk());
  store.cards.saveDraft("ask", null);
  store.close();
  assert.ok(!onDisk());
});

test("a task is durable, generation-checked and projected without resume handles", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-store-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  const task: Task = {
    id: randomUUID(),
    mode: "ordinary",
    readOnly: true,
    brief: "Review notes",
    project: "/project",
    base: "main",
    worktree: "/worktree",
    backend: "pi",
    provider: "example",
    model: "example",
    account: "opaque",
    generation: 1,
    sessionRef: "/private/session",
    state: "active",
  };
  store.insert(task);
  assert.throws(() => store.insert({ ...task, id: randomUUID() }), /UNIQUE/);
  assert.throws(() => store.update(task.id, 2, { state: "completed" }), /Stale/);
  const tasks = store.list();
  assert.equal(typeof tasks[0].createdAt, "number");
  assert.deepEqual(
    tasks.map(({ createdAt, ...rest }) => rest),
    [
      {
        id: task.id,
        projectName: "project",
        key: "PRO-1",
        repository: "project",
        crew: "he",
        modelLabel: "example",
        mode: "ordinary",
        readOnly: true,
        brief: task.brief,
        backend: "pi",
        generation: 1,
        state: "active",
      },
    ],
  );
  store.update(task.id, 1, { generation: 2, sessionRef: null });
  store.close();
  const reopened = new TaskStore(profile);
  t.after(() => reopened.close());
  assert.equal(statSync(join(profile, "tasks", "state.sqlite")).mode & 0o777, 0o600);
  assert.deepEqual(reopened.get(task.id), { ...task, generation: 2, sessionRef: null });
  assert.throws(() => reopened.update(task.id, 1, { state: "completed" }), /Stale/);
  reopened.insert({ ...task, id: randomUUID(), worktree: "/another", state: "completed" });
  reopened.interruptRunning();
  assert.deepEqual(
    reopened.list().map((t) => t.state),
    ["completed", "interrupted"],
  );
});

function record(project: string, worktree: string): Task {
  return {
    id: randomUUID(),
    mode: "ordinary",
    readOnly: false,
    brief: "Brief",
    project,
    base: "main",
    worktree,
    backend: "pi",
    provider: "example",
    model: "example",
    account: "opaque",
    generation: 1,
    sessionRef: null,
    state: "completed",
  };
}

// Every older store is built from the latest one.
const beforeDelivery =
  "ALTER TABLE tasks DROP COLUMN tip; ALTER TABLE tasks DROP COLUMN mergedAt; ALTER TABLE tasks DROP COLUMN worktreeState; ALTER TABLE tasks DROP COLUMN kept; ";
// Undoes versions 10 to 12.
const beforeCards =
  beforeDelivery +
  "DROP TABLE cards; DROP TABLE drafts; ALTER TABLE tasks DROP COLUMN endedAt; ALTER TABLE tasks DROP COLUMN target; ALTER TABLE tasks DROP COLUMN startedFrom; ALTER TABLE repositories DROP COLUMN branch; ";

// TaskStore always migrates to the latest schema, so older stores are built by hand.
function oldStore(profile: string, version: number, projects: string[] = []) {
  mkdirSync(join(profile, "tasks"), { recursive: true });
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, brief TEXT NOT NULL, project TEXT NOT NULL,
      base TEXT NOT NULL, worktree TEXT UNIQUE NOT NULL, backend TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, account TEXT NOT NULL,
      generation INTEGER NOT NULL, sessionRef TEXT, state TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'ordinary', baseline TEXT, workflow TEXT
    ) STRICT;
    PRAGMA user_version = ${version};
  `);
  for (const [index, project] of projects.entries())
    db.prepare(
      "INSERT INTO tasks (id, brief, project, base, worktree, backend, provider, model, account, generation, state) VALUES (?, 'b', ?, 'main', ?, 'pi', 'p', 'm', 'a', 1, 'completed')",
    ).run(randomUUID(), project, `/w${index}`);
  db.close();
}

test("a v3 store with two folders named api upgrades to v4 with distinct keys", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v3-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  oldStore(profile, 3, ["/work/billing/api", "/work/web/api", "/work/web/api", "/gone/solo"]);
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const repositories = store.repositories();
  assert.ok(repositories.every((r) => r.actionPermissionMode === "ask"));
  assert.deepEqual(
    repositories.map(({ name, prefix, tasks }) => ({ name, prefix, tasks })),
    [
      { name: "billing/api", prefix: "API", tasks: 1 },
      { name: "web/api", prefix: "APA", tasks: 2 },
      { name: "solo", prefix: "SOL", tasks: 1 },
    ],
  );
  assert.deepEqual(
    store
      .list()
      .map((task) => [task.key, task.crew])
      .reverse(),
    [
      ["API-1", "he"],
      ["APA-1", "ne"],
      ["APA-2", "ar"],
      ["SOL-1", "kr"],
    ],
  );
  // The backfilled counters must carry on after the upgrade.
  store.insert(record("/work/web/api", "/w/9"));
  store.insert(record("/work/new", "/w/10"));
  assert.deepEqual(
    store
      .list()
      .slice(0, 2)
      .map((task) => [task.key, task.crew]),
    [
      ["NEW-1", "he"],
      ["APA-3", "rn"],
    ],
  );
});

test("v4 tasks default to writable on upgrade", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v4-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  original.insert(record("/repo", "/w1"));
  original.insert({ ...record("/repo", "/w2"), mode: "forge" });
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(
    `${beforeCards}DROP TABLE attachments; ALTER TABLE tasks DROP COLUMN originTaskId; ALTER TABLE tasks DROP COLUMN answerAttachmentId; ALTER TABLE tasks DROP COLUMN readOnly; ALTER TABLE tasks DROP COLUMN answer; ALTER TABLE tasks DROP COLUMN createdAt; ALTER TABLE tasks DROP COLUMN answeredAt; PRAGMA user_version = 4`,
  );
  const upgraded = new TaskStore(profile);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
  assert.deepEqual(
    db
      .prepare("SELECT readOnly FROM tasks")
      .all()
      .map((row) => row.readOnly),
    [0, 0],
  );
  for (const task of upgraded.list()) {
    assert.equal(task.readOnly, false);
    assert.equal(upgraded.get(task.id)?.readOnly, false);
  }
});

test("a v5 store upgrades to v12 with tasks intact and saves one answer", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v5-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const row = record("/repo", "/w1");
  original.insert(row);
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(
    `${beforeCards}DROP TABLE attachments; ALTER TABLE tasks DROP COLUMN originTaskId; ALTER TABLE tasks DROP COLUMN answerAttachmentId; ALTER TABLE tasks DROP COLUMN answer; ALTER TABLE tasks DROP COLUMN createdAt; ALTER TABLE tasks DROP COLUMN answeredAt; PRAGMA user_version = 5`,
  );
  const upgraded = new TaskStore(profile);
  t.after(() => upgraded.close());
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
  assert.equal(upgraded.list().length, 1);
  assert.equal(upgraded.list()[0].answer, undefined);
  // A task made before v7 has no start time; nothing invents one.
  assert.equal(upgraded.list()[0].createdAt, undefined);
  upgraded.saveAnswer(row.id, 1, "Final text");
  upgraded.saveAnswer(row.id, 2, "Stale generation");
  assert.equal(upgraded.list()[0].answer, "Final text");
  assert.equal(typeof upgraded.list()[0].answeredAt, "number");
});

test("a v6 store keeps its saved answer without inventing timestamps", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v6-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const row = record("/repo", "/w1");
  original.insert(row);
  original.saveAnswer(row.id, 1, "Saved before upgrade");
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(
    `${beforeCards}DROP TABLE attachments; ALTER TABLE tasks DROP COLUMN originTaskId; ALTER TABLE tasks DROP COLUMN answerAttachmentId; ALTER TABLE tasks DROP COLUMN createdAt; ALTER TABLE tasks DROP COLUMN answeredAt; PRAGMA user_version = 6`,
  );
  const upgraded = new TaskStore(profile);
  t.after(() => upgraded.close());
  const [task] = upgraded.list();
  assert.equal(task.answer, "Saved before upgrade");
  assert.equal(task.createdAt, undefined);
  assert.equal(task.answeredAt, undefined);
});

test("a new task records when it was created", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v7-new-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const before = Date.now();
  store.insert(record("/repo", "/w1"));
  const [task] = store.list();
  assert.ok(task.createdAt !== undefined && task.createdAt >= before);
  assert.equal(task.answeredAt, undefined);
});

test("a store from a newer version is rejected untouched", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-version-future-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  oldStore(profile, 13);
  const path = join(profile, "tasks", "state.sqlite");
  const before = readFileSync(path);
  assert.throws(() => new TaskStore(profile), /newer version/);
  assert.deepEqual(readFileSync(path), before);
});

test("insert numbers per repository, rotates the crew and burns nothing on failure", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-keys-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const first = record("/work/alpha", "/w/0");
  store.insert(first);
  assert.throws(() => store.insert(record("/work/beta", "/w/0")), /UNIQUE/);
  assert.deepEqual(
    store.repositories().map((r) => r.name),
    ["alpha"],
  );
  store.insert(record("/work/alpha", "/w/1"));
  for (let i = 2; i < 6; i++) store.insert(record("/work/beta", `/w/${i}`));
  assert.deepEqual(
    store
      .list()
      .map((task) => `${task.key}:${task.crew}`)
      .reverse(),
    ["ALP-1:he", "ALP-2:ne", "BET-1:ar", "BET-2:kr", "BET-3:rn", "BET-4:he"],
  );
});

test("promote turns an answered read-only task into an editing one once, and only for its generation", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-promote-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const question = {
    ...record("/work/alpha", "/w/q"),
    readOnly: true,
    state: "awaiting-input" as const,
    sessionRef: "x",
  };
  const changes = {
    brief: "Do it",
    mode: "ordinary" as const,
    backend: "pi" as const,
    provider: "p2",
    account: "a2",
    model: "m2",
  };
  store.insert(question);
  assert.throws(() => store.promote(question.id, 1, changes), /no longer available/);
  const image = {
    id: randomUUID(),
    kind: "image",
    format: "png",
    name: "a.png",
    width: 1,
    height: 1,
  } as const;
  store.saveAttachments(question.id, 1, [{ image, bytes: Buffer.from([1]) }]);
  store.saveAnswer(question.id, 1, "Findings", image.id);
  store.saveWorkflow(question.id, 1, {
    phase: "ordinary",
    helpers: [],
    steps: [],
  });
  assert.throws(() => store.promote(question.id, 2, changes), /no longer available/);
  assert.equal(store.get(question.id)?.readOnly, true);
  const promoted = store.promote(question.id, 1, changes);
  assert.deepEqual(
    { ...promoted },
    {
      ...question,
      ...changes,
      readOnly: false,
      generation: 2,
      sessionRef: null,
      state: "starting",
    },
  );
  assert.equal(store.workflow(question.id), undefined);
  assert.equal(store.attachment(question.id, image.id), null);
  assert.equal(store.list()[0].attachments, undefined);
  assert.throws(() => store.promote(question.id, 1, changes), /no longer available/);
  assert.throws(() => store.promote(question.id, 2, changes), /no longer available/);
  assert.equal(store.list().length, 1);
  const editing = record("/work/alpha", "/w/e");
  store.insert(editing);
  store.saveAnswer(editing.id, 1, "Findings");
  assert.throws(() => store.promote(editing.id, 1, changes), /no longer available/);
});

test("v8 migration keeps independent rotation and legacy origin rows", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-findings-v8-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const repository = original.registerRepository("/work/alpha");
  const first = {
    ...record(repository.path, "/w/first"),
    generation: 1,
    readOnly: true,
    state: "interrupted",
  } as const;
  original.insert(first);
  original.saveAnswer(first.id, first.generation, "Settled answer");
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  db.exec(`${beforeCards}ALTER TABLE tasks DROP COLUMN originTaskId; PRAGMA user_version = 8`);
  db.close();
  const store = new TaskStore(profile);
  const child = record(repository.path, "/w/child");
  store.insert(child);
  store.close();
  // A legacy linked row: origin and inherited crew set directly, as the old insert did.
  const legacy = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  legacy
    .prepare("UPDATE tasks SET originTaskId = ?, crew = 0 WHERE id = ?")
    .run(first.id, child.id);
  legacy.close();
  const store2 = new TaskStore(profile);
  store2.insert(record(repository.path, "/w/independent"));
  store2.close();
  const reopened = new TaskStore(profile);
  t.after(() => reopened.close());
  assert.deepEqual(
    reopened.list().map(({ key, crew, originTaskId }) => [key, crew, originTaskId]),
    [
      ["ALP-3", "ne", undefined],
      ["ALP-2", "he", first.id],
      ["ALP-1", "he", undefined],
    ],
  );
});

test("legacy origin rows still list with their crew after reopening", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-legacy-origin-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  const source = {
    ...record("/work/alpha", "/w/source"),
    readOnly: true,
    state: "interrupted",
  } as const;
  const child = record("/work/alpha", "/w/child");
  store.insert(source);
  store.insert(child);
  store.saveAnswer(source.id, 1, "Findings");
  store.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  db.prepare("UPDATE tasks SET originTaskId = ?, crew = 0 WHERE id = ?").run(source.id, child.id);
  db.close();
  const reopened = new TaskStore(profile);
  t.after(() => reopened.close());
  const [linked] = reopened.list().filter(({ id }) => id === child.id);
  assert.equal(linked.originTaskId, source.id);
  assert.equal(linked.crew, "he");
  assert.ok(reopened.findingsSource({ taskId: source.id, generation: 1 }));
});

test("repository action permission persists by ID, defaults to ask, and is removed with the repository", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-action-permission-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  const trusted = store.registerRepository("/work/billing/api");
  const other = store.registerRepository("/work/web/api");
  assert.equal(trusted.actionPermissionMode, "ask");
  assert.equal(other.actionPermissionMode, "ask");
  store.setRepositoryActionPermission(trusted.id, "auto-allow");
  store.renamePrefix(trusted.id, "BIL");
  store.close();

  const reopened = new TaskStore(profile);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.repositories(), [
    { ...trusted, prefix: "BIL", actionPermissionMode: "auto-allow" },
    other,
  ]);
  assert.equal(reopened.registerRepository(trusted.path).actionPermissionMode, "auto-allow");
  const key = `repository:${trusted.id}:action-permission`;
  assert.equal(reopened.getSetting(key), '"auto-allow"');
  reopened.removeRepository(trusted.id);
  assert.equal(reopened.getSetting(key), undefined);
  const fresh = reopened.registerRepository(trusted.path);
  assert.notEqual(fresh.id, trusted.id);
  assert.equal(fresh.actionPermissionMode, "ask");
});

test("task action permission uses the current editing generation and fails closed on invalid settings", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-action-permission-task-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const { id, path } = store.registerRepository("/work/trusted");
  const editing = { ...record(path, "/w/edit"), state: "active" } as const;
  const readOnly = { ...record(path, "/w/read"), state: "active", readOnly: true } as const;
  store.insert(editing);
  store.insert(readOnly);
  store.setRepositoryActionPermission(id, "auto-allow");
  assert.equal(store.taskActionPermissionMode(editing.id, 1), "auto-allow");
  assert.equal(store.taskActionPermissionMode(editing.id, 2), "ask");
  assert.equal(store.taskActionPermissionMode(readOnly.id, 1), "ask");
  assert.throws(() => store.removeRepository(id), /has tasks/);
  assert.equal(store.taskActionPermissionMode(editing.id, 1), "auto-allow");

  for (const malformed of ['"allow"', "true", '{"mode":"auto-allow"}', "auto-allow"]) {
    store.setSetting(`repository:${id}:action-permission`, malformed);
    assert.equal(store.repositories()[0].actionPermissionMode, "ask");
    assert.equal(store.taskActionPermissionMode(editing.id, 1), "ask");
  }
  store.setRepositoryActionPermission(id, "auto-allow");
  store.update(editing.id, 1, { state: "stopped" });
  assert.equal(store.taskActionPermissionMode(editing.id, 1), "ask");
  store.update(editing.id, 1, { generation: 2, state: "active" });
  assert.equal(store.taskActionPermissionMode(editing.id, 1), "ask");
  assert.equal(store.taskActionPermissionMode(editing.id, 2), "auto-allow");

  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  db.exec("DROP TABLE settings");
  db.close();
  assert.equal(store.repositories()[0].actionPermissionMode, "ask");
  assert.equal(store.taskActionPermissionMode(editing.id, 2), "ask");
});

test("repository changes are guarded and settings round-trip", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-settings-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const used = store.registerRepository("/work/used");
  assert.equal(store.registerRepository("/work/used").id, used.id);
  const spare = store.registerRepository("/work/spare");
  store.insert(record("/work/used", "/w/0"));
  assert.throws(() => store.renamePrefix(used.id, "ABC"), /has tasks/);
  assert.throws(() => store.removeRepository(used.id), /has tasks/);
  assert.throws(() => store.renamePrefix(spare.id, used.prefix), /taken/);
  store.renamePrefix(spare.id, "ABC");
  store.removeRepository(spare.id);
  assert.deepEqual(
    store.repositories().map((r) => r.id),
    [used.id],
  );
  assert.equal(store.getSetting("focus"), undefined);
  store.setSetting("focus", JSON.stringify({ id: used.id }));
  store.setSetting("focus", JSON.stringify(null));
  assert.equal(store.getSetting("focus"), "null");
});

test("a v7 store preserves answers, replaces only its owner's latest attachment set atomically, and survives restart", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-attachments-v7-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const task = { ...record("/repo", "/work/a"), state: "active", readOnly: true } as const;
  const other = record("/repo", "/work/b");
  const setup = new TaskStore(profile);
  setup.insert(task);
  setup.insert(other);
  setup.saveAnswer(task.id, 1, "Kept on upgrade");
  setup.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  db.exec(
    `${beforeCards}DROP TABLE attachments; ALTER TABLE tasks DROP COLUMN originTaskId; ALTER TABLE tasks DROP COLUMN answerAttachmentId; PRAGMA user_version = 7`,
  );
  db.close();

  const first = new TaskStore(profile);
  assert.equal(first.list().find(({ id }) => id === task.id)?.answer, "Kept on upgrade");
  // The upgrade marks tasks left running as interrupted; start this one again.
  first.update(task.id, 1, { state: "active" });
  const image = {
    id: randomUUID(),
    kind: "image",
    format: "png",
    name: "a.png",
    width: 1,
    height: 1,
  } as const;
  const snapshot = { image, bytes: Buffer.from([1, 2, 3]) };
  assert.equal(first.saveAttachments(task.id, 2, [snapshot]), undefined);
  first.saveAttachments(task.id, 1, [snapshot]);
  first.saveAnswer(task.id, 1, "", image.id);
  assert.equal(first.attachment(other.id, image.id), null);
  first.close();

  const second = new TaskStore(profile);
  t.after(() => second.close());
  const saved = () => second.list().find(({ id }) => id === task.id);
  assert.deepEqual(saved()?.attachments, [image]);
  assert.equal(saved()?.answerHasAttachments, true);
  assert.deepEqual(second.attachment(task.id, image.id), Uint8Array.from(snapshot.bytes));
  const replacement = {
    image: { ...image, id: randomUUID(), name: "b.png" },
    bytes: Buffer.from([4]),
  };
  // Fail inside the transaction after deleting the old set and inserting one new member.
  assert.throws(() => second.saveAttachments(task.id, 1, [replacement, replacement]), /UNIQUE/);
  assert.deepEqual(saved()?.attachments, [image]);
  second.saveAttachments(task.id, 1, [replacement]);
  assert.equal(second.attachment(task.id, image.id), null);
  assert.equal(saved()?.answerHasAttachments, undefined);
  assert.deepEqual(saved()?.attachments, [replacement.image]);
  second.update(task.id, 1, { state: "stopped" });
  assert.equal(second.saveAttachments(task.id, 1, [snapshot]), undefined);
  assert.deepEqual(saved()?.attachments, [replacement.image]);
});

test("a v9 store keeps its tasks and settings, and no old task waits on the user", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v9-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const states = [
    "prepared",
    "starting",
    "active",
    "awaiting-input",
    "completed",
    "stopped",
    "interrupted",
    "failed",
  ] as const;
  for (const state of states) original.insert({ ...record("/repo", `/w/${state}`), state });
  const question = { ...record("/repo", "/w/q"), readOnly: true, state: "interrupted" as const };
  original.insert(question);
  original.saveAnswer(question.id, 1, "Old answer");
  original.setSetting("focus", JSON.stringify({ kept: true }));
  const before = original.list();
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(`${beforeCards}PRAGMA user_version = 9`);

  const store = new TaskStore(profile);
  t.after(() => store.close());
  store.interruptRunning();
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
  assert.equal(store.getSetting("focus"), '{"kept":true}');
  assert.deepEqual(
    store.list().map(({ endedAt, state, recovery, ...task }) => task),
    before.map(({ state, recovery, ...task }) => task),
  );
  assert.deepEqual(
    store.list().map((task) => task.state),
    before.map((task) =>
      ["starting", "active", "awaiting-input"].includes(task.state) ? "interrupted" : task.state,
    ),
  );
  assert.ok(store.list().every((task) => task.endedAt === (task.answeredAt ?? task.createdAt)));
  assert.equal(store.cards.open().size, 0);
  const [card, ...rest] = store.cards.all(question.id);
  assert.equal(rest.length, 0);
  assert.deepEqual([card.ref, card.kind, card.text], ["answer:1", "reply", "Old answer"]);
  assert.equal(card.closedAt, card.at);
});

test("endedAt is set while a task is closed and cleared when it continues", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-ended-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const task = { ...record("/repo", "/w1"), state: "active" as const };
  store.insert(task);
  const endedAt = () => store.list()[0].endedAt;
  assert.equal(endedAt(), undefined);
  store.update(task.id, 1, { state: "completed" });
  const first = endedAt();
  assert.equal(typeof first, "number");
  store.update(task.id, 1, { sessionRef: "x" });
  assert.equal(endedAt(), first);
  store.update(task.id, 1, { generation: 2, state: "starting" });
  assert.equal(endedAt(), undefined);
  store.update(task.id, 2, { state: "stopped" });
  assert.equal(typeof endedAt(), "number");
  store.update(task.id, 2, { state: "interrupted" });
  assert.equal(endedAt(), undefined);
});

test("a v10 store keeps its records, and its HEAD drafts follow the working branch", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v10-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const row = record("/repo", "/w1");
  original.insert(row);
  const { id: trusted } = original.registerRepository("/trusted");
  original.setRepositoryActionPermission(trusted, "auto-allow");
  const brief = 'keep ,"base":"HEAD" as typed';
  original.cards.saveDraft(
    "entries",
    JSON.stringify([
      { brief, base: "HEAD" },
      { brief: "pinned", base: "baseline" },
    ]),
  );
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(
    `${beforeDelivery}ALTER TABLE tasks DROP COLUMN target; ALTER TABLE tasks DROP COLUMN startedFrom; ALTER TABLE repositories DROP COLUMN branch; PRAGMA user_version = 10`,
  );

  const store = new TaskStore(profile);
  t.after(() => store.close());
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
  assert.deepEqual(store.get(row.id), row);
  assert.equal(store.list()[0].start, undefined);
  assert.deepEqual(store.cards.drafts().entries, [
    { brief },
    { brief: "pinned", base: "baseline" },
  ]);

  const repositories = store.repositories();
  assert.deepEqual(
    repositories.map((r) => [r.path, r.actionPermissionMode, r.branch]),
    [
      ["/repo", "ask", null],
      ["/trusted", "auto-allow", null],
    ],
  );
  const [repository] = repositories;
  store.setRepositoryBranch(repository.id, "development");
  assert.equal(store.repositories()[0].branch, "development");
  assert.throws(() => store.setRepositoryBranch(randomUUID(), "main"), /Unknown/);
  store.insert({
    ...record("/repo", "/w2"),
    target: "refs/remotes/origin/feature/x",
    startedFrom: "last-fetched",
  });
  assert.deepEqual(store.list()[0].start, { branch: "feature/x", from: "last-fetched" });
});

test("a v11 store upgrades to v12, and only the checked tip can be marked merged", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-v11-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const original = new TaskStore(profile);
  const row: Task = { ...record("/repo", "/w1"), target: "refs/heads/main" };
  original.insert(row);
  original.close();
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  t.after(() => db.close());
  db.exec(`${beforeDelivery}PRAGMA user_version = 11`);

  const store = new TaskStore(profile);
  t.after(() => store.close());
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 12);
  assert.deepEqual(store.get(row.id), row);
  assert.deepEqual(store.delivery(row.id), {});
  // No tip saved yet, so nothing was checked.
  assert.equal(store.saveMerged(row.id, "a"), false);

  assert.equal(store.saveTip(row.id, "a"), true);
  const before = Date.now();
  assert.equal(store.saveMerged(row.id, "a"), true);
  const { mergedAt } = store.delivery(row.id);
  assert.ok(mergedAt !== undefined && mergedAt >= before);
  // The same tip again keeps the merge, and the first time it was found.
  assert.equal(store.saveTip(row.id, "a"), false);
  assert.equal(store.saveMerged(row.id, "a"), false);
  assert.deepEqual(store.delivery(row.id), { tip: "a", mergedAt });

  assert.equal(store.saveTip(row.id, "b"), true);
  assert.deepEqual(store.delivery(row.id), { tip: "b" });
  // A check of the old tip that ends late says nothing about the new one.
  assert.equal(store.saveMerged(row.id, "a"), false);
  assert.deepEqual(store.delivery(row.id), { tip: "b" });

  db.exec("UPDATE tasks SET worktreeState = 'removed', kept = 'why'");
  assert.deepEqual(store.delivery(row.id), { tip: "b", worktreeState: "removed", kept: "why" });
  assert.throws(() => db.exec("UPDATE tasks SET worktreeState = 'gone'"), /CHECK/);
});
