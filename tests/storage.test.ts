import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Task, TaskStore } from "../src/main/storage";

test("a task is durable, generation-checked and projected without resume handles", (t) => {
  const profile = mkdtempSync(join(tmpdir(), "aetheris-store-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const store = new TaskStore(profile);
  const task: Task = {
    id: randomUUID(),
    mode: "ordinary",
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
  assert.deepEqual(store.list(), [
    {
      id: task.id,
      projectName: "project",
      mode: "ordinary",
      brief: task.brief,
      backend: "pi",
      generation: 1,
      state: "active",
    },
  ]);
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
