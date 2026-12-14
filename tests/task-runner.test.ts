import assert from "node:assert/strict";
import test from "node:test";
import { git, gitFixture } from "../.harness/fixture";
import { offlineAdapter, type Scenario } from "../.harness/providers";
import { SessionError, type SessionContext } from "../src/main/session/manager";
import { TaskRunner } from "../src/main/task-runner";
import { TaskStore } from "../src/main/storage";

const selection = {
  provider: "offline",
  account: "fixture",
  model: "demo",
  backend: "pi",
} as const;

test("concurrent workers receive one prompt each and persist separate task and session identities", async (t) => {
  const { project, profile } = gitFixture(t);
  const before = git(project, "status", "--porcelain");
  const contexts = new Map<string, SessionContext>();
  const prompts: string[] = [];
  const begin: Scenario = async (spec, context, text) => {
    assert.equal(spec.role, "worker");
    contexts.set(spec.taskId, context);
    prompts.push(text);
    await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve()));
  };
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", begin),
    offlineAdapter("claude", begin),
  ]);
  await runner.discover();
  const details = { project, base: "main", ...selection, brief: "First" };
  await assert.rejects(runner.start({ ...details, account: "stale" }), /available worker/);
  await assert.rejects(runner.start({ ...details, model: "unknown" }), /available worker/);
  assert.equal(git(project, "worktree", "list").split("\n").length, 1);
  const starts = [
    runner.start(details),
    runner.start({ ...details, backend: "claude", brief: "Second" }),
  ];
  assert.ok(runner.busy());
  await Promise.all(starts);
  assert.deepEqual(prompts.sort(), ["First", "Second"]);
  const tasks = runner.list();
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((task) => task.state === "active" && !("sessionRef" in task)));
  assert.equal(git(project, "status", "--porcelain"), before);
  const context = contexts.get(tasks[0].id);
  assert.ok(context);
  const decision = context.request({
    id: "ask",
    kind: "permission",
    tool: "edit",
    detail: "notes.txt",
    revision: 1,
  });
  assert.equal(runner.list()[0].state, "awaiting-input");
  context.emit({ type: "end", state: "completed" });
  assert.equal(await decision, undefined);
  assert.deepEqual(
    runner.list().map((t) => t.state),
    ["completed", "active"],
  );
  await runner.shutdown();
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const rows = tasks.map((t) => store.get(t.id));
  assert.notEqual(rows[0]?.worktree, rows[1]?.worktree);
  assert.deepEqual(
    rows.map((r) => r?.state),
    ["completed", "interrupted"],
  );
  for (const row of rows) {
    assert.ok(row?.sessionRef);
    assert.equal(JSON.parse(row.sessionRef).backend, row.backend);
    assert.equal(row.generation, 1);
    assert.equal(row.model, selection.model);
    assert.equal(row.account, selection.account);
    assert.equal(row.provider, selection.provider);
  }
});

test("provider failure leaves a recoverable task and exposes only a display-safe message", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi", async () => {
    throw new Error("private credentials");
  });
  const runner = new TaskRunner(profile, [adapter]);
  t.after(() => runner.shutdown());
  await runner.discover();
  const input = { project, base: "main", ...selection, brief: "Test" };
  await runner.start(input);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.list()[0].state, "failed");
  assert.match(runner.list()[0].issue ?? "", /Check the provider/);
  adapter.open = async () => {
    throw new SessionError("Sign in again.");
  };
  const tasks = await runner.start(input);
  assert.equal(tasks[0].issue, "Sign in again.");
  assert.equal(tasks[0].state, "failed");
  assert.equal(runner.busy(), false);
});
