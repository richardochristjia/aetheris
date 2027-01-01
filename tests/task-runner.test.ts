import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { mock } from "node:test";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { git, gitFixture, localRemote, threeRepositories } from "../.harness/fixture";
import { offlineAdapter, type Scenario } from "../.harness/providers";
import {
  type ModelSession,
  SessionError,
  type SessionContext,
  SessionManager,
  type SessionSpec,
} from "../src/main/session/manager";
import type { PullInput } from "../src/main/github";
import { overlapsFor, type OverlapCandidate } from "../src/main/overlap";
import { settleWords } from "../src/renderer/home/drafts";
import { type Host, TaskRunner } from "../src/main/task-runner";
import { TaskStore } from "../src/main/storage";
import type { PullRequest } from "../src/shared/contracts";
import { openFor } from "../src/shared/waiting";
import { attachmentLimits, cardKey, cardRef, type AttachmentReceipt } from "../src/shared/session";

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
  const { id: repositoryId } = await runner.registerRepository(project);
  const request = { ...selection, repositoryId, base: "main", brief: "First" };
  const starts = [
    runner.startTask(request),
    runner.startTask({ ...request, backend: "claude", brief: "Second" }),
  ];
  assert.ok(runner.busy());
  const [first, second] = await Promise.all(starts);
  assert.equal(first.brief, "First");
  assert.equal(second.brief, "Second");
  assert.notEqual(first.key, second.key);
  assert.notEqual(first.crew, second.crew);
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
  const blocked = runner.list()[0].conversation;
  assert.ok(blocked);
  assert.deepEqual(blocked.controls?.interventions, []);
  await assert.rejects(
    runner.control({
      session: blocked.session,
      action: "steer",
      text: "Do it",
    }),
    /unavailable/,
  );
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

// A question task with settled findings, ready to be promoted.
async function answered(
  t: Parameters<typeof gitFixture>[0],
  scenario: (spec: SessionSpec, context: SessionContext, text: string) => Promise<void>,
  backend: "pi" | "claude" = "pi",
) {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter(backend, scenario);
  const runner = new TaskRunner(profile, [adapter]);
  const repository = await runner.registerRepository(project);
  await runner.discover();
  const request = {
    ...selection,
    backend,
    repositoryId: repository.id,
    base: "baseline",
    brief: "Find the notes",
  };
  const question = await runner.startTask({ ...request, readOnly: true });
  await nextTurn();
  const original = runner.list().find(({ id }) => id === question.id);
  assert.ok(original?.findings);
  const start = {
    ...request,
    base: original.findings.base,
    brief: "Add the notes\n\nFindings (reference only):\nEdited findings",
    source: { taskId: question.id, generation: question.generation },
  };
  return { project, profile, adapter, runner, question, original, start };
}

test("findings start promotes the answered question in place, keeping its id, key, crew and worktree", async (t) => {
  const answers: string[] = [];
  const { project, profile, adapter, runner, question, original, start } = await answered(
    t,
    async (spec, context, text) => {
      if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
      else answers.push(text);
    },
  );
  assert.deepEqual(original.findings?.selection, selection);
  const source = start.source;
  const unchanged = () => {
    const [row, ...rest] = runner.list();
    assert.equal(rest.length, 0);
    assert.deepEqual(
      [row.id, row.readOnly, row.generation, row.state],
      [question.id, true, 1, "active"],
    );
  };
  await assert.rejects(
    runner.startTask({ ...start, source: { ...source, generation: 2 } }),
    /Findings source/,
  );
  await assert.rejects(runner.startTask({ ...start, readOnly: true }), /Findings source/);
  await assert.rejects(runner.startTask({ ...start, base: "main" }), /Findings source/);
  const other = await runner.registerRepository(gitFixture(t).project);
  await assert.rejects(runner.startTask({ ...start, repositoryId: other.id }), /Findings source/);
  // A failed worker or Forge check leaves the question task as it was.
  await assert.rejects(runner.startTask({ ...start, model: "gone" }), /available worker/);
  await assert.rejects(runner.startTask({ ...start, mode: "forge" }), /Forge is unavailable/);
  unchanged();
  const discover = adapter.discover;
  adapter.discover = async () => ({ backend: "pi", options: [] });
  await assert.rejects(runner.startTask(start), /model is no longer available/);
  adapter.discover = discover;
  unchanged();
  const worktrees = git(project, "worktree", "list");
  assert.equal(worktrees.split("\n").length, 2);

  const promoted = await runner.startTask(start);
  assert.deepEqual(
    [promoted.id, promoted.key, promoted.crew, promoted.readOnly, promoted.generation],
    [question.id, question.key, question.crew, false, 2],
  );
  assert.equal(promoted.originTaskId, undefined);
  assert.equal(runner.list().length, 1);
  assert.deepEqual(answers, [start.brief]);
  // Promotion put the question's detached checkout on a branch of its own.
  assert.equal(
    git(project, "worktree", "list"),
    worktrees.replace("(detached HEAD)", "[add-the-notes]"),
  );
  await assert.rejects(runner.startTask(start), /Findings source/);
  await runner.shutdown();
  const store = new TaskStore(profile);
  t.after(() => store.close());
  const row = store.get(question.id);
  assert.ok(worktrees.includes(row?.worktree ?? "?"));
  assert.deepEqual(
    [row?.readOnly, row?.brief, row?.generation, row?.model],
    [false, start.brief, 2, selection.model],
  );
  assert.equal(git(row?.worktree ?? "", "status", "--short"), "");
});

test("promotion stops the live question session first, so its late events change nothing", async (t) => {
  const contexts: SessionContext[] = [];
  const { runner, question, start } = await answered(t, async (spec, context) => {
    if (spec.readOnly) {
      contexts.push(context);
      context.emit({ type: "text", text: "Current findings" });
    } else
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve()),
      );
  });
  const results = await Promise.allSettled([runner.startTask(start), runner.startTask(start)]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["fulfilled", "rejected"],
  );
  assert.match(String((results[1] as PromiseRejectedResult).reason), /already starting/);
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].signal.aborted);
  contexts[0].emit({ type: "text", text: "late words" });
  contexts[0].emit({ type: "end", state: "completed" });
  await nextTurn();
  const [task, ...rest] = runner.list();
  assert.equal(rest.length, 0);
  assert.deepEqual(
    [task.id, task.readOnly, task.generation, task.state],
    [question.id, false, 2, "active"],
  );
  assert.ok(!JSON.stringify(task.conversation).includes("late words"));
  await runner.shutdown();
});

test("promotion refuses a question whose follow-up turn is unsettled", async (t) => {
  const { runner, start, original } = await answered(t, async (spec, context, text) => {
    if (text.includes("pending follow-up"))
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    else if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
  });
  const conversation = original.conversation;
  assert.ok(conversation?.reply);
  runner.respond({
    session: conversation.session,
    answer: { ...conversation.reply, kind: "question", text: "pending follow-up" },
  });
  await assert.rejects(runner.startTask(start), /Findings source/);
  await runner.shutdown();
});

test("promotion to Forge saves the baseline at the new generation and inherits no workflow", async (t) => {
  const { runner, profile, question, start } = await answered(
    t,
    async (spec, context) => {
      if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
      else
        await new Promise<void>((resolve) =>
          context.signal.addEventListener("abort", () => resolve()),
        );
    },
    "claude",
  );
  // The question's own observer saves a view for generation 1 on close.
  const promoted = await runner.startTask({ ...start, mode: "forge" });
  assert.equal(promoted.generation, 2);
  assert.equal(promoted.mode, "forge");
  await runner.shutdown();
  const store = new TaskStore(profile);
  t.after(() => store.close());
  assert.ok(store.baseline(question.id));
  assert.notEqual(store.workflow(question.id)?.phase, "ordinary");
});

test("a failed Forge preflight or a missing worktree leaves the question waiting", async (t) => {
  const { project, runner, adapter, question, start } = await answered(
    t,
    async (spec, context) => {
      if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
    },
    "claude",
  );
  const unchanged = () =>
    assert.deepEqual(
      runner.list().map((r) => [r.id, r.readOnly, r.generation, r.state]),
      [[question.id, true, 1, "active"]],
    );
  const preflight = adapter.preflightWorkflow;
  adapter.preflightWorkflow = async () => {
    throw new SessionError("Forge skills are missing.");
  };
  await assert.rejects(runner.startTask({ ...start, mode: "forge" }), /Forge skills are missing/);
  adapter.preflightWorkflow = preflight;
  unchanged();
  git(
    project,
    "worktree",
    "remove",
    "--force",
    git(project, "worktree", "list").split("\n")[1].split(" ")[0],
  );
  await assert.rejects(runner.startTask(start), /Original worktree unavailable/);
  unchanged();
  await runner.shutdown();
});

test("a failed open after promotion marks the same task failed", async (t) => {
  const { runner, adapter, question, start } = await answered(t, async (spec, context) => {
    if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
  });
  const open = adapter.open;
  adapter.open = async (spec, context, ref) => {
    if (!spec.readOnly) throw new Error("no worker");
    return open(spec, context, ref);
  };
  const failed = await runner.startTask(start);
  assert.deepEqual(
    [failed.id, failed.state, failed.generation, runner.list().length],
    [question.id, "failed", 2, 1],
  );
  assert.ok(failed.issue);
  // Before the fixture is removed: a diff read may still be writing into it.
  await runner.shutdown();
});

test("read-only prevents incompatible checkouts and survives restart, resume and replies", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const adapter = offlineAdapter("pi", async (spec, context, text) => {
    assert.equal(spec.readOnly, true);
    prompts.push(text);
    context.emit({ type: "text", text: "Notes" });
  });
  const first = new TaskRunner(profile, [
    adapter,
    offlineAdapter("antigravity"),
    offlineAdapter("claude"),
  ]);
  await first.discover();
  const details = { ...selection, project, readOnly: true, base: "HEAD", brief: "Explain" };
  await assert.rejects(first.start({ ...details, backend: "antigravity" }), /Read-only/);
  await assert.rejects(first.start({ ...details, backend: "claude", mode: "forge" }), /Read-only/);
  assert.equal(git(project, "worktree", "list").split("\n").length, 1);
  await first.start(details);
  await nextTurn();
  function reply(runner: TaskRunner, text: string) {
    const [task] = runner.list();
    assert.equal(task.readOnly, true);
    const conversation = task.conversation;
    assert.ok(conversation?.reply);
    runner.respond({
      session: conversation.session,
      answer: { ...conversation.reply, kind: "question", text },
    });
  }
  reply(first, "More");
  await nextTurn();
  await first.shutdown();
  const restarted = new TaskRunner(profile, [adapter]);
  const [task] = restarted.list();
  assert.equal(task.readOnly, true);
  await restarted.resume({ taskId: task.id, generation: 1 });
  assert.equal(prompts.length, 2);
  reply(restarted, "Change this");
  await nextTurn();
  assert.deepEqual(
    prompts.map((p) => p.split("\n").at(-1)),
    ["Explain", "More", "Change this"],
  );
  for (const prompt of prompts) assert.match(prompt, /read-only.*Never change files.*Xenon/);
  await restarted.shutdown();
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
  const failed = await runner.start({ ...input, readOnly: true });
  assert.equal(failed.issue, "Sign in again.");
  assert.equal(failed.state, "failed");
  assert.equal(runner.busy(), false);
});

test("relaunch interrupts stale helpers and resumes the original worker once, without repeating approval", async (t) => {
  const { project, profile } = gitFixture(t);
  const plan = "## Problem\nNotes\n## Solution\nFix\n## Acceptance criteria\nSaved";
  const prompts: string[] = [];
  const adapter = offlineAdapter("claude", async (_spec, context, text) => {
    prompts.push(text);
    context.emit({ type: "text", text: plan });
  });
  const first = new TaskRunner(profile, [adapter]);
  await first.discover();
  const task = await first.start({
    ...selection,
    backend: "claude",
    mode: "forge",
    project,
    brief: "Check",
    base: "main",
  });
  const original = first.list()[0].conversation;
  assert.ok(original);
  const { id, revision } = original.offers[0];
  const approval = {
    session: original.session,
    answer: { id, revision, kind: "plan", approve: true },
  } as const;
  first.respond(approval);
  await first.shutdown();
  const store = new TaskStore(profile);
  const row = store.get(task.id);
  assert.ok(row?.sessionRef);
  const saved = JSON.parse(row.sessionRef);
  // A crash can leave both a running helper and an unanswered request in the snapshot.
  store.update(task.id, 1, { state: "awaiting-input" });
  store.saveWorkflow(task.id, 1, {
    phase: "ship-plan",
    helpers: [{ id: 1, name: "Ship Plan", state: "running" }],
    steps: [{ name: "Verify", status: "skipped" }],
  });
  store.close();
  const resumes: unknown[] = [];
  const connect = adapter.open;
  adapter.open = async (spec, context, ref) => {
    resumes.push([spec.selection, spec.worktree, ref]);
    context.emit({ type: "approve-plan" });
    context.emit({ type: "text", text: plan });
    assert.equal(
      await context.request({
        id: "old",
        revision: 1,
        kind: "plan",
        text: plan,
      }),
      undefined,
    );
    return connect(spec, context, ref);
  };
  const restarted = new TaskRunner(profile, [adapter]);
  const [interrupted] = restarted.list();
  assert.equal(interrupted.state, "interrupted");
  assert.equal(interrupted.workflow?.helpers[0].state, "interrupted");
  assert.equal(interrupted.conversation, undefined);
  assert.equal(restarted.busy(), false);
  assert.deepEqual(resumes, []);
  const request = { taskId: task.id, generation: 1 };
  const pending = restarted.resume(request);
  assert.ok(restarted.busy());
  await assert.rejects(restarted.resume(request), /no longer/);
  await pending;
  assert.deepEqual(resumes, [[{ ...selection, backend: "claude" }, row.worktree, saved]]);
  assert.deepEqual(prompts, ["/fixture:forge Check", "/fixture:approve-plan"]);
  assert.throws(() => restarted.respond(approval), /no longer/);
  const [restored] = restarted.list();
  const conversation = restored.conversation;
  assert.ok(conversation?.reply);
  assert.equal(restored.generation, 2);
  assert.equal(restored.workflow?.saved, true);
  assert.equal(restored.workflow?.steps[0].status, "skipped");
  assert.equal(conversation.text, "");
  assert.deepEqual(conversation.offers, []);
  restarted.respond({
    session: conversation.session,
    answer: { ...conversation.reply, kind: "question", text: "Status?" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(prompts, ["/fixture:forge Check", "/fixture:approve-plan", "Status?"]);
  assert.deepEqual(restarted.list()[0].conversation?.offers, []);
  await restarted.shutdown();
});

test("recovery rejects wrong references, missing history and a substituted worktree without starting a replacement", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi");
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  const task = await runner.start({
    ...selection,
    project,
    base: "main",
    brief: "Check",
  });
  await runner.shutdown();
  const store = new TaskStore(profile);
  const row = store.get(task.id);
  assert.ok(row?.sessionRef);
  store.update(task.id, 1, {
    sessionRef: JSON.stringify({ backend: "claude", sessionId: "other" }),
  });
  store.close();
  const wrong = new TaskRunner(profile, [adapter]);
  const request = { taskId: task.id, generation: 1 };
  assert.equal(wrong.list()[0].recovery, "missing-reference");
  await assert.rejects(wrong.resume(request), /reference unavailable/);
  await wrong.shutdown();
  const original = new TaskStore(profile);
  original.update(task.id, 1, { sessionRef: row.sessionRef });
  original.close();
  let opens = 0;
  adapter.open = async (_spec, _context, ref) => {
    opens++;
    assert.deepEqual(ref, JSON.parse(row.sessionRef ?? ""));
    throw new SessionError("Pi history is missing.");
  };
  const missing = new TaskRunner(profile, [adapter]);
  t.after(() => missing.shutdown());
  await assert.rejects(missing.resume(request), /history is missing/);
  const [failed] = missing.list();
  assert.equal(failed.state, "interrupted");
  assert.equal(failed.refusal, "Pi history is missing.");
  assert.ok(!JSON.stringify(failed).includes("/fixture/"));
  const { mkdir, rename, symlink, unlink } = await import("node:fs/promises");
  await rename(row.worktree, `${row.worktree}-saved`);
  await symlink(project, row.worktree);
  await assert.rejects(missing.resume({ ...request, generation: 2 }), /worktree unavailable/);
  await unlink(row.worktree);
  await mkdir(row.worktree);
  git(row.worktree, "init", "-q", "-b", "main");
  await assert.rejects(missing.resume({ ...request, generation: 3 }), /worktree unavailable/);
  assert.equal(opens, 1);
});

test("same-task resume and shutdown wait for the previous adapter to close", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi");
  const open = adapter.open.bind(adapter);
  const generations: number[] = [];
  let release!: () => void;
  adapter.open = async (spec, context, ref) => {
    generations.push(spec.generation);
    const session = await open(spec, context, ref);
    session.close = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    return session;
  };
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  const task = await runner.start({
    ...selection,
    project,
    base: "main",
    brief: "Check",
  });
  async function stop() {
    const current = runner.list()[0].conversation;
    assert.ok(current);
    await runner.control({ session: current.session, action: "stop" });
    await nextTurn();
    assert.ok(runner.busy());
  }
  await stop();
  const resuming = runner.resume({
    taskId: task.id,
    generation: task.generation,
  });
  await nextTurn();
  assert.equal(runner.list()[0].generation, task.generation);
  assert.deepEqual(generations, [1]);
  release();
  await resuming;
  assert.deepEqual(generations, [1, 2]);
  await stop();
  let finished = false;
  const shutdown = runner.shutdown().then(() => {
    finished = true;
  });
  await nextTurn();
  assert.equal(finished, false);
  release();
  await shutdown;
});

test("repository actions reach the renderer as session errors and start resolves the registry", async (t) => {
  const { project, profile } = gitFixture(t);
  const runner = new TaskRunner(profile, [offlineAdapter("pi", async () => {})]);
  await runner.discover();
  await assert.rejects(runner.registerRepository(`${project}/missing`), SessionError);
  const link = `${profile}/link`;
  symlinkSync(project, link);
  const repository = await runner.registerRepository(link);
  assert.equal((await runner.registerRepository(project)).id, repository.id);
  assert.equal(runner.repositories().length, 1);
  assert.throws(
    () => runner.renamePrefix({ id: crypto.randomUUID(), prefix: "ABC" }),
    SessionError,
  );
  const details = { ...selection, base: "main", brief: "Check" };
  await assert.rejects(
    runner.startTask({ ...details, repositoryId: crypto.randomUUID() }),
    /Select the repository again/,
  );
  await runner.startTask({ ...details, repositoryId: repository.id });
  const [started] = runner.list();
  assert.equal(started.key, `${repository.prefix}-1`);
  assert.throws(
    () => runner.removeRepository(repository.id),
    (error) => error instanceof SessionError && /has tasks/.test(error.message),
  );
  assert.throws(() => runner.renamePrefix({ id: repository.id, prefix: "abc" }));
  assert.equal(runner.setting("focus"), null);
  assert.throws(
    () => runner.setRepositoryActionPermission({ id: crypto.randomUUID(), mode: "auto-allow" }),
    (error) => error instanceof SessionError && /Unknown repository/.test(error.message),
  );
  for (const input of [
    { id: repository.id, mode: true },
    { id: "invalid", mode: "auto-allow" },
    { id: repository.id, mode: "auto-allow", path: project },
  ])
    assert.throws(() => runner.setRepositoryActionPermission(input as never));
  assert.throws(() =>
    runner.setSetting({
      key: `repository:${repository.id}:action-permission`,
      value: "auto-allow",
    } as never),
  );
  assert.equal(runner.repositories()[0].actionPermissionMode, "ask");
  runner.setSetting({ key: "focus", value: { repository: repository.id } });
  assert.deepEqual(runner.setting("focus"), { repository: repository.id });
  assert.throws(() => runner.setSetting({ key: "panels", value: "x".repeat(20_000) }));
  await runner.shutdown();
});

test("running and resumed Pi, Claude and Antigravity workers use their own repository’s current action permission", async (t) => {
  const { projects, profile } = threeRepositories(t);
  const contexts = new Map<string, SessionContext>();
  const scenario: Scenario = async (spec, context) => {
    contexts.set(spec.taskId, context);
  };
  const backends = ["pi", "claude", "antigravity"] as const;
  const adapters = backends.map((backend) => offlineAdapter(backend, scenario));
  const runner = new TaskRunner(profile, adapters);
  await runner.discover();
  const trusted = await runner.registerRepository(projects[0]);
  const other = await runner.registerRepository(projects[1]);
  const start = (repositoryId: string, backend: (typeof backends)[number]) =>
    runner.startTask({ ...selection, backend, repositoryId, brief: backend, base: "main" });
  const trustedTasks = await Promise.all(backends.map((backend) => start(trusted.id, backend)));
  const unrelated = await start(other.id, "pi");
  runner.setSetting({ key: "focus", value: trusted.id });
  const offer = {
    kind: "permission",
    id: "tool",
    revision: 1,
    tool: "Bash",
    detail: "pwd",
  } as const;
  const pending = trustedTasks.map((task) => contexts.get(task.id)?.request(offer));
  const askUnrelated = contexts.get(unrelated.id)?.request(offer);
  const find = (id: string) => runner.list().find((task) => task.id === id);
  runner.setRepositoryActionPermission({ id: trusted.id, mode: "auto-allow" });
  for (const task of trustedTasks) {
    const ctx = contexts.get(task.id);
    assert.ok(ctx);
    const before = find(task.id)?.conversation;
    assert.ok(before);
    assert.deepEqual(before.offers, [offer]);
    const fresh = { ...offer, id: "fresh" };
    assert.deepEqual(await ctx.request(fresh), {
      kind: "permission",
      id: fresh.id,
      revision: 1,
      allow: true,
    });
    assert.deepEqual(find(task.id)?.conversation?.offers, [offer]);
    runner.respond({
      session: before.session,
      answer: { kind: "permission", id: offer.id, revision: 1, allow: false },
    });
    assert.equal(find(task.id)?.state, "active");
  }
  for (const decision of pending) assert.equal((await decision)?.kind, "permission");
  assert.deepEqual(find(unrelated.id)?.conversation?.offers, [offer]);

  runner.setRepositoryActionPermission({ id: trusted.id, mode: "ask" });
  const [pi] = trustedTasks;
  const revoked = { ...offer, revision: 2 };
  const decision = contexts.get(pi.id)?.request(revoked);
  assert.deepEqual(find(pi.id)?.conversation?.offers, [revoked]);
  await runner.shutdown();
  assert.equal(await decision, undefined);
  assert.equal(await askUnrelated, undefined);

  const restarted = new TaskRunner(profile, adapters);
  assert.equal(restarted.repositories()[0].actionPermissionMode, "ask");
  for (const task of trustedTasks)
    await restarted.resume({ taskId: task.id, generation: 1, text: "Continue" });
  const resumedContext = contexts.get(pi.id);
  assert.ok(resumedContext);
  const restored = resumedContext.request(offer);
  assert.deepEqual(restarted.list().find(({ id }) => id === pi.id)?.conversation?.offers, [offer]);
  resumedContext.withdraw(offer.id, 1);
  assert.equal(await restored, undefined);
  restarted.setRepositoryActionPermission({ id: trusted.id, mode: "auto-allow" });
  for (const task of trustedTasks) {
    assert.deepEqual(await contexts.get(task.id)?.request(revoked), {
      kind: "permission",
      id: revoked.id,
      revision: 2,
      allow: true,
    });
    const resumed = restarted.list().find(({ id }) => id === task.id);
    assert.equal(resumed?.generation, 2);
    assert.equal(resumed.state, "active");
    assert.deepEqual(resumed.conversation?.offers, []);
  }
  await restarted.shutdown();
});

test("the working branch is checked before it is saved, and clearing it detects again", async (t) => {
  const { project, profile } = gitFixture(t);
  const { remote, teammate } = localRemote(project);
  git(teammate, "push", "-q", "origin", "main:development");
  let changes = 0;
  const runner = new TaskRunner(profile, [offlineAdapter("pi", async () => {})], () => changes++);
  const { id, branch } = await runner.registerRepository(project);
  assert.equal(branch, "main");
  // One for the repository, one for its branch.
  assert.equal(changes, 2);
  const stored = () => runner.repositories()[0]?.branch;
  await runner.setRepositoryBranch({ id, branch: "origin/development" });
  assert.equal(stored(), "development");
  assert.equal(changes, 3);
  await assert.rejects(
    runner.setRepositoryBranch({ id, branch: "nowhere" }),
    /There is no branch "nowhere" in this repository or on origin\./,
  );
  await runner.setRepositoryBranch({ id, branch: null });
  assert.equal(stored(), "main");
  // Nothing names a default once the remote is gone: the stored branch stays.
  await runner.setRepositoryBranch({ id, branch: "development" });
  git(project, "remote", "set-head", "origin", "--delete");
  renameSync(remote, `${remote} gone`);
  await assert.rejects(runner.setRepositoryBranch({ id, branch: null }), /Type the branch to use/);
  assert.equal(stored(), "development");
  await runner.shutdown();
});

test("registering a folder that is not a repository root is refused", async (t) => {
  const { project, profile } = gitFixture(t);
  const runner = new TaskRunner(profile, [offlineAdapter("pi", async () => {})]);
  await runner.discover();
  const plain = join(profile, "plain");
  const nested = join(project, "nested");
  mkdirSync(plain);
  mkdirSync(nested);
  await assert.rejects(runner.registerRepository(plain), SessionError);
  await assert.rejects(runner.registerRepository(nested), /inside the repository/);
  assert.equal(runner.repositories().length, 0);
  await runner.shutdown();
});

test("a change summary appears once a turn ends and is absent before", async (t) => {
  const { project, profile } = gitFixture(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", async (spec) => {
      assert.ok(spec.worktree);
      writeFileSync(join(spec.worktree, "added.txt"), "one\ntwo\n");
      await gate;
    }),
  ]);
  await runner.discover();
  await runner.start({ project, base: "main", ...selection, brief: "Edit" });
  assert.equal(runner.list()[0].diff, undefined);
  release();
  for (let i = 0; i < 50 && !runner.list()[0].diff; i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(runner.list()[0].diff, {
    files: [{ path: "added.txt", added: 2, removed: 0 }],
    more: 0,
    added: 2,
    removed: 0,
    git: { branch: "edit", ahead: false, dirty: true, pushed: false },
  });
  await runner.shutdown();
});

test("a turn that ends while a refresh is in flight is still counted", async (t) => {
  const { project, profile } = gitFixture(t);
  // A git shim holds the first refresh's numstat diff after reading it.
  const bin = join(profile, "bin");
  const hold = join(profile, "hold");
  const seen = join(profile, "seen");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in *" --numstat "*) if [ -e '${hold}' ]; then
  '${real}' "$@" > '${profile}/out'; code=$?; touch '${seen}'
  while [ -e '${hold}' ]; do sleep 0.02; done
  cat '${profile}/out'; exit $code
fi;; esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  let worker: { worktree: string; context: SessionContext } | undefined;
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", async (spec, context) => {
      assert.ok(spec.worktree);
      writeFileSync(join(spec.worktree, "a.txt"), "a\n");
      writeFileSync(hold, "");
      worker = { worktree: spec.worktree, context };
    }),
  ]);
  await runner.discover();
  await runner.start({ project, base: "main", ...selection, brief: "Edit" });
  // The turn-end refresh is now held; the task's last edit and end land behind it.
  for (let i = 0; i < 100 && !existsSync(seen); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(worker && existsSync(seen));
  writeFileSync(join(worker.worktree, "late.txt"), "late\n");
  worker.context.emit({ type: "end", state: "completed" });
  assert.equal(runner.list()[0].state, "completed");
  rmSync(hold);
  const files = () => runner.list()[0].diff?.files.map((file) => file.path);
  for (let i = 0; i < 100 && !files()?.includes("late.txt"); i++)
    await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(files(), ["a.txt", "late.txt"]);
  await runner.shutdown();
});

const candidate = (id: string, over: Partial<OverlapCandidate> = {}): OverlapCandidate => ({
  id,
  key: id.toUpperCase(),
  project: "/repo",
  readOnly: false,
  state: "active",
  ...over,
});

test("overlaps need one running editing task and a shared file in the same repository", () => {
  const paths = new Map([
    ["a", ["x.ts", "y.ts"]],
    ["b", ["y.ts"]],
    ["c", ["y.ts"]],
  ]);
  const flagged = (a: OverlapCandidate, b: OverlapCandidate) =>
    [...overlapsFor([a, b], paths).keys()].sort();
  const run = candidate("a");
  assert.deepEqual(flagged(run, candidate("b")), ["a", "b"]);
  assert.deepEqual(flagged(run, candidate("b", { state: "completed" })), ["a", "b"]);
  assert.deepEqual(flagged(run, candidate("b", { project: "/other" })), []);
  assert.deepEqual(flagged(run, candidate("b", { readOnly: true })), []);
  for (const state of ["failed", "stopped", "interrupted"] as const)
    assert.deepEqual(flagged(run, candidate("b", { state })), []);
  assert.deepEqual(
    flagged(candidate("a", { state: "completed" }), candidate("b", { state: "completed" })),
    [],
  );
  const both = overlapsFor([run, candidate("b"), candidate("c")], paths);
  assert.deepEqual(both.get("a"), [
    { key: "B", files: ["y.ts"], more: 0 },
    { key: "C", files: ["y.ts"], more: 0 },
  ]);
});

test("overlaps list three shared files and count the rest", () => {
  const many = ["1", "2", "3", "4", "5"].map((n) => `f${n}.ts`);
  const result = overlapsFor(
    [candidate("a"), candidate("b")],
    new Map([
      ["a", many],
      ["b", many],
    ]),
  );
  assert.deepEqual(result.get("a"), [{ key: "B", files: ["f1.ts", "f2.ts", "f3.ts"], more: 2 }]);
});

test("a file created in two worktrees mid-turn is flagged by the 60 s tick, and shutdown clears it", async (t) => {
  const { project, profile } = gitFixture(t);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", async (spec) => {
      assert.ok(spec.worktree);
      writeFileSync(join(spec.worktree, "shared.txt"), "same\n");
      await gate;
    }),
  ]);
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  await runner.discover();
  await runner.start({ project, base: "main", ...selection, brief: "One" });
  await runner.start({ project, base: "main", ...selection, brief: "Two" });
  assert.equal(runner.list()[0].overlaps, undefined);
  for (let i = 0; i < 100 && !runner.list()[0].overlaps; i++) {
    mock.timers.tick(60000);
    await new Promise((r) => setTimeout(r, 20));
  }
  const [first, second] = runner.list();
  assert.deepEqual(first.overlaps, [{ key: second.key, files: ["shared.txt"], more: 0 }]);
  assert.deepEqual(second.overlaps, [{ key: first.key, files: ["shared.txt"], more: 0 }]);
  release();
  await runner.shutdown();
});

test("a read-only turn saves its final text, not an interim line", async (t) => {
  const { project, profile } = gitFixture(t);
  let turn = 0;
  const adapter = offlineAdapter("pi", async (_spec, context) => {
    if (turn++ === 0) {
      context.emit({ type: "text", text: "Looking." });
      context.emit({ type: "activity", text: "Reading notes.txt" });
      context.emit({ type: "text", text: "The final answer." });
    } else {
      context.emit({ type: "text", text: "Checking more." });
      context.emit({ type: "activity", text: "Reading again" });
    }
  });
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  await runner.start({ ...selection, project, readOnly: true, base: "HEAD", brief: "Explain" });
  await nextTurn();
  assert.equal(runner.list()[0].answer, "The final answer.");
  const { conversation } = runner.list()[0];
  assert.ok(conversation?.reply);
  runner.respond({
    session: conversation.session,
    answer: { ...conversation.reply, kind: "question", text: "More" },
  });
  await nextTurn();
  // An interim line before a tool call never replaces the saved answer.
  assert.equal(runner.list()[0].answer, "The final answer.");
  await runner.shutdown();
});

test("close ends a live or interrupted task and keeps its worktree", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi", async (_spec, context) => {
    context.emit({ type: "text", text: "Notes" });
  });
  const first = new TaskRunner(profile, [adapter]);
  await first.discover();
  const details = { ...selection, project, readOnly: true, base: "HEAD" };
  const live = await first.start({ ...details, brief: "Live" });
  await first.start({ ...details, brief: "Gone" });
  await nextTurn();
  const worktrees = first.list().map((task) => task.id);
  assert.equal(first.list().find((task) => task.id === live.id)?.state, "active");
  await assert.rejects(first.close({ taskId: live.id, generation: 9, outcome: "done" }), /changed/);
  await first.close({ taskId: live.id, generation: 1, outcome: "done" });
  assert.equal(first.list().find((task) => task.id === live.id)?.state, "completed");
  assert.equal(first.list().find((task) => task.id === live.id)?.conversation, undefined);
  // A stale Drop after Done must not reopen the outcome.
  await assert.rejects(
    first.close({ taskId: live.id, generation: 1, outcome: "drop" }),
    /already closed/,
  );
  assert.equal(first.list().find((task) => task.id === live.id)?.state, "completed");
  await first.shutdown();
  const restarted = new TaskRunner(profile, [adapter]);
  const [gone] = restarted.list().filter((task) => task.state === "interrupted");
  assert.ok(gone);
  assert.equal(gone.brief, "Gone");
  await restarted.close({ taskId: gone.id, generation: 1, outcome: "drop" });
  assert.equal(restarted.list().find((task) => task.id === gone.id)?.state, "stopped");
  assert.equal(git(project, "worktree", "list").split("\n").length, worktrees.length + 1);
  await restarted.shutdown();
});

test("resume with text sends the reply as the first prompt of the new session", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const adapter = offlineAdapter("pi", async (_spec, context, text) => {
    prompts.push(text);
    context.emit({ type: "text", text: "Notes" });
  });
  const first = new TaskRunner(profile, [adapter]);
  await first.discover();
  const task = await first.start({
    ...selection,
    project,
    readOnly: true,
    base: "HEAD",
    brief: "Explain",
  });
  await nextTurn();
  await first.shutdown();
  const restarted = new TaskRunner(profile, [adapter]);
  await assert.rejects(
    restarted.resume({ taskId: task.id, generation: 1, text: "/exit" }),
    /plain text/,
  );
  assert.equal(prompts.length, 1);
  assert.equal(restarted.list()[0].state, "interrupted");
  assert.equal(restarted.list()[0].generation, 1);
  await restarted.resume({ taskId: task.id, generation: 1, text: "Go deeper" });
  await nextTurn();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Go deeper$/);
  assert.equal(restarted.list()[0].generation, 2);
  await restarted.shutdown();
});

test("TaskRunner publishes only successful current attachment turns and retains detached latest images", {
  timeout: 15000,
}, async (t) => {
  const { project, profile } = gitFixture(t);
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  writeFileSync(join(project, "preview.png"), image);
  git(project, "add", "preview.png");
  git(project, "commit", "-qm", "Add fixture image", "--", "preview.png");
  let context: SessionContext | undefined;
  let late: Promise<AttachmentReceipt> | undefined;
  let source = "";
  const adapter = offlineAdapter("pi", async (spec, ctx, message) => {
    assert.equal(spec.role, "worker");
    assert.equal(spec.readOnly, true);
    context = ctx;
    source = join(spec.worktree, "preview.png");
    const text = message.split("\n").at(-1);
    assert.ok(ctx.attachImage);
    const attach = (caption: string) => ctx.attachImage?.({ path: "preview.png", caption });
    if (text === "text only") {
      assert.equal((await ctx.attachImage({ path: "../preview.png" })).ok, false);
      ctx.emit({ type: "text", text: "Text after an invalid attachment" });
      return;
    }
    if (text === "late") {
      late = ctx.attachImage({ path: "preview.png", caption: "Too late" });
      return;
    }
    assert.ok((await attach(text ?? "Initial"))?.ok);
    if (text === "initial") {
      for (let i = 1; i < attachmentLimits.count; i++)
        assert.ok((await attach(`Preview ${i + 1}`))?.ok);
      assert.deepEqual(await attach("Overflow"), {
        ok: false,
        error: "Attach at most 4 images per turn.",
      });
    }
    if (text === "fail") throw new Error("provider failure after successful snapshot");
    if (text === "cancel") {
      late = ctx.attachImage({ path: "preview.png", caption: "Cancelled" });
      await new Promise<void>((resolve) =>
        ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }
  });
  const launch = async () => {
    const runner = new TaskRunner(profile, [
      adapter,
      offlineAdapter("antigravity", async (_, ctx) => {
        assert.equal(ctx.attachImage, undefined);
      }),
    ]);
    await runner.discover();
    return runner;
  };
  const wait = async (ready: () => unknown) => {
    for (let i = 0; i < 200 && !ready(); i++) await sleep(10);
    assert.ok(ready());
  };
  let runner = await launch();
  const task = await runner.start({
    ...selection,
    project,
    readOnly: true,
    base: "main",
    brief: "initial",
  });
  const current = () => runner.list().find(({ id }) => id === task.id);
  const ready = () => current()?.conversation?.reply;
  function reply(text: string) {
    const view = current()?.conversation;
    assert.ok(view?.reply);
    runner.respond({ session: view.session, answer: { ...view.reply, kind: "question", text } });
  }
  await wait(ready);
  const initial = current()?.attachments;
  assert.equal(initial?.length, attachmentLimits.count);
  assert.deepEqual(current()?.conversation?.attachments, initial);
  assert.equal(current()?.conversation?.text, "");
  assert.equal(current()?.answerHasAttachments, true);
  assert.deepEqual(await context?.attachImage?.({ path: "preview.png" }), {
    ok: false,
    error: "No active turn for this attachment.",
  });
  assert.ok(initial?.[0]);
  const lookup = { taskId: task.id, id: initial[0].id };
  const other = await runner.start({
    ...selection,
    backend: "antigravity",
    project,
    base: "main",
    brief: "Other task",
  });
  assert.equal(runner.readAttachment({ ...lookup, taskId: other.id }), null);
  assert.throws(() => runner.readAttachment({ ...lookup, id: "../preview.png" }));
  assert.doesNotMatch(JSON.stringify(current()), /base64|"bytes"/);

  reply("text only");
  await wait(ready);
  assert.equal(current()?.conversation?.attachments, undefined);
  assert.equal(current()?.answerHasAttachments, undefined);
  assert.deepEqual(current()?.attachments, initial);
  reply("late");
  await wait(ready);
  assert.deepEqual(await late, { ok: false, error: "No active turn for this attachment." });
  assert.deepEqual(current()?.attachments, initial);

  reply("replace");
  await wait(ready);
  const retained = current()?.attachments;
  assert.deepEqual(
    retained?.map(({ caption }) => caption),
    ["replace"],
  );
  assert.equal(runner.readAttachment(lookup), null);
  reply("fail");
  await wait(() => current()?.state === "failed");
  assert.deepEqual(current()?.attachments, retained);
  const stale = context;
  late = undefined;
  await runner.resume({ taskId: task.id, generation: 1, text: "cancel" });
  await wait(() => current()?.generation === 2 && !!late && context !== stale);
  assert.deepEqual(await stale?.attachImage?.({ path: "preview.png" }), {
    ok: false,
    error: "No active turn for this attachment.",
  });
  const view = current()?.conversation;
  assert.ok(view);
  await runner.control({ session: view.session, action: "stop" });
  assert.deepEqual(current()?.attachments, retained);
  rmSync(source);
  await runner.shutdown();
  runner = await launch();
  try {
    assert.deepEqual(current()?.attachments, retained);
    assert.ok(retained?.[0]);
    assert.deepEqual(
      runner.readAttachment({ ...lookup, id: retained[0].id }),
      Uint8Array.from(image),
    );
  } finally {
    await runner.shutdown();
  }
});

test("shutdown while the worktree is being prepared reports shutdown, not a closed store", async (t) => {
  const { project, profile } = gitFixture(t);
  const runner = new TaskRunner(profile, [offlineAdapter("pi")]);
  await runner.discover();
  const { id: repositoryId } = await runner.registerRepository(project);
  const started = runner.startTask({ ...selection, repositoryId, base: "main", brief: "Late" });
  const worktrees = join(profile, "worktrees");
  // Wait until prepareTask has created the task folder, then shut down mid-checkout.
  while (!existsSync(worktrees) || !readdirSync(worktrees).length) await nextTurn();
  await Promise.all([assert.rejects(started, /Aetheris is shutting down/), runner.shutdown()]);
});

test("openLink returns only an https link found in the task's reply or saved answer", async (t) => {
  const link = "https://github.com/example/notes/pull/7";
  const { runner, profile, question } = await answered(t, async (_spec, context) =>
    context.emit({ type: "text", text: `Opened ${link}. See http://example.com/x too.` }),
  );
  const open = (taskId: string, url: string) => runner.openLink({ taskId, url });
  assert.equal(open(question.id, link), link);
  assert.throws(() => open(question.id, "http://example.com/x"), /https/);
  assert.throws(
    () => open(question.id, "https://github.com/example/notes/pull/8"),
    /isn't in the task's report/,
  );
  assert.throws(() => open(crypto.randomUUID(), link), /isn't in the task's report/);
  await runner.shutdown();
  const restarted = new TaskRunner(profile, []);
  assert.equal(restarted.openLink({ taskId: question.id, url: link }), link);
  await restarted.shutdown();
});

test("a permission asked after an attached image keeps the last message", async (t) => {
  const { project, profile } = gitFixture(t);
  const image = await sharp({ create: { width: 10, height: 10, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  writeFileSync(join(project, "preview.png"), image);
  git(project, "add", "preview.png");
  git(project, "commit", "-qm", "Add fixture image", "--", "preview.png");
  let context: SessionContext | undefined;
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", async (_spec, ctx) => {
      context = ctx;
      assert.ok((await ctx.attachImage?.({ path: "preview.png" }))?.ok);
      ctx.emit({ type: "text", text: "See the screenshot." });
    }),
  ]);
  await runner.discover();
  await runner.start({ ...selection, project, base: "main", brief: "Show it" });
  const view = () => runner.list()[0].conversation;
  for (let i = 0; i < 200 && !view()?.reply; i++) await sleep(10);
  assert.ok(view()?.attachments);
  // A background helper asks after the turn has ended.
  void context?.request({ kind: "permission", id: "p", revision: 1, tool: "Edit", detail: "a" });
  await nextTurn();
  assert.equal(view()?.offers[0]?.kind, "permission");
  assert.equal(view()?.text, "See the screenshot.");
  await runner.shutdown();
});

test("shutdown starts no diff read for the sessions it closes", async (t) => {
  const { project, profile } = gitFixture(t);
  const log = join(profile, "filtered");
  let worktree: string | undefined;
  const adapter = offlineAdapter("pi", async (spec, context) => {
    worktree = spec.worktree;
    await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve()));
  });
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  await runner.start({ ...selection, project, base: "main", brief: "Edit" });
  // A clean filter runs when a diff read looks at the edited file, so its log records a read.
  git(project, "config", "filter.seen.clean", `echo x >> "${log}"; cat`);
  writeFileSync(join(project, ".git/info/attributes"), "notes.txt filter=seen\n");
  assert.ok(worktree);
  writeFileSync(join(worktree, "notes.txt"), "edited");
  await runner.shutdown();
  assert.equal(existsSync(log), false);
});

// An editing task on its own adapter, and runners that reopen the same profile like a relaunch.
function cardFixture(t: Parameters<typeof gitFixture>[0]) {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const contexts: SessionContext[] = [];
  let turn: (context: SessionContext, text: string, spec: SessionSpec) => Promise<void> =
    async () => undefined;
  const adapter = offlineAdapter("pi", async (spec, context, text) => {
    prompts.push(text);
    contexts.push(context);
    await turn(context, text, spec);
  });
  let opened = 0;
  const open = adapter.open;
  adapter.open = (...args) => {
    opened++;
    return open(...args);
  };
  let runner: TaskRunner | undefined;
  t.after(() => runner?.shutdown().catch(() => {}));
  return {
    project,
    profile,
    adapter,
    prompts,
    opened: () => opened,
    last: () => contexts[contexts.length - 1],
    scenario(next: typeof turn) {
      turn = next;
    },
    async launch() {
      runner = new TaskRunner(profile, [adapter]);
      await runner.discover();
      return runner;
    },
    async relaunch() {
      await runner?.shutdown();
      return this.launch();
    },
    async start(brief = "Edit", readOnly = false) {
      assert.ok(runner);
      const task = await runner.start({ ...selection, project, base: "main", readOnly, brief });
      await nextTurn();
      return task.id;
    },
  };
}
const forever = (context: SessionContext) =>
  new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve()));
const taskOf = (runner: TaskRunner, id: string) => {
  const task = runner.list().find((t) => t.id === id);
  assert.ok(task);
  return task;
};
const history = (runner: TaskRunner, id: string) =>
  runner
    .listCards(id)
    .map((c) => [c.ref.replace(/^[0-9a-f-]{36}:/, "chat:"), c.kind, c.answer ?? null])
    .reverse();
async function until(done: () => boolean) {
  for (let i = 0; i < 500 && !done(); i++) await sleep(10);
  assert.ok(done());
}
const PR = "https://github.com/example/notes/pull/7";

test("a delivered report, its link and files survive a relaunch without a new turn", async (t) => {
  const fx = cardFixture(t);
  const key = `sk-${"a1".repeat(10)}`;
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.role === "worker");
    writeFileSync(join(spec.worktree, "notes.txt"), "edited\n");
    context.emit({ type: "text", text: `Opened ${PR} with ${key}.` });
  });
  const first = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(first, id).diff);

  const second = await fx.relaunch();
  const task = taskOf(second, id);
  assert.equal(task.state, "interrupted");
  assert.equal(task.saved?.text, `Opened ${PR} with [credential].`);
  assert.ok(task.saved?.reply);
  assert.deepEqual(
    task.cards?.map(({ kind, hidden }) => [kind, hidden]),
    [["reply", false]],
  );
  assert.deepEqual(
    task.diff?.files.map((f) => f.path),
    ["notes.txt"],
  );
  assert.equal(task.issue, undefined);
  assert.equal(fx.opened(), 1);
  assert.ok(!JSON.stringify(second.listCards(id)).includes(key));
  assert.equal(second.openLink({ taskId: id, url: PR }), PR);

  // The startup read refreshes the saved report's files.
  const store = new TaskStore(fx.profile);
  const worktree = store.get(id)?.worktree;
  store.close();
  assert.ok(worktree);
  writeFileSync(join(worktree, "more.txt"), "new\n");
  const third = await fx.relaunch();
  await until(() => taskOf(third, id).diff?.files.length === 2);

  third.hideCards({ cards: [{ taskId: id, ref: task.cards?.[0].ref ?? "" }], hidden: true });
  third.saveDraft({ key: `card:${id}:${task.cards?.[0].ref}`, value: { text: "half" } });
  third.saveDraft({ key: "entries", value: [{ brief: "typed" }] });
  const fourth = await fx.relaunch();
  assert.equal(taskOf(fourth, id).cards?.[0].hidden, true);
  assert.equal(Object.keys(fourth.drafts()).length, 2);

  await fourth.close({ taskId: id, generation: 1, outcome: "done" });
  assert.equal(taskOf(fourth, id).cards, undefined);
  assert.equal(taskOf(fourth, id).saved, undefined);
  assert.equal(taskOf(fourth, id).state, "completed");
  assert.equal(typeof taskOf(fourth, id).endedAt, "number");
  assert.deepEqual(history(fourth, id), [["chat:1", "reply", "Closed as done"]]);
  await assert.rejects(
    fourth.close({ taskId: id, generation: 1, outcome: "drop" }),
    /already closed/,
  );
  // The sweep drops the drafts of closed cards only.
  const fifth = await fx.relaunch();
  assert.deepEqual(Object.keys(fifth.drafts()), ["entries"]);
  assert.equal(fifth.openLink({ taskId: id, url: PR }), PR);
});

test("only the newest report's link opens", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context, text) =>
    context.emit({ type: "text", text: text === "Edit" ? `Opened ${PR}.` : "Nothing new." }),
  );
  const first = await fx.launch();
  const id = await fx.start();
  const view = taskOf(first, id).conversation;
  assert.ok(view?.reply);
  first.respond({
    session: view.session,
    answer: { ...view.reply, kind: "question", text: `Again, token=hunter2` },
  });
  await nextTurn();
  assert.deepEqual(history(first, id), [
    ["chat:1", "reply", "Again, token=[masked]"],
    ["chat:2", "reply", null],
  ]);
  const second = await fx.relaunch();
  assert.throws(() => second.openLink({ taskId: id, url: PR }), /isn't in the task's report/);
});

test("a question open at a quit comes back and resumes with its words", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context, text) => {
    if (text !== "Edit") return context.emit({ type: "text", text: "Noted." });
    await context.request({
      kind: "question",
      id: "tool-0",
      revision: 1,
      text: "Which dates?\nPick one.",
      options: [{ label: "All" }],
    });
  });
  await fx.launch();
  const id = await fx.start();

  const second = await fx.relaunch();
  const task = taskOf(second, id);
  assert.equal(task.state, "interrupted");
  assert.deepEqual(
    task.saved?.offers.map((o) => [o.kind, o.id]),
    [["question", "tool-0"]],
  );
  assert.deepEqual(
    task.cards?.map((c) => c.kind),
    ["question"],
  );
  await second.resume({ taskId: id, generation: 1, text: "The last week", card: "tool-0:1" });
  await nextTurn();
  assert.equal(fx.prompts[1], 'You asked "Which dates?". My answer: The last week');
  assert.deepEqual(history(second, id), [
    ["tool-0:1", "question", "The last week"],
    ["chat:2", "reply", null],
  ]);
});

test("a second step resumes with the earlier answers, and plain words when too long", async (t) => {
  const fx = cardFixture(t);
  const step = (context: SessionContext, index: 1 | 2) =>
    context.request({
      kind: "question",
      id: `tool-${index - 1}`,
      revision: 1,
      text: index === 1 ? "Keep the dates?" : "Which notes?",
      step: { index, total: 2 },
    });
  fx.scenario(async (context, text) => {
    if (!text.startsWith("Edit")) return context.emit({ type: "text", text: "Noted." });
    await step(context, 1);
    await step(context, 2);
  });
  const first = await fx.launch();
  const ids = [await fx.start("Edit one"), await fx.start("Edit two")];
  for (const id of ids) {
    const view = taskOf(first, id).conversation;
    assert.ok(view);
    first.respond({
      session: view.session,
      answer: { id: "tool-0", revision: 1, kind: "question", text: "Keep" },
    });
    await nextTurn();
  }

  const second = await fx.relaunch();
  await second.resume({ taskId: ids[0], generation: 1, text: "Today", card: "tool-1:1" });
  await nextTurn();
  assert.equal(
    fx.prompts[2],
    'You asked "Keep the dates?". My answer: Keep\nYou asked "Which notes?". My answer: Today',
  );
  const long = "x".repeat(8000);
  await second.resume({ taskId: ids[1], generation: 1, text: long, card: "tool-1:1" });
  await nextTurn();
  assert.equal(fx.prompts[3], long);
});

test("answered requests keep their answer, and a repeated id marks only its own run", async (t) => {
  const fx = cardFixture(t);
  const edit = { kind: "permission", id: "edit", revision: 1, tool: "Edit" } as const;
  fx.scenario(async (context) => {
    await context.request({ ...edit, detail: "notes.txt" });
    await forever(context);
  });
  await fx.launch();
  const id = await fx.start();

  const second = await fx.relaunch();
  const cut = taskOf(second, id);
  assert.equal(
    cut.issue,
    "This turn was cut off when Aetheris stopped. It was waiting for your permission to use Edit.",
  );
  assert.equal(cut.saved, undefined);
  assert.deepEqual(
    cut.cards?.map((c) => [c.ref, c.kind]),
    [["end:1", "end"]],
  );
  await second.resume({ taskId: id, generation: 1, text: "Go on", card: "end:1" });
  await nextTurn();
  assert.equal(fx.prompts[1], "Go on");
  const view = taskOf(second, id).conversation;
  assert.ok(view);
  second.respond({
    session: view.session,
    answer: { id: "edit", revision: 1, kind: "permission", allow: true },
  });
  await nextTurn();
  assert.deepEqual(history(second, id), [
    ["edit:1", "permission", null],
    ["end:1", "end", "Go on"],
    ["edit:1", "permission", "Allowed"],
  ]);
  const ask = fx.last().request({ ...edit, id: "second", detail: "more.txt" });
  second.respond({
    session: view.session,
    answer: { id: "second", revision: 1, kind: "permission", allow: false, message: "Not that" },
  });
  await ask;
  assert.equal(history(second, id).at(-1)?.[2], "Denied: Not that");
});

test("a turn cut off by a quit leaves one card that waits", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => {
    context.emit({ type: "text", text: "Working." });
    await forever(context);
  });
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  assert.equal(taskOf(second, id).issue, "This turn was cut off when Aetheris stopped.");
  assert.deepEqual(history(second, id), [["end:1", "end", null]]);
  await second.close({ taskId: id, generation: 1, outcome: "drop" });
  assert.deepEqual(history(second, id), [["end:1", "end", "Dropped"]]);
  assert.equal(taskOf(second, id).issue, undefined);
});

test("a turn nobody prompted that fails puts its cause on the card", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Done." }));
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  fx.last().turn(async () => {
    throw new SessionError(`The usage limit was reached for sk-${"a1".repeat(10)}.`);
  });
  await until(() => taskOf(runner, id).state === "failed");
  const cause = "The usage limit was reached for [credential].";
  assert.equal(taskOf(runner, id).issue, cause);
  assert.deepEqual(
    runner.listCards(id).map((card) => [card.kind, card.kind === "end" ? card.text : ""]),
    [
      ["end", cause],
      ["reply", ""],
    ],
  );
});

test("unsent text after a failed turn is stored on the card that Continue sends", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Done." }));
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  const held = `card:${id}:${replyRef(runner, id)}`;
  fx.last().turn(async () => {
    throw new SessionError("The usage limit was reached.");
  });
  await until(() => taskOf(runner, id).state === "failed");
  const words = settleWords(
    { cards: { [held]: { text: "half a reply" } }, unsent: { [id]: "typed to the worker" } },
    runner.list(),
  );
  const key = cardKey(id, "end:1");
  assert.deepEqual(words, {
    cards: { [key]: { text: "typed to the worker\nhalf a reply" } },
    unsent: {},
  });
  runner.saveDraft({ key, value: words.cards[key] });
  const second = await fx.relaunch();
  assert.deepEqual(second.drafts()[key], words.cards[key]);
});

test("Stop answers the lines that still waited, keeps the task, and a slash is refused", async (t) => {
  const fx = cardFixture(t);
  let release = () => {};
  const sent: string[] = [];
  withSession(fx, {
    async intervene(_action, _text, line) {
      sent.push(line);
    },
    async interrupt() {
      release();
      return sent;
    },
  });
  fx.scenario(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const runner = await fx.launch();
  const id = await fx.start();
  const session = taskOf(runner, id).conversation?.session;
  assert.ok(session);
  await assert.rejects(
    runner.control({ session, action: "steer", text: " /approve" }),
    /Reply in plain text/,
  );
  assert.deepEqual(await runner.control({ session, action: "steer", text: "Use this" }), []);
  const cancelled = await runner.control({ session, action: "stop" });
  assert.deepEqual(cancelled, ["Use this"]);
  await nextTurn();
  const task = taskOf(runner, id);
  assert.equal(task.state, "active");
  assert.equal(task.conversation?.stopped, true);
  assert.equal(task.conversation?.lines, undefined);
  const words = settleWords({ cards: {}, unsent: { [id]: cancelled.join("\n") } }, runner.list());
  assert.deepEqual(words.cards, { [cardKey(id, replyRef(runner, id))]: { text: "Use this" } });
});

const replyRef = (runner: TaskRunner, id: string) => {
  const reply = taskOf(runner, id).conversation?.reply;
  assert.ok(reply);
  return cardRef(reply);
};
const openRefs = (runner: TaskRunner, id: string) => taskOf(runner, id).cards?.map((c) => c.ref);
const replies = (runner: TaskRunner, id: string) =>
  runner
    .listCards(id)
    .map((c) => [c.kind, c.text, c.closedAt === undefined, c.answer ?? null])
    .reverse();
// Methods the offline session lacks, added before the runner opens it.
function withSession(fx: ReturnType<typeof cardFixture>, more: Partial<ModelSession>) {
  const open = fx.adapter.open;
  fx.adapter.open = async (...args) => ({ ...(await open(...args)), ...more });
}

test("an unprompted turn keeps the reply card, its draft and its totals", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.role === "worker");
    writeFileSync(join(spec.worktree, "notes.txt"), "edited\n");
    context.emit({ type: "text", text: "Report" });
  });
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(runner, id).diff);
  const ref = replyRef(runner, id);
  const key = `card:${id}:${ref}`;
  runner.saveDraft({ key, value: "half a reply" });

  let release = () => {};
  const context = fx.last();
  context.turn(async () => {
    await context.request({
      kind: "permission",
      id: "edit",
      revision: 1,
      tool: "Edit",
      detail: "notes.txt",
    });
    context.emit({ type: "text", text: "The helper is done." });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  assert.equal(taskOf(runner, id).conversation?.reply, undefined);
  assert.deepEqual(openRefs(runner, id), [ref, "edit:1"]);
  const session = taskOf(runner, id).conversation?.session;
  assert.ok(session);
  runner.respond({ session, answer: { kind: "permission", id: "edit", revision: 1, allow: true } });
  await nextTurn();
  assert.deepEqual(openRefs(runner, id), [ref]);

  release();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  assert.equal(replyRef(runner, id), ref);
  assert.deepEqual(openRefs(runner, id), [ref]);
  const card = runner.listCards(id).find((c) => c.ref === ref);
  assert.equal(card?.text, "The helper is done.");
  // The request ended the text the card had, so that answer got a card of its own.
  assert.deepEqual(
    replies(runner, id).filter(([kind]) => kind === "reply"),
    [
      ["reply", "Report", false, null],
      ["reply", "The helper is done.", true, null],
    ],
  );
  assert.deepEqual(
    card?.diff?.files.map((f) => f.path),
    ["notes.txt"],
  );
  assert.equal(runner.drafts()[key], "half a reply");

  const second = await fx.relaunch();
  assert.equal(taskOf(second, id).saved?.text, "The helper is done.");
  assert.equal(second.drafts()[key], "half a reply");
});

test("new words show a held card again, and a dropped answer keeps a card of its own", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Done." }));
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  const ref = replyRef(runner, id);
  runner.hideCards({ cards: [{ taskId: id, ref }], hidden: true });
  const before = taskOf(runner, id).cards;

  fx.last().turn(async () => {});
  await nextTurn();
  assert.deepEqual(taskOf(runner, id).cards, before);

  const context = fx.last();
  context.turn(async () => context.emit({ type: "text", text: "And checked." }));
  await nextTurn();
  assert.equal(replyRef(runner, id), ref);
  assert.equal(taskOf(runner, id).conversation?.text, "Done.\n\nAnd checked.");
  assert.deepEqual(replies(runner, id), [["reply", "Done.\n\nAnd checked.", true, null]]);

  context.turn(async () => {
    context.emit({ type: "activity", text: "Read" });
    context.emit({ type: "text", text: `Now opened ${PR}.` });
  });
  await nextTurn();
  assert.deepEqual(
    taskOf(runner, id).cards?.map((c) => [c.ref, c.hidden]),
    [[ref, false]],
  );
  assert.deepEqual(replies(runner, id), [
    ["reply", "Done.\n\nAnd checked.", false, null],
    ["reply", `Now opened ${PR}.`, true, null],
  ]);
  const second = await fx.relaunch();
  assert.equal(second.openLink({ taskId: id, url: PR }), PR);
});

test("a line taken after an answer keeps the answer and the line's words", async (t) => {
  const fx = cardFixture(t);
  const key = `sk-${"a1".repeat(10)}`;
  let line: string | undefined;
  withSession(fx, {
    async intervene(_action, _text, sent) {
      line = sent;
    },
  });
  let release = () => {};
  fx.scenario(async (context) => {
    context.emit({ type: "text", text: "First answer." });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    context.emit({ type: "answered" });
    assert.ok(line);
    context.emit({ type: "line", id: line, state: "taken" });
    context.emit({ type: "text", text: "Second answer." });
  });
  const runner = await fx.launch();
  const id = await fx.start();
  const session = taskOf(runner, id).conversation?.session;
  assert.ok(session);
  await runner.control({ session, action: "steer", text: `Use ${key}` });
  assert.deepEqual(taskOf(runner, id).conversation?.lines, ["Use [credential]"]);
  release();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  assert.equal(taskOf(runner, id).conversation?.lines, undefined);
  assert.deepEqual(replies(runner, id), [
    ["reply", "First answer.", false, "Use [credential]"],
    ["reply", "Second answer.", true, null],
  ]);
});

test("the live list is masked, read by revision and ends with its session", async (t) => {
  const fx = cardFixture(t);
  const key = `sk-${"a1".repeat(10)}`;
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.role === "worker");
    context.emit({
      type: "action",
      id: "a",
      detail: { kind: "command", command: `curl -H ${key} ${spec.worktree}/x` },
    });
    context.emit({
      type: "action",
      id: "b",
      detail: { kind: "tool", name: "read", target: `${spec.worktree}/notes.txt` },
    });
    context.emit({ type: "action-end", id: "a" });
    await forever(context);
  });
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => taskOf(runner, id).actions === 3);
  const { actions, rev } = runner.listActions({ taskId: id, since: 0 });
  assert.equal(rev, 3);
  assert.deepEqual(
    actions.map(({ state, detail }) => [state, detail.kind]),
    [
      ["ok", "command"],
      ["running", "tool"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(actions), new RegExp(key));
  assert.deepEqual(actions[1].detail, { kind: "tool", name: "read", target: "notes.txt" });

  fx.last().emit({ type: "end", state: "interrupted" });
  await until(() => taskOf(runner, id).state === "interrupted");
  assert.deepEqual(
    runner.listActions({ taskId: id, since: rev }).actions.map(({ id, state }) => [id, state]),
    [[2, "stopped"]],
  );
});

test("an answer given inside a turn survives its failure", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => {
    context.emit({ type: "text", text: "First answer." });
    context.emit({ type: "answered" });
    throw new SessionError("The usage limit was reached.");
  });
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => taskOf(runner, id).state === "failed");
  assert.deepEqual(
    replies(runner, id).map(([kind, text]) => [kind, text]),
    [
      ["reply", "First answer."],
      ["end", "The usage limit was reached."],
    ],
  );
});

test("a failed turn that added no words stores no second report", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Done." }));
  const runner = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(runner, id).conversation?.reply);
  const context = fx.last();
  context.turn(async () => {
    context.emit({ type: "activity", text: "Read" });
    context.emit({ type: "answered" });
    throw new SessionError("The usage limit was reached.");
  });
  await until(() => taskOf(runner, id).state === "failed");
  assert.deepEqual(
    replies(runner, id).map(([kind, text]) => [kind, text]),
    [
      ["reply", "Done."],
      ["end", "The usage limit was reached."],
    ],
  );
});

test("a stopped turn waits for what to say next, also after a relaunch", async (t) => {
  const fx = cardFixture(t);
  let release = () => {};
  withSession(fx, {
    async interrupt() {
      release();
      return [];
    },
  });
  fx.scenario(async (context) => {
    context.emit({ type: "text", text: "Half way." });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  });
  const runner = await fx.launch();
  const id = await fx.start("Explain", true);
  const sessions: unknown = Reflect.get(runner, "sessions");
  assert.ok(sessions instanceof SessionManager);
  const session = taskOf(runner, id).conversation?.session;
  assert.ok(session);
  await sessions.interrupt(session);
  await nextTurn();
  const task = taskOf(runner, id);
  assert.equal(task.conversation?.stopped, true);
  assert.equal(openFor(task)?.label, "Say what next");
  assert.equal(task.answer, undefined);

  const second = await fx.relaunch();
  const saved = taskOf(second, id);
  assert.equal(saved.saved?.stopped, true);
  assert.equal(openFor(saved)?.label, "Say what next");
});

test("a failure keeps its cause and its card through a refused Continue", async (t) => {
  const fx = cardFixture(t);
  const key = `sk-${"a1".repeat(10)}`;
  fx.scenario(async () => {
    throw new SessionError(`The usage limit was reached for ${key}.`);
  });
  const first = await fx.launch();
  const id = await fx.start();
  await until(() => taskOf(first, id).state === "failed");
  const cause = "The usage limit was reached for [credential].";
  assert.equal(taskOf(first, id).issue, cause);

  const second = await fx.relaunch();
  assert.equal(taskOf(second, id).state, "failed");
  assert.equal(taskOf(second, id).issue, cause);
  assert.ok(!JSON.stringify(second.listCards(id)).includes(key));
  assert.deepEqual(history(second, id), [["end:1", "end", null]]);
  const discover = fx.adapter.discover;
  fx.adapter.discover = async () => ({ backend: "pi", options: [] });
  const draft = `card:${id}:end:1`;
  second.saveDraft({ key: draft, value: { text: "Go on" } });
  await assert.rejects(
    second.resume({ taskId: id, generation: 1, text: "Go on", card: "end:1" }),
    /unavailable/,
  );
  assert.deepEqual(second.drafts()[draft], { text: "Go on" });
  const refused = taskOf(second, id);
  assert.equal(refused.state, "failed");
  assert.equal(refused.issue, cause);
  assert.match(refused.refusal ?? "", /unavailable/);
  assert.deepEqual(history(second, id), [["end:1", "end", null]]);
  assert.equal(second.listCards(id)[0].text, cause);

  const third = await fx.relaunch();
  const reopened = taskOf(third, id);
  assert.deepEqual(
    [reopened.state, reopened.issue, reopened.refusal],
    ["failed", cause, undefined],
  );
  await assert.rejects(third.resume({ taskId: id, generation: 2, text: "Go on" }), /unavailable/);
  assert.ok(taskOf(third, id).refusal);
  fx.adapter.discover = discover;
  fx.scenario(async () => undefined);
  await third.resume({ taskId: id, generation: 3, text: "Go on", card: "end:1" });
  // Sent: a window that closed meanwhile must not find the words again.
  assert.equal(third.drafts()[draft], undefined);
  assert.equal(taskOf(third, id).refusal, undefined);
  assert.deepEqual(history(third, id)[0], ["end:1", "end", "Go on"]);
});

test("a refused Continue on a task without a card gives it one with the reason", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(forever);
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  // Tasks from before cards existed have none.
  const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"));
  db.exec("DELETE FROM cards");
  db.close();
  fx.adapter.discover = async () => ({ backend: "pi", options: [] });
  await assert.rejects(second.resume({ taskId: id, generation: 1, text: "Go on" }), /unavailable/);
  const task = taskOf(second, id);
  assert.equal(task.state, "interrupted");
  assert.match(task.issue ?? "", /unavailable/);
  assert.equal(task.refusal, undefined);
  assert.deepEqual(history(second, id), [["end:2", "end", null]]);
});

test("a started draft leaves the store, and the same Start again joins it", async (t) => {
  const fx = cardFixture(t);
  const first = await fx.launch();
  const { id: repositoryId } = await first.registerRepository(fx.project);
  const entry = (id: string, brief: string) => ({ id, title: "Edit", draft: { brief } });
  const later = entry("draft:2", "Later");
  const entries = [entry("draft:1", "Edit\n"), later];
  first.saveDraft({ key: "entries", value: entries });
  const request = { ...selection, repositoryId, base: "main", brief: "Edit", draftId: "draft:1" };

  // Refused before the task is stored: the draft stays and can start again.
  const discover = fx.adapter.discover;
  fx.adapter.discover = async () => ({ backend: "pi", options: [] });
  await assert.rejects(first.startTask(request), /no longer available/);
  assert.deepEqual(first.drafts(), { entries });
  fx.adapter.discover = discover;

  const [one, two] = await Promise.all([first.startTask(request), first.startTask(request)]);
  assert.equal(one.id, two.id);
  assert.deepEqual(first.drafts(), { entries: [later] });
  // A window that still shows the draft can neither store it nor start it again.
  first.saveDraft({ key: "entries", value: entries });
  assert.deepEqual(first.drafts(), { entries: [later] });
  await first.startTask(request);
  assert.equal(first.list().length, 1);

  // Changed words are another task.
  const edited = [entry("draft:1", "Edit more")];
  first.saveDraft({ key: "entries", value: edited });
  assert.deepEqual(first.drafts(), { entries: edited });
  await first.startTask({ ...request, brief: "Edit more" });
  assert.equal(first.list().length, 2);
  assert.deepEqual(first.drafts(), {});

  first.saveDraft({ key: "proposals", value: [{ id: 7, brief: "Edit" }] });
  first.saveDraft({ key: "turns", value: [{ id: 7, ask: "Edit" }] });
  await first.startTask({ ...request, draftId: 7 });
  assert.equal(first.list().length, 3);
  const second = await fx.relaunch();
  assert.deepEqual(second.drafts(), { turns: [{ id: 7, ask: "Edit" }] });
});

test("a refused Continue keeps a delivered report and adds no card", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Report" }));
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  fx.adapter.discover = async () => ({ backend: "pi", options: [] });
  const card = taskOf(second, id).cards?.[0].ref;
  await assert.rejects(
    second.resume({ taskId: id, generation: 1, text: "Go on", card }),
    /unavailable/,
  );
  const refused = taskOf(second, id);
  assert.equal(refused.state, "interrupted");
  assert.equal(refused.issue, undefined);
  assert.match(refused.refusal ?? "", /unavailable/);
  assert.deepEqual(history(second, id), [["chat:1", "reply", null]]);
  assert.equal(refused.saved?.text, "Report");
});

test("continuing without words closes the old cards unanswered", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Report" }));
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  await second.resume({ taskId: id, generation: 1 });
  assert.deepEqual(history(second, id), [["chat:1", "reply", null]]);
  assert.equal(taskOf(second, id).cards, undefined);
});

test("a worker that ends by itself leaves its report and no dead request", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context, text) => {
    if (text === "Edit") context.emit({ type: "text", text: "Final report" });
    else {
      void context.request({ kind: "permission", id: "p", revision: 1, tool: "Edit", detail: "a" });
      await nextTurn();
    }
    context.emit({ type: "end", state: "completed" });
  });
  const first = await fx.launch();
  const ids = [await fx.start(), await fx.start("Ask")];
  await nextTurn();
  assert.equal(taskOf(first, ids[0]).saved?.text, "Final report");
  assert.deepEqual(history(first, ids[0]), [["chat:1", "reply", null]]);
  assert.equal(taskOf(first, ids[1]).cards, undefined);
});

test("a promoted question's card says it continued as an editing task", async (t) => {
  const { runner, question, start } = await answered(t, async (spec, context) => {
    if (spec.readOnly) context.emit({ type: "text", text: "Current findings" });
  });
  const draft = { id: "draft:1", title: "Add the notes", draft: { brief: start.brief } };
  runner.saveDraft({ key: "entries", value: [draft] });
  await runner.startTask({ ...start, draftId: draft.id });
  assert.equal(runner.listCards(question.id).at(-1)?.answer, "Continued as an editing task");
  assert.deepEqual(runner.drafts(), {});
  await runner.shutdown();
});

test("words after a finished turn do not cost the report", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Report" }));
  const first = await fx.launch();
  const id = await fx.start();
  // A background helper keeps talking, and the user sets every card aside.
  fx.last().emit({ type: "activity", text: "Read" });
  const ref = taskOf(first, id).cards?.[0].ref ?? "";
  first.hideCards({ cards: [{ taskId: id, ref }], hidden: true });
  assert.deepEqual(history(first, id), [["chat:1", "reply", null]]);
  const second = await fx.relaunch();
  const task = taskOf(second, id);
  assert.equal(task.saved?.text, "Report");
  assert.equal(task.issue, undefined);
  assert.deepEqual(history(second, id), [["chat:1", "reply", null]]);
});

test("close is refused while a Continue is on its way", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => context.emit({ type: "text", text: "Report" }));
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  const card = taskOf(second, id).cards?.[0].ref;
  const resuming = second.resume({ taskId: id, generation: 1, text: "Go on", card });
  await assert.rejects(second.close({ taskId: id, generation: 2, outcome: "done" }), /changed/);
  await resuming;
  await nextTurn();
  // Not [0]: the resumed turn adds a newer card.
  assert.equal(second.listCards(id).find((c) => c.ref === card)?.answer, "Go on");
});

test("words sent with Continue are stored masked", async (t) => {
  const fx = cardFixture(t);
  const secret = `sk-${"a1".repeat(10)}`;
  fx.scenario(async (context) => context.emit({ type: "text", text: "Report" }));
  await fx.launch();
  const id = await fx.start();
  const second = await fx.relaunch();
  const card = taskOf(second, id).cards?.[0].ref;
  await second.resume({ taskId: id, generation: 1, text: `use ${secret}`, card });
  await nextTurn();
  assert.ok(!JSON.stringify(second.listCards(id)).includes(secret), "raw key on a card");
});

test("closing a live request records Closed as done", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => {
    await context.request({ kind: "question", id: "q", revision: 1, text: "Which?" });
  });
  const runner = await fx.launch();
  const id = await fx.start();
  await runner.close({ taskId: id, generation: 1, outcome: "done" });
  assert.deepEqual(history(runner, id), [["q:1", "question", "Closed as done"]]);
});

test("a quit stops a diff read in flight and leaves no copied index", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.role === "worker");
    writeFileSync(join(spec.worktree, "notes.txt"), "edited\n");
    context.emit({ type: "text", text: "Report" });
  });
  const first = await fx.launch();
  const id = await fx.start();
  await until(() => !!taskOf(first, id).diff);
  await first.shutdown();
  // Git runs a clean filter on the edited file, so a slow one makes the startup read slow.
  const started = join(fx.profile, "started");
  git(fx.project, "config", "filter.slow.clean", `echo >> "${started}"; exec sleep 4`);
  writeFileSync(join(fx.project, ".git/info/attributes"), "notes.txt filter=slow\n");
  const temp = join(fx.profile, "tmp");
  mkdirSync(temp);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  });
  const second = await fx.launch();
  await until(() => existsSync(started) && readdirSync(temp).length > 0);
  const from = Date.now();
  await second.shutdown();
  assert.ok(Date.now() - from < 2000, `the quit took ${Date.now() - from} ms`);
  assert.deepEqual(readdirSync(temp), []);
});

// A registered repository with a bare `origin`, and a runner whose worker does `work`.
async function onWorkingBranch(t: Parameters<typeof gitFixture>[0], work?: Scenario, host?: Host) {
  const fixture = gitFixture(t);
  const remote = localRemote(fixture.project);
  const runner = new TaskRunner(
    fixture.profile,
    [offlineAdapter("pi", work ?? (async () => {}))],
    undefined,
    host,
  );
  await runner.discover();
  const repository = await runner.registerRepository(fixture.project);
  const request = { ...selection, repositoryId: repository.id, brief: "Own work" };
  const head = (id: string) =>
    git(join(fixture.profile, "worktrees", id), "rev-parse", "--verify", "HEAD");
  return { ...fixture, ...remote, runner, repository, request, head };
}

test("T3: a task starts from the fetched working branch, not from the open checkout", async (t) => {
  const { project, teammate, runner, repository, request, head } = await onWorkingBranch(t);
  assert.equal(repository.branch, "main");
  git(project, "switch", "-qc", "wip/other-ticket");
  git(project, "commit", "-q", "--allow-empty", "-m", "Other ticket");
  git(teammate, "commit", "-q", "--allow-empty", "-m", "Theirs");
  git(teammate, "push", "-q", "origin", "main");

  const task = await runner.startTask(request);
  assert.equal(head(task.id), git(teammate, "rev-parse", "HEAD"));
  assert.deepEqual(task.start, { branch: "main", from: "fetched" });
  // The branch's own name means the same; `heads/<name>` picks the local one, with no start note.
  const named = await runner.startTask({ ...request, base: "main", brief: "Named" });
  assert.equal(head(named.id), head(task.id));
  const local = await runner.startTask({ ...request, base: "heads/main", brief: "Local" });
  assert.equal(head(local.id), git(project, "rev-parse", "refs/heads/main"));
  assert.equal(local.start, undefined);
  await runner.shutdown();
});

test("T4: an unreachable remote starts from the last fetched commit, and no remote from the local branch", async (t) => {
  const { remote, runner, request, head, project } = await onWorkingBranch(t);
  const fetched = git(project, "rev-parse", "refs/remotes/origin/main");
  renameSync(remote, `${remote}.off`);
  const offline = await runner.startTask(request);
  assert.equal(head(offline.id), fetched);
  assert.deepEqual(offline.start, { branch: "main", from: "last-fetched" });
  git(project, "remote", "remove", "origin");
  const alone = await runner.startTask({ ...request, brief: "Alone" });
  assert.deepEqual(alone.start, { branch: "main", from: "local" });
  await runner.shutdown();
});

test("two starts at once share one fetch", async (t) => {
  const { profile, runner, request } = await onWorkingBranch(t);
  const bin = join(profile, "bin");
  const log = join(profile, "fetches");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in *" fetch "*) echo fetch >> '${log}'; sleep 1;; esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  await Promise.all([runner.startTask(request), runner.startTask({ ...request, brief: "Second" })]);
  assert.equal(readFileSync(log, "utf8"), "fetch\n");
  await runner.shutdown();
});

// A remote that accepts the call and never answers. Answers the calls it got.
async function silentRemote(t: Parameters<typeof gitFixture>[0]) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/x.git`, sockets };
}

test("a repository is listed while its remote is still being asked", async (t) => {
  const { project, profile } = gitFixture(t);
  const { url, sockets } = await silentRemote(t);
  git(project, "remote", "add", "origin", url);
  let changes = 0;
  const runner = new TaskRunner(profile, [offlineAdapter("pi")], () => changes++);
  const registering = runner.registerRepository(project);
  for (let i = 0; i < 100 && !sockets.length; i++) await sleep(20);
  assert.ok(sockets.length);
  assert.equal(changes, 1);
  assert.equal(runner.repositories().length, 1);
  await runner.shutdown();
  await registering;
});

test("a quit stops a running fetch and stores no task", async (t) => {
  const { project, profile, runner, request } = await onWorkingBranch(t);
  const { url, sockets } = await silentRemote(t);
  git(project, "remote", "set-url", "origin", url);
  const refused = assert.rejects(runner.startTask(request), /shutting down/);
  for (let i = 0; i < 100 && !sockets.length; i++) await sleep(20);
  assert.ok(sockets.length);
  await runner.shutdown();
  await refused;
  const store = new TaskStore(profile);
  t.after(() => store.close());
  assert.deepEqual(store.list(), []);
});

test("a quit stops a worktree that is loading files from a silent remote", async (t) => {
  const { project, profile } = gitFixture(t);
  const partial = `${project} partial`;
  git(project, "config", "uploadpack.allowFilter", "true");
  git(profile, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${project}`, partial);
  const runner = new TaskRunner(profile, [offlineAdapter("pi")]);
  await runner.discover();
  const { id: repositoryId } = await runner.registerRepository(partial);
  const { url, sockets } = await silentRemote(t);
  git(partial, "remote", "set-url", "origin", url);
  const request = { ...selection, repositoryId, base: "heads/main", brief: "Late" };
  const refused = assert.rejects(runner.startTask(request), /shutting down/);
  for (let i = 0; i < 200 && !sockets.length; i++) await sleep(20);
  assert.ok(sockets.length);
  await runner.shutdown();
  await refused;
  const running = execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" });
  assert.ok(!running.includes(url) && !running.includes(join(profile, "worktrees")));
});

test("startup stores missing working branches and skips a folder that is gone", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const store = new TaskStore(profile);
  for (const project of projects) store.registerRepository(project);
  store.close();
  rmSync(projects[0], { recursive: true, force: true });
  let changes = 0;
  const runner = new TaskRunner(profile, [], () => changes++);
  for (let i = 0; i < 100 && changes < 2; i++) await sleep(20);
  assert.deepEqual(
    runner.repositories().map((r) => r.branch),
    [null, "main", "main"],
  );
  await runner.shutdown();
});

test("a start that finds no working branch says where to set one", async (t) => {
  const { project, profile } = gitFixture(t);
  git(project, "branch", "-m", "main", "trunk");
  git(project, "checkout", "-q", "--detach");
  const runner = new TaskRunner(profile, [offlineAdapter("pi", async () => {})]);
  await runner.discover();
  const { id: repositoryId, name } = await runner.registerRepository(project);
  await assert.rejects(runner.startTask({ ...selection, repositoryId, brief: "Edit" }), {
    message: `Set a working branch for ${name} in Settings → Repositories.`,
  });
  // Once one can be found, the start stores it.
  git(project, "switch", "-q", "trunk");
  await runner.startTask({ ...selection, repositoryId, brief: "Edit" });
  assert.equal(runner.repositories()[0].branch, "trunk");
  await runner.shutdown();
});

test("T6: a merge of the task keeps the totals from before it", async (t) => {
  let context: SessionContext | undefined;
  let worktree = "";
  const { teammate, runner, request } = await onWorkingBranch(t, async (spec, session) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    context = session;
    writeFileSync(join(worktree, "own.txt"), "a\nb\n");
    git(worktree, "add", "own.txt");
    git(worktree, "commit", "-qm", "Own");
  });
  await runner.startTask(request);
  const added = () => runner.list()[0].diff?.added;
  for (let i = 0; i < 100 && added() !== 2; i++) await sleep(20);
  assert.equal(added(), 2);
  git(worktree, "push", "-q", "origin", "HEAD:refs/heads/work");
  writeFileSync(join(teammate, "theirs.txt"), "theirs\n");
  git(teammate, "add", "theirs.txt");
  git(teammate, "commit", "-qm", "Theirs");
  git(teammate, "fetch", "-q", "origin");
  git(teammate, "merge", "-q", "--no-ff", "--no-edit", "origin/work");
  git(teammate, "push", "-q", "origin", "main");
  git(worktree, "fetch", "-q", "origin", "main");
  git(worktree, "merge", "-q", "--ff-only", "origin/main");
  context?.emit({ type: "end", state: "completed" });
  // Nothing should change, so there is no state to wait for.
  await sleep(1500);
  assert.equal(added(), 2);
  await runner.shutdown();
});

test("T6: a leftover file beside merged work does not wipe its totals", async (t) => {
  let worktree = "";
  const work: Scenario = async (spec) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    writeFileSync(join(worktree, "own.txt"), "a\nb\n");
    git(worktree, "add", "own.txt");
    git(worktree, "commit", "-qm", "Own");
  };
  const { profile, teammate, runner, request } = await onWorkingBranch(t, work);
  await runner.startTask(request);
  const reaches = async (open: TaskRunner, count: number) => {
    const added = () => open.list()[0].diff?.added;
    for (let i = 0; i < 100 && added() !== count; i++) await sleep(20);
    assert.equal(added(), count);
  };
  await reaches(runner, 2);
  git(worktree, "push", "-q", "origin", "HEAD:refs/heads/work");
  git(teammate, "fetch", "-q", "origin");
  git(teammate, "merge", "-q", "--no-ff", "--no-edit", "origin/work");
  git(teammate, "push", "-q", "origin", "main");
  git(worktree, "fetch", "-q", "origin", "main");
  writeFileSync(join(worktree, "notes.log"), "scratch\n");
  await runner.shutdown();
  const relaunch = async (count: number) => {
    const open = new TaskRunner(profile, [offlineAdapter("pi", work)]);
    await open.discover();
    await reaches(open, count);
    await open.shutdown();
  };
  await relaunch(1);
  rmSync(join(worktree, "notes.log"));
  await relaunch(2);
});

test("T6: edits delivered outside a turn keep their totals", async (t) => {
  let context: SessionContext | undefined;
  let worktree = "";
  const { runner, request } = await onWorkingBranch(t, async (spec, session) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    context = session;
    writeFileSync(join(worktree, "own.txt"), "a\nb\n");
  });
  await runner.startTask(request);
  const diff = () => runner.list()[0].diff;
  for (let i = 0; i < 100 && diff()?.added !== 2; i++) await sleep(20);
  assert.equal(diff()?.added, 2);
  git(worktree, "add", "own.txt");
  git(worktree, "commit", "-qm", "Own");
  git(worktree, "push", "-q", "origin", "HEAD:main");
  context?.emit({ type: "end", state: "completed" });
  // Nothing should change in the totals, so there is no state to wait for.
  await sleep(1500);
  assert.deepEqual([diff()?.added, diff()?.git.dirty], [2, false]);
  await runner.shutdown();
});

test("a worker is told its target and own branch, on launch and on resume", async (t) => {
  const { project, profile } = gitFixture(t);
  localRemote(project);
  const specs: SessionSpec[] = [];
  const adapter = offlineAdapter("pi", async (spec, context) => {
    specs.push(spec);
    context.reference({ backend: "pi", sessionFile: "/fixture/session" });
  });
  const open = adapter.open;
  const opened: SessionSpec[] = [];
  adapter.open = (spec, ...rest) => {
    opened.push(spec);
    return open.call(adapter, spec, ...rest);
  };
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  const { id: repositoryId } = await runner.registerRepository(project);
  const task = await runner.startTask({ ...selection, repositoryId, brief: "Fix login" });
  const delivery = { target: "main", remote: true, branch: "fix-login" };
  const told = () => opened.map((spec) => spec.role === "worker" && spec.delivery);
  assert.deepEqual(told(), [delivery]);
  await runner.shutdown();

  const again = new TaskRunner(profile, [adapter]);
  await again.discover();
  await again.resume({ taskId: task.id, generation: 1 });
  assert.deepEqual(told(), [delivery, delivery]);
  await again.shutdown();
});

test("a worker's target leaves out a remote name that holds a slash", async (t) => {
  const told: SessionSpec[] = [];
  const { project, runner, request } = await onWorkingBranch(t, async (spec) => {
    told.push(spec);
  });
  git(project, "remote", "rename", "origin", "up/stream");
  await runner.startTask(request);
  for (let i = 0; i < 100 && !told.length; i++) await sleep(20);
  const [spec] = told;
  assert.ok(spec.role === "worker");
  assert.deepEqual(spec.delivery, { target: "main", remote: true, branch: "own-work" });
  await runner.shutdown();
});

// The full list arrives after the turn: wait for it.
async function listed(runner: TaskRunner, id: string, ready: (paths: string[]) => boolean) {
  for (let i = 0; i < 300; i++) {
    const { files } = await runner.listChanges({ taskId: id });
    if (ready(files.map((file) => file.path))) return files.map((file) => file.path);
    await sleep(20);
  }
  assert.fail("The changed files never reached the expected list.");
}

test("Changes lists every file and gives a path only for one the worker checked", async (t) => {
  const fx = cardFixture(t);
  let worktree = "";
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    for (const name of ["a", "b", "c", "d"]) writeFileSync(join(worktree, `${name}.txt`), "x\n");
    symlinkSync(join(fx.project, "notes.txt"), join(worktree, "out"));
    symlinkSync("nowhere", join(worktree, "gone"));
    rmSync(join(worktree, "notes.txt"));
    context.emit({ type: "text", text: "Report" });
  });
  const runner = await fx.launch();
  const taskId = await fx.start();
  const all = ["a.txt", "b.txt", "c.txt", "d.txt", "gone", "notes.txt", "out"];
  assert.deepEqual(await listed(runner, taskId, (paths) => paths.length === 7), all);
  // The task list and the card keep three of them.
  const short = runner.list()[0].diff;
  assert.deepEqual([short?.files.length, short?.more], [3, 4]);
  const card = runner.listCards(taskId)[0].diff;
  assert.deepEqual([card?.files.length, card?.more], [3, 4]);
  // Its card is open, so the task has not ended.
  assert.deepEqual((await runner.listChanges({ taskId })).worktree, {
    path: worktree,
    state: "here",
    removable: false,
  });

  assert.equal(await runner.changePath({ taskId }), worktree);
  assert.equal(await runner.changePath({ taskId, path: "a.txt" }), join(worktree, "a.txt"));
  const refused = (path: string, reason: RegExp) =>
    assert.rejects(runner.changePath({ taskId, path }), (error: Error) => {
      assert.ok(error instanceof SessionError);
      assert.match(error.message, reason);
      return true;
    });
  await refused("../a.txt", /not in the task's changes/);
  await refused(join(worktree, "a.txt"), /not in the task's changes/);
  writeFileSync(join(worktree, "later.txt"), "unread\n");
  await refused("later.txt", /not in the task's changes/);
  await refused("notes.txt", /This file was deleted\./);
  await refused("out", /This link leads outside the worktree\./);
  await refused("gone", /This link leads nowhere\./);

  // A newer report without files, after a restart: the list of the one before it.
  const again = await fx.relaunch();
  await again.close({ taskId, generation: 1, outcome: "done" });
  const last = await fx.relaunch();
  const store = new TaskStore(fx.profile);
  store.cards.said(taskId, 1, "An answer the turn went on from");
  store.close();
  // A closed task is not read again, so its saved list answers.
  assert.equal((await last.listChanges({ taskId, opened: true })).files.length, 7);
  await sleep(500);
  assert.equal((await last.listChanges({ taskId })).files.length, 7);

  renameSync(worktree, `${worktree} moved`);
  assert.equal((await last.listChanges({ taskId })).worktree.state, "missing");
  await assert.rejects(last.changePath({ taskId }), /Original worktree unavailable/);
});

test("the full list moves its own signal, and only opening reads Git again", async (t) => {
  const fx = cardFixture(t);
  let worktree = "";
  fx.scenario(async (context, _text, spec) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    for (const name of ["a", "b", "c", "d"]) writeFileSync(join(worktree, `${name}.txt`), "x\n");
    context.emit({ type: "text", text: "Report" });
  });
  const runner = await fx.launch();
  const taskId = await fx.start();
  await listed(runner, taskId, (paths) => paths.length === 4);
  const { diff, changes } = runner.list()[0];
  assert.ok(diff && changes);
  renameSync(join(worktree, "d.txt"), join(worktree, "e.txt"));
  await listed(runner, taskId, () => true);
  await sleep(500);
  assert.equal((await runner.listChanges({ taskId })).files[3].path, "d.txt");
  assert.equal(runner.list()[0].changes, changes);
  await runner.listChanges({ taskId, opened: true });
  await listed(runner, taskId, (paths) => paths.includes("e.txt"));
  const next = runner.list()[0];
  assert.deepEqual(next.diff, diff);
  assert.ok((next.changes ?? 0) > changes);
});

test("merged work keeps its full list after a restart and on a later report", async (t) => {
  let worktree = "";
  const work: Scenario = async (spec, context, text) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    context.emit({ type: "text", text: "Report" });
    if (text !== "Own work") return;
    for (const name of ["a", "b", "c", "d"]) writeFileSync(join(worktree, `${name}.txt`), "x\n");
    git(worktree, "add", ".");
    git(worktree, "commit", "-qm", "Own");
  };
  const { profile, runner, request } = await onWorkingBranch(t, work);
  const { id: taskId } = await runner.startTask(request);
  const four = (paths: string[]) => paths.length === 4;
  await listed(runner, taskId, four);
  git(worktree, "push", "-q", "origin", "HEAD:main");
  await runner.shutdown();

  const relaunch = async () => {
    const open = new TaskRunner(profile, [offlineAdapter("pi", work)]);
    await open.discover();
    // The read at launch finds the work merged.
    for (let i = 0; i < 100 && !open.list()[0].changes; i++) await sleep(20);
    return open;
  };
  const second = await relaunch();
  await listed(second, taskId, four);
  await second.resume({ taskId, generation: 1, text: "Go on" });
  const reports = () => second.listCards(taskId).filter((card) => card.kind === "reply");
  for (let i = 0; i < 200 && !reports()[0]?.diff?.added; i++) await sleep(20);
  assert.equal(reports().length, 2);
  assert.deepEqual([reports()[0].diff?.added, reports()[0].diff?.more], [4, 1]);
  await second.shutdown();
  const third = await relaunch();
  await listed(third, taskId, four);
  assert.equal(third.list()[0].diff?.added, 4);
  await third.shutdown();
});

// Editing tasks on a remote's `main`, a teammate who merges like its host, and what was saved.
// By default no merged task closes within a test.
async function delivering(
  t: Parameters<typeof gitFixture>[0],
  closeDelay = 60_000,
  host: Host = {},
) {
  let context!: SessionContext;
  const fx = await onWorkingBranch(
    t,
    async (_spec, ctx) => {
      context = ctx;
    },
    { closeDelay, ...host },
  );
  const { profile, project, teammate, runner, request } = fx;
  t.after(() => runner.shutdown().catch(() => {}));
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"), { readOnly: true });
  t.after(() => db.close());
  const worktree = (id: string) => join(profile, "worktrees", id);
  return {
    ...fx,
    worktree,
    context: () => context,
    saved: (id: string) => ({
      ...db.prepare("SELECT tip, mergedAt FROM tasks WHERE id = ?").get(id),
    }),
    tracking: () => git(project, "rev-parse", "refs/remotes/origin/main"),
    async start(brief: string) {
      const task = await runner.startTask({ ...request, brief });
      await nextTurn();
      return task.id;
    },
    commit(id: string, name: string) {
      writeFileSync(join(worktree(id), `${name}.txt`), name);
      git(worktree(id), "add", `${name}.txt`);
      git(worktree(id), "commit", "-qm", name);
      return fx.head(id);
    },
    push: (id: string, branch: string) =>
      git(worktree(id), "push", "-q", "origin", `HEAD:refs/heads/${branch}`),
    merge(branch: string, how: "--no-ff" | "--squash") {
      git(teammate, "fetch", "-q", "origin");
      git(teammate, "merge", "-q", how, `origin/${branch}`);
      if (how === "--squash") git(teammate, "commit", "-qm", branch);
      git(teammate, "push", "-q", "origin", "main");
    },
  };
}

// A `git` that holds its first `merge-tree` until the test lets it go.
function heldGit(t: Parameters<typeof gitFixture>[0], root: string, words = "merge-tree") {
  const bin = join(root, "bin");
  const reached = join(root, "reached");
  const release = join(root, "release");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in *" ${words} "*)
  : > '${reached}'
  while [ -d '${bin}' ] && [ ! -e '${release}' ]; do sleep 0.05; done;;
esac
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  return { reached: () => existsSync(reached), release: () => writeFileSync(release, "") };
}

test("a pass fetches only for pushed work, finds its merge and keeps trying to close", async (t) => {
  const fx = await delivering(t);
  const { runner, teammate, saved, tracking } = fx;
  const closer = runner as unknown as { armClose(id: string): void };
  const armed = mock.method(closer, "armClose");
  const id = await fx.start("Deliver");
  const tip = fx.commit(id, "work");
  const before = tracking();
  git(teammate, "commit", "-q", "--allow-empty", "-m", "Theirs");
  git(teammate, "push", "-q", "origin", "main");

  const pass = runner.checkMerges();
  // Never two at once.
  assert.equal(runner.checkMerges(), pass);
  await pass;
  assert.deepEqual(saved(id), { tip, mergedAt: null });
  assert.equal(tracking(), before);

  fx.push(id, "work");
  await runner.checkMerges();
  assert.notEqual(tracking(), before);
  assert.equal(saved(id).mergedAt, null);
  assert.equal(armed.mock.callCount(), 0);

  fx.merge("work", "--no-ff");
  await runner.checkMerges();
  const { mergedAt } = saved(id);
  assert.equal(typeof mergedAt, "number");
  assert.deepEqual(
    armed.mock.calls.map((call) => call.arguments),
    [[id]],
  );
  // Merged and still open: every pass tries the close again, and the first time stays.
  await runner.checkMerges();
  assert.deepEqual(saved(id), { tip, mergedAt });
  assert.equal(armed.mock.callCount(), 2);

  assert.equal(taskOf(runner, id).merged, "main");
  // Work after the merge is not merged, and its turn's end saves it.
  const next = fx.commit(id, "more");
  fx.context().turn(async () => {});
  await until(() => saved(id).tip === next);
  await runner.checkMerges();
  assert.deepEqual(saved(id), { tip: next, mergedAt: null });
  assert.equal(taskOf(runner, id).merged, undefined);
  assert.equal(armed.mock.callCount(), 2);
});

test("every tip is read before a fetch can bring another task's commit into its target", async (t) => {
  const fx = await delivering(t);
  const ids = [await fx.start("First"), await fx.start("Second")];
  // Nothing was there at their turns' ends.
  await fx.runner.checkMerges();
  for (const [at, id] of ids.entries()) {
    assert.equal(fx.saved(id).tip, null);
    fx.commit(id, `work-${at}`);
    fx.push(id, `work-${at}`);
  }
  for (const at of ids.keys()) fx.merge(`work-${at}`, "--no-ff");
  await fx.runner.checkMerges();
  for (const id of ids) assert.equal(typeof fx.saved(id).mergedAt, "number");
});

test("an unreachable remote and a worktree that is gone still leave what was fetched", async (t) => {
  const fx = await delivering(t);
  const id = await fx.start("Offline");
  const tip = fx.commit(id, "work");
  fx.push(id, "work");
  await fx.runner.checkMerges();
  fx.merge("work", "--squash");
  git(fx.project, "fetch", "-q", "origin");
  renameSync(fx.remote, `${fx.remote}.off`);
  rmSync(fx.worktree(id), { recursive: true });
  await fx.runner.checkMerges();
  assert.equal(fx.saved(id).tip, tip);
  assert.equal(typeof fx.saved(id).mergedAt, "number");
});

test("a commit saved while a pass compares the old one is not marked merged", async (t) => {
  const fx = await delivering(t);
  const id = await fx.start("Race");
  fx.commit(id, "work");
  fx.push(id, "work");
  fx.merge("work", "--squash");
  const held = heldGit(t, fx.profile);
  const pass = fx.runner.checkMerges();
  await until(held.reached);
  const next = fx.commit(id, "more");
  fx.context().turn(async () => {});
  await until(() => fx.saved(id).tip === next);
  held.release();
  await pass;
  assert.deepEqual(fx.saved(id), { tip: next, mergedAt: null });
});

test("merges are looked for at launch and then on a timer, only when asked, until a quit", async (t) => {
  const { profile } = gitFixture(t);
  const passes = mock.method(TaskRunner.prototype, "checkMerges");
  t.after(() => passes.mock.restore());
  const quiet = new TaskRunner(profile, [offlineAdapter("pi")]);
  await sleep(50);
  await quiet.shutdown();
  assert.equal(passes.mock.callCount(), 0);

  const once = new TaskRunner(profile, [offlineAdapter("pi")], undefined, { mergeEvery: 60_000 });
  await until(() => passes.mock.callCount() === 1);
  await once.shutdown();

  const often = new TaskRunner(profile, [offlineAdapter("pi")], undefined, { mergeEvery: 10 });
  await until(() => passes.mock.callCount() > 3);
  await often.shutdown();
  const count = passes.mock.callCount();
  await sleep(50);
  assert.equal(passes.mock.callCount(), count);
});

test("a target on another remote is fetched from that remote", async (t) => {
  const fx = await delivering(t);
  git(fx.project, "remote", "add", "up/stream", fx.remote);
  git(fx.project, "fetch", "-q", "up/stream");
  const task = await fx.runner.startTask({ ...fx.request, base: "up/stream/main", brief: "Fork" });
  await nextTurn();
  fx.commit(task.id, "work");
  fx.push(task.id, "work");
  fx.merge("work", "--squash");
  const before = fx.tracking();
  await fx.runner.checkMerges();
  assert.equal(typeof fx.saved(task.id).mergedAt, "number");
  assert.equal(fx.tracking(), before);
});

// What the close keeps to itself, and a way to let its wait run out by hand.
interface Closer {
  closers: Map<string, NodeJS.Timeout>;
  retiring: Map<string, Promise<void>>;
  reads: Map<string, unknown>;
  sessions: SessionManager;
  armClose(id: string): void;
  currentTip(id: string): Promise<string | undefined>;
  tryClose(id: string): Promise<void>;
}
const closerOf = (runner: TaskRunner) => runner as unknown as Closer;
function fire(runner: TaskRunner, id: string) {
  const closer = closerOf(runner);
  clearTimeout(closer.closers.get(id));
  closer.closers.delete(id);
  return closer.tryClose(id);
}
// Holds the next read of the task's tip until the test lets it go.
function holdTip(runner: TaskRunner) {
  const closer = closerOf(runner);
  const read = closer.currentTip.bind(runner);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  closer.currentTip = async (id) => {
    closer.currentTip = read;
    await held;
    return read(id);
  };
  return release;
}

// A task whose work is pushed, merged by a merge commit, and found.
async function mergedTask(t: Parameters<typeof gitFixture>[0], closeDelay?: number, host?: Host) {
  const fx = await delivering(t, closeDelay, host);
  const id = await fx.start("Deliver");
  fx.commit(id, "work");
  fx.push(id, "work");
  fx.merge("work", "--no-ff");
  const found = async () => {
    await fx.runner.checkMerges();
    assert.equal(typeof fx.saved(id).mergedAt, "number");
  };
  const task = () => taskOf(fx.runner, id);
  return {
    ...fx,
    id,
    found,
    task,
    open: () => !!task().cards,
    // A turn nobody prompted, which adds these words to the reply.
    async says(text: string) {
      fx.context().turn(async () => fx.context().emit({ type: "text", text }));
      await nextTurn();
    },
    async closes() {
      await fire(fx.runner, id);
      assert.equal(task().state, "completed");
      assert.equal(task().cards, undefined);
      assert.equal(fx.runner.listCards(id)[0].answer, "Merged into main");
    },
    async stays() {
      await fire(fx.runner, id);
      assert.notEqual(task().state, "completed");
    },
  };
}

test("T5: a merged task closes with its cards answered and keeps its totals", async (t) => {
  const fx = await mergedTask(t);
  const { runner, id } = fx;
  await until(() => !closerOf(runner).reads.size);
  await fx.found();
  await until(() => !!fx.task().diff?.files.length);
  const totals = fx.task().diff;
  // Written after the last read: the close's own read sees only this beside merged work.
  writeFileSync(join(fx.worktree(id), "scratch.txt"), "later\n");
  await fx.closes();
  await until(() => !closerOf(runner).reads.size);
  assert.deepEqual(fx.task().diff, totals);
  assert.ok(existsSync(join(fx.worktree(id), "scratch.txt")));
  await assert.rejects(
    runner.close({ taskId: id, generation: 1, outcome: "done" }),
    /already closed/,
  );
  // After a restart the closed cards still hold them, for Changes and the Cards tab.
  await runner.shutdown();
  const again = new TaskRunner(fx.profile, [offlineAdapter("pi")]);
  t.after(() => again.shutdown().catch(() => {}));
  const saved = await again.listChanges({ taskId: id, opened: true });
  assert.deepEqual(
    [saved.files, saved.added, saved.removed],
    [totals?.files, totals?.added, totals?.removed],
  );
  assert.equal(taskOf(again, id).merged, "main");
});

test("Changes shows the merged work again once a leftover file is gone", async (t) => {
  const fx = await mergedTask(t);
  const { runner, id } = fx;
  const scratch = join(fx.worktree(id), "scratch.txt");
  await runner.listChanges({ taskId: id, opened: true });
  await listed(runner, id, (paths) => paths.join() === "work.txt");
  await fx.found();
  // It lasts through a turn end, whose reply card has no list of its own.
  writeFileSync(scratch, "scratch");
  const { session, reply } = fx.task().conversation ?? {};
  assert.ok(session && reply);
  runner.respond({ session, answer: { ...reply, kind: "question", text: "Noted" } });
  await listed(runner, id, (paths) => paths.join() === "scratch.txt");
  await until(() => !closerOf(runner).reads.size);
  rmSync(scratch);
  await runner.listChanges({ taskId: id, opened: true });
  await listed(runner, id, (paths) => paths.join() === "work.txt");
  const path = await runner.changePath({ taskId: id, path: "work.txt" });
  assert.equal(path, join(fx.worktree(id), "work.txt"));
});

test("Changes keeps what a turn added when it was merged before the turn ended", async (t) => {
  let turns = 0;
  let end!: () => void;
  const merged = new Promise<void>((resolve) => {
    end = resolve;
  });
  const fx = await onWorkingBranch(t, async ({ worktree }) => {
    assert.ok(worktree);
    const name = ++turns === 1 ? "first.txt" : "second.txt";
    writeFileSync(join(worktree, name), name);
    git(worktree, "add", name);
    git(worktree, "commit", "-qm", name);
    if (turns === 2) await merged;
  });
  const { project, profile, teammate, runner, request } = fx;
  t.after(() => runner.shutdown().catch(() => {}));
  const { id } = await runner.startTask(request);
  const both = (paths: string[]) => paths.join() === "first.txt,second.txt";
  await listed(runner, id, (paths) => paths.join() === "first.txt");
  const { session, reply } = taskOf(runner, id).conversation ?? {};
  assert.ok(session && reply);
  runner.respond({ session, answer: { ...reply, kind: "question", text: "More" } });
  await until(() => turns === 2);
  await until(() => !closerOf(runner).reads.size);
  await runner.listChanges({ taskId: id, opened: true });
  await listed(runner, id, both);
  git(join(profile, "worktrees", id), "push", "-q", "origin", "HEAD:refs/heads/work");
  git(teammate, "fetch", "-q", "origin");
  git(teammate, "merge", "-q", "--no-ff", "--no-edit", "origin/work");
  git(teammate, "push", "-q", "origin", "main");
  git(project, "fetch", "-q", "origin");
  end();
  // The new reply card is open, and its list is read after that.
  await until(() => !!taskOf(runner, id).conversation?.reply);
  await until(() => !closerOf(runner).reads.size);
  await listed(runner, id, both);
});

test("T8: the merge is looked for in the branch the task started with", async (t) => {
  const fx = await mergedTask(t);
  git(fx.project, "branch", "other");
  await fx.runner.setRepositoryBranch({ id: fx.repository.id, branch: "other" });
  await fx.found();
  await fx.closes();
});

test("T6: words typed on any card of a merged task keep it open until they are dropped", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  // Also a card that is not open: a window moves those words only when it looks again.
  const key = `card:${fx.id}:gone:1`;
  fx.runner.saveDraft({ key, value: { text: "Also" } });
  await fx.stays();
  fx.runner.saveDraft({ key, value: null });
  assert.ok(closerOf(fx.runner).closers.has(fx.id));
  await fx.closes();
});

test("T6: a merged task stays open while its worker is busy, also when it starts during the close", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  let end!: () => void;
  const running = () =>
    new Promise<void>((resolve) => {
      end = resolve;
    });

  // Alone: a running turn has no reply either, which would hide the check.
  const busy = t.mock.method(closerOf(fx.runner).sessions, "busy", () => true);
  await fx.stays();
  busy.mock.restore();

  // It starts while the tip is read, so only the second check sees it.
  const release = holdTip(fx.runner);
  const closing = fire(fx.runner, fx.id);
  fx.context().turn(running);
  release();
  await closing;
  assert.equal(fx.task().state, "active");
  assert.ok(fx.open());
  end();
  await nextTurn();
  await fx.closes();
});

test("a turn that runs and ends while the tip is read starts the wait over", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  const release = holdTip(fx.runner);
  const closing = fire(fx.runner, fx.id);
  fx.context().turn(async () => {});
  await nextTurn();
  release();
  await closing;
  assert.ok(fx.open());
  assert.ok(closerOf(fx.runner).closers.has(fx.id));
  await fx.closes();
});

test("a commit made between the merge and the close is not merged", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  const next = fx.commit(fx.id, "more");
  await fx.stays();
  assert.deepEqual(fx.saved(fx.id), { tip: next, mergedAt: null });
});

test("a merged task stays open while its card or record is on show, and leaving arms it", async (t) => {
  const fx = await mergedTask(t);
  const { runner, id } = fx;
  runner.viewTask(id);
  await fx.found();
  await fx.stays();
  runner.viewTask(null);
  assert.ok(closerOf(runner).closers.has(id));
  await fx.closes();
});

test("a permission, words outside a turn and a question keep a merged task open", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  // Asked by something in the background: no turn runs.
  const asked = { id: "bg", revision: 1 };
  void fx.context().request({ ...asked, kind: "permission", tool: "edit", detail: "a.txt" });
  await fx.stays();
  fx.context().withdraw(asked.id, asked.revision);
  fx.context().emit({ type: "text", text: "Still going." });
  await fx.stays();
  // A reply that ends in a question, also inside markdown.
  await fx.says("**Shall I also tag it?**\n");
  await fx.stays();
  await fx.says("Done.");
  await fx.closes();
});

test("a merged task whose reply asks lettered questions stays open until they are answered", async (t) => {
  const fx = await mergedTask(t);
  await fx.says(
    "1. What should the follow-up change?\n\n   A) Only the notes\n   B) The notes and the README\n\n   Recommended: A, it is the smaller change.",
  );
  await fx.found();
  await fx.stays();
  const view = fx.task().conversation;
  assert.ok(view?.reply);
  const answer = { ...view.reply, kind: "question" as const, text: "1. A" };
  fx.runner.respond({ session: view.session, answer });
  await nextTurn();
  await fx.says("Done.");
  await fx.closes();
});

test("without a session a stored question keeps a merged task open", async (t) => {
  const fx = await mergedTask(t);
  await fx.says("Which tag?");
  await fx.found();
  await fx.runner.shutdown();
  const relaunch = () => {
    const runner = new TaskRunner(fx.profile, [offlineAdapter("pi")], undefined, {
      closeDelay: 60_000,
    });
    t.after(() => runner.shutdown().catch(() => {}));
    return runner;
  };
  const second = relaunch();
  assert.equal(taskOf(second, fx.id).saved?.text.endsWith("Which tag?"), true);
  await fire(second, fx.id);
  assert.equal(taskOf(second, fx.id).state, "interrupted");
  await second.shutdown();

  // A question card says so by its kind, whatever its words end in.
  const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"));
  db.prepare(
    "UPDATE cards SET kind = 'question', text = 'Pick a tag', data = ? WHERE taskId = ?",
  ).run(JSON.stringify({ offer: { kind: "question", id: "q", revision: 1 } }), fx.id);
  db.close();
  const third = relaunch();
  assert.equal(taskOf(third, fx.id).saved?.offers.length, 1);
  await fire(third, fx.id);
  assert.equal(taskOf(third, fx.id).state, "interrupted");
});

test("T12: a helper's own helper that still runs keeps a merged task open", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  const nested = { type: "helper", id: "b", parentId: "a", name: "Nested" } as const;
  fx.context().turn(async () => {
    fx.context().emit({ type: "helper", id: "a", name: "Outer", state: "running" });
    fx.context().emit({ ...nested, state: "running" });
    fx.context().emit({ type: "text", text: "Handed on." });
  });
  await nextTurn();
  await fx.stays();
  fx.context().emit({ ...nested, state: "completed" });
  await fx.closes();
});

test("a failed task stays open although its work is merged", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  fx.context().emit({ type: "end", state: "failed", reason: "Usage limit reached." });
  await until(() => !closerOf(fx.runner).retiring.size);
  await fx.stays();
  assert.equal(fx.task().state, "failed");
});

test("a merged task that is starting or was dropped is left as it is", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  // A Continue reserves this state before it has a session.
  const { store } = fx.runner as unknown as { store: TaskStore };
  store.update(fx.id, 1, { state: "starting" });
  await fx.stays();
  assert.ok(fx.open());
  await assert.rejects(
    fx.runner.close({ taskId: fx.id, generation: 1, outcome: "done" }),
    /changed/,
  );
  assert.ok(fx.open());
  store.update(fx.id, 1, { state: "active" });
  await fx.runner.close({ taskId: fx.id, generation: 1, outcome: "drop" });
  await until(() => !closerOf(fx.runner).retiring.size);
  await fire(fx.runner, fx.id);
  assert.equal(fx.task().state, "stopped");
});

test("a merged task whose worker ended by itself closes its report, but not while retiring", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  fx.context().emit({ type: "end", state: "completed" });
  assert.equal(fx.task().state, "completed");
  assert.ok(fx.open());
  // A Continue that waits for this would not show yet.
  await fire(fx.runner, fx.id);
  assert.ok(fx.open());
  await until(() => !closerOf(fx.runner).retiring.size);
  await fx.closes();
});

test("the cards close before the session has stopped, so no reply slips in", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  const conversation = fx.task().conversation;
  const reply = conversation?.reply;
  assert.ok(conversation && reply);
  const { sessions } = closerOf(fx.runner);
  const stop = sessions.stop.bind(sessions);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  sessions.stop = async (key) => {
    await stop(key);
    await held;
  };
  let done = false;
  const closing = fire(fx.runner, fx.id).then(() => {
    done = true;
  });
  await until(() => !fx.open());
  assert.equal(done, false);
  // Already stored: a quit now finds the task ended.
  assert.equal(fx.task().state, "completed");
  assert.throws(
    () =>
      fx.runner.respond({
        session: conversation.session,
        answer: { ...reply, kind: "question", text: "Wait" },
      }),
    /no longer current/,
  );
  release();
  await closing;
});

test("Continue on a merged task starts the wait over", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  await fx.runner.shutdown();
  const second = new TaskRunner(fx.profile, [offlineAdapter("pi")], undefined, {
    closeDelay: 60_000,
  });
  t.after(() => second.shutdown().catch(() => {}));
  await second.discover();
  const release = holdTip(second);
  const closing = fire(second, fx.id);
  // While the tip is read: the session opens idle, with nothing typed.
  await second.resume({ taskId: fx.id, generation: 1 });
  release();
  await closing;
  assert.equal(taskOf(second, fx.id).state, "active");
  assert.ok(closerOf(second).closers.has(fx.id));
  await fire(second, fx.id);
  assert.equal(taskOf(second, fx.id).state, "completed");
});

test("a quit within the wait closes nothing, and the next launch closes the task", async (t) => {
  const fx = await mergedTask(t, 30);
  const closer = closerOf(fx.runner);
  const tried = t.mock.method(closer, "tryClose");
  // Without a session no event of the quit clears the wait.
  fx.context().emit({ type: "end", state: "completed" });
  await until(() => !closer.retiring.size);
  await fx.found();
  await fx.runner.shutdown();
  await sleep(60);
  assert.equal(tried.mock.callCount(), 0);
  const second = new TaskRunner(fx.profile, [offlineAdapter("pi")], undefined, {
    mergeEvery: 60_000,
    closeDelay: 10,
  });
  t.after(() => second.shutdown().catch(() => {}));
  await until(() => !taskOf(second, fx.id).cards);
  assert.equal(second.listCards(fx.id)[0].answer, "Merged into main");
});

test("a tip that cannot be read closes nothing, and the next pass tries again", async (t) => {
  const fx = await mergedTask(t, 10);
  const closer = closerOf(fx.runner);
  const read = closer.currentTip.bind(fx.runner);
  let failed = false;
  // Only the read before the close: a pass makes its own reads first.
  const tried = closer.tryClose.bind(fx.runner);
  closer.tryClose = (id) => {
    if (!failed) {
      closer.currentTip = async () => {
        closer.currentTip = read;
        failed = true;
        throw new Error("Git failed");
      };
    }
    return tried(id);
  };
  await fx.found();
  await until(() => failed);
  await sleep(50);
  assert.ok(fx.open());
  await fx.runner.checkMerges();
  await until(() => !fx.open());
});

test("every sign of life starts the wait of a merged task over, a pass does not", async (t) => {
  const fx = await mergedTask(t);
  await fx.found();
  const { runner, id } = fx;
  const closer = closerOf(runner);
  clearTimeout(closer.closers.get(id));
  closer.closers.delete(id);
  const tried = t.mock.method(closer, "tryClose", async () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The host's own delay is not the default here.
  const wait = 60_000;
  const helper = { type: "helper", id: "a", name: "Outer" } as const;
  const signs: [string, () => unknown][] = [
    ["a draft saved", () => runner.saveDraft({ key: `card:${id}:x`, value: { text: "a" } })],
    ["a draft dropped", () => runner.saveDraft({ key: `card:${id}:x`, value: null })],
    ["the task shown", () => runner.viewTask(id)],
    ["the task left", () => runner.viewTask(null)],
    [
      "a turn's end",
      async () => {
        fx.context().turn(async () => {});
        await nextTurn();
      },
    ],
    [
      "a helper's end",
      () => {
        fx.context().emit({ ...helper, state: "running" });
        fx.context().emit({ ...helper, state: "completed" });
      },
    ],
    ["the session's end", () => fx.context().emit({ type: "end", state: "completed" })],
  ];
  closer.armClose(id);
  let fired = 0;
  for (const [name, sign] of signs) {
    t.mock.timers.tick(wait - 1);
    await sign();
    t.mock.timers.tick(wait - 1);
    assert.equal(tried.mock.callCount(), fired, name);
    // A pass while a try waits puts nothing off.
    closer.armClose(id);
    t.mock.timers.tick(1);
    assert.equal(tried.mock.callCount(), ++fired, name);
    closer.armClose(id);
  }
  t.mock.timers.reset();
});

// A Trash beside the worktrees folder, so what went there can be read.
const binned = (path: string) => join(path, "..", "..", `trashed-${basename(path)}`);
const toBin = async (_id: string, path: string) => renameSync(path, binned(path));

const registered = (project: string, path: string) =>
  git(project, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${path}`);

// Git ignores the `.env`: only the Trash can give it back.
function addSecret(project: string, path: string) {
  appendFileSync(join(project, ".git/info/exclude"), ".env\n.claude/\n");
  writeFileSync(join(path, ".env"), "PIN=1234");
}

// Tasks that were dropped, which the button may remove.
async function dropping(t: Parameters<typeof gitFixture>[0], trash = toBin) {
  const trashed = mock.fn(trash);
  const fx = await delivering(t, 60_000, { trash: trashed });
  return {
    ...fx,
    trashed,
    async drop(brief = "Deliver") {
      const id = await fx.start(brief);
      const path = fx.worktree(id);
      addSecret(fx.project, path);
      await fx.runner.close({ taskId: id, generation: 1, outcome: "drop" });
      return { id, path };
    },
    row: (id: string) => {
      const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"), { readOnly: true });
      const row = db.prepare("SELECT worktreeState, kept FROM tasks WHERE id = ?").get(id);
      db.close();
      return { ...row };
    },
    write(sql: string, ...values: string[]) {
      const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"));
      db.prepare(sql).run(...values);
      db.close();
    },
  };
}

test("a worktree that would lose work stays, and the button says why", async (t) => {
  const fx = await dropping(t);
  const { project } = fx;
  const gitDir = (path: string) => git(path, "rev-parse", "--absolute-git-dir");
  async function stays(why: RegExp, change: (path: string, id: string) => unknown) {
    const { id, path } = await fx.drop();
    await change(path, id);
    assert.match((await fx.runner.removeWorktree(id)) ?? "removed", why);
    assert.equal(existsSync(join(path, ".env")), true);
    // The button answers in place and writes nothing.
    assert.deepEqual(fx.row(id), { worktreeState: null, kept: null });
  }
  const goes = async (change: (path: string) => unknown) => {
    const { id, path } = await fx.drop();
    await change(path);
    assert.equal(await fx.runner.removeWorktree(id), undefined);
    assert.equal(existsSync(path), false);
    assert.equal(readFileSync(join(binned(path), ".env"), "utf8"), "PIN=1234");
    assert.equal(registered(project, path), false);
  };
  const commit = (path: string) => {
    writeFileSync(join(path, "work.txt"), "work");
    git(path, "add", "work.txt");
    git(path, "commit", "-qm", "Work");
  };
  const edit = (path: string) => writeFileSync(join(path, "notes.txt"), "edited");

  await stays(/not committed/, edit);
  await stays(/not committed/, (path) => writeFileSync(join(path, "new.txt"), "new"));
  for (const flag of ["--assume-unchanged", "--skip-worktree"])
    await stays(/skip changes/, (path) => {
      git(path, "update-index", flag, "notes.txt");
      edit(path);
    });
  await stays(/locked/, (path) => git(project, "worktree", "lock", path));
  await stays(/paused rebase/, (path) => {
    assert.throws(() => git(path, "rebase", "-q", "--exec", "false", "HEAD~1"));
  });
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"])
    await stays(/paused rebase, merge/, (path) => writeFileSync(join(gitDir(path), name), ""));
  await stays(/another worktree/, (path) =>
    git(project, "worktree", "add", "-q", "--detach", join(path, ".claude", "worktrees", "x")),
  );
  await stays(/registered repository/, (path) => fx.runner.registerRepository(path));
  // Git only warns about a folder it cannot read.
  let closed = "";
  await stays(/Git could not check it: .*could not open directory/, (path) => {
    closed = join(path, "closed");
    mkdirSync(closed);
    writeFileSync(join(closed, "work.txt"), "work");
    chmodSync(closed, 0);
  });
  // Or the fixture cannot remove it.
  chmodSync(closed, 0o755);
  await stays(/submodule repositories/, (path) => {
    // Clean and pushed, and still the only copy of its own commits.
    const nested = join(path, "nested");
    git(path, "init", "-q", nested);
    for (const key of ["name", "email"]) git(nested, "config", `user.${key}`, "test");
    commit(nested);
    git(path, "add", "nested");
    git(path, "commit", "-qm", "Nested");
    git(path, "push", "-q", "origin", "HEAD:refs/heads/nested");
  });
  await stays(/commits on no branch/, (path) => {
    git(path, "checkout", "-q", "--detach");
    commit(path);
  });
  await stays(/not pushed/, commit);
  await stays(/Git could not check it: /, (path) =>
    writeFileSync(join(gitDir(path), "index"), "broken"),
  );
  await stays(/Original worktree unavailable/, (path) =>
    writeFileSync(join(gitDir(path), "gitdir"), "/elsewhere/.git\n"),
  );

  // Untouched, detached on a branch, or pushed: nothing is lost.
  await goes(() => {});
  await goes((path) => git(path, "checkout", "-q", "--detach"));
  await goes((path) => {
    git(path, "update-index", "--skip-worktree", "notes.txt");
    rmSync(join(path, "notes.txt"));
  });
  await goes((path) => {
    // A submodule that was never set up is an empty folder.
    const head = git(path, "rev-parse", "HEAD");
    mkdirSync(join(path, "sub"));
    git(path, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
    git(path, "commit", "-qm", "Sub");
    git(path, "push", "-q", "origin", "HEAD:refs/heads/sub");
  });
  await goes((path) => {
    commit(path);
    git(path, "push", "-q", "origin", "HEAD:refs/heads/pushed");
  });
});

test("work that is in a local target counts as safe", async (t) => {
  const fx = await dropping(t);
  git(fx.project, "branch", "release", "main");
  const id = (await fx.runner.startTask({ ...fx.request, base: "release", brief: "Fix" })).id;
  await nextTurn();
  const path = fx.worktree(id);
  writeFileSync(join(path, "work.txt"), "work");
  git(path, "add", "work.txt");
  git(path, "commit", "-qm", "Work");
  await fx.runner.close({ taskId: id, generation: 1, outcome: "done" });
  assert.match((await fx.runner.removeWorktree(id)) ?? "removed", /not pushed/);
  git(fx.project, "branch", "-f", "release", fx.head(id));
  assert.equal(await fx.runner.removeWorktree(id), undefined);
});

test("a submodule's own repository keeps the worktree", async (t) => {
  const fx = await dropping(t);
  const allow = ["-c", "protocol.file.allow=always"];
  git(fx.project, ...allow, "submodule", "add", "-q", fx.remote, "sub");
  git(fx.project, "commit", "-qm", "Submodule", "--", ".gitmodules", "sub");
  git(fx.project, "push", "-q", "origin", "main");
  const id = await fx.start("Deliver");
  git(fx.worktree(id), ...allow, "submodule", "update", "-q", "--init");
  await fx.runner.close({ taskId: id, generation: 1, outcome: "drop" });
  assert.equal(git(fx.worktree(id), "status", "--porcelain"), "");
  assert.match((await fx.runner.removeWorktree(id)) ?? "removed", /submodule repositories/);
  assert.equal(fx.trashed.mock.callCount(), 0);
});

test("Close and Drop keep the worktree, and the button takes an ended one once", async (t) => {
  const fx = await dropping(t);
  const open = await fx.start("Open");
  assert.match((await fx.runner.removeWorktree(open)) ?? "removed", /This task changed/);
  await fx.runner.close({ taskId: open, generation: 1, outcome: "done" });
  const { id, path } = await fx.drop();
  await fx.runner.checkMerges();
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(taskOf(fx.runner, id).recovery, "try-resume");

  const both = await Promise.all([fx.runner.removeWorktree(id), fx.runner.removeWorktree(id)]);
  assert.deepEqual(both.sort(), ["This task changed. Try again.", undefined]);
  assert.equal(fx.trashed.mock.callCount(), 1);
  assert.deepEqual(fx.trashed.mock.calls[0].arguments, [id, path]);
  assert.deepEqual(fx.row(id), { worktreeState: "removed", kept: null });
  const task = taskOf(fx.runner, id);
  assert.equal(task.removed, true);
  assert.equal(task.recovery, undefined);
  await assert.rejects(
    fx.runner.resume({ taskId: id, generation: 1 }),
    /This task's worktree was removed/,
  );
  assert.equal(taskOf(fx.runner, id).generation, 1);
});

test("Changes offers the removal of an ended task's worktree, and says why not", async (t) => {
  const fx = await dropping(t);
  const worktree = async (id: string) => (await fx.runner.listChanges({ taskId: id })).worktree;
  const open = await fx.start("Open");
  const here = { path: fx.worktree(open), state: "here", removable: false };
  assert.deepEqual(await worktree(open), here);
  const { id, path } = await fx.drop();
  const ended = { path, state: "here", removable: true };
  assert.deepEqual(await worktree(id), { ...ended, branch: true });
  git(path, "checkout", "-q", "--detach");
  assert.deepEqual(await worktree(id), ended);
  writeFileSync(join(path, "new.txt"), "new");
  const why = "It has changes that are not committed.";
  assert.deepEqual(await worktree(id), { ...ended, removable: false, why });
  rmSync(join(path, "new.txt"));
  assert.equal(await fx.runner.removeWorktree(id), undefined);
  assert.deepEqual(await worktree(id), { path, state: "removed", removable: false });
});

test("Continue clears why a worktree stayed, and one during the check keeps it", async (t) => {
  const fx = await dropping(t);
  const { id, path } = await fx.drop();
  fx.write("UPDATE tasks SET kept = 'Old reason' WHERE id = ?", id);
  assert.equal(taskOf(fx.runner, id).kept, "Old reason");
  const held = heldGit(t, join(fx.profile, ".."), "ls-files -v");
  const removal = fx.runner.removeWorktree(id);
  await until(held.reached);
  await fx.runner.resume({ taskId: id, generation: 1 });
  held.release();
  assert.equal(await removal, "This task changed. Try again.");
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(existsSync(join(path, ".env")), true);
  assert.equal(taskOf(fx.runner, id).kept, undefined);
});

test("a Trash that refuses, or moves nothing, leaves the worktree whole", async (t) => {
  let refuse = true;
  const fx = await dropping(t, async () => {
    if (refuse) throw new Error("The Trash refused.");
  });
  const { id, path } = await fx.drop();
  for (const why of ["The Trash refused.", "The folder is still there."]) {
    assert.equal(await fx.runner.removeWorktree(id), `The Trash did not take it: ${why}`);
    assert.equal(readFileSync(join(path, ".env"), "utf8"), "PIN=1234");
    assert.equal(registered(fx.project, path), true);
    assert.deepEqual(fx.row(id), { worktreeState: null, kept: null });
    assert.equal(taskOf(fx.runner, id).recovery, "try-resume");
    refuse = false;
  }
});

test("a removal that a crash cut off is finished or cleared at the next launch", async (t) => {
  const fx = await dropping(t);
  const moved = await fx.drop();
  const stayed = await fx.drop();
  await fx.runner.shutdown();
  for (const { id } of [moved, stayed])
    fx.write("UPDATE tasks SET worktreeState = 'removing' WHERE id = ?", id);
  await toBin(moved.id, moved.path);
  const second = new TaskRunner(fx.profile, [offlineAdapter("pi")]);
  t.after(() => second.shutdown().catch(() => {}));
  await until(() => fx.row(stayed.id).worktreeState === null);
  await until(() => fx.row(moved.id).worktreeState === "removed");
  assert.equal(registered(fx.project, moved.path), false);
  assert.equal(registered(fx.project, stayed.path), true);
  assert.equal(readFileSync(join(stayed.path, ".env"), "utf8"), "PIN=1234");
});

test("a quit waits for the Trash, and a quit during the check removes nothing", async (t) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fx = await dropping(t, async (id, path) => {
    await hold;
    await toBin(id, path);
  });
  const first = await fx.drop();
  const second = await fx.drop();
  const removal = fx.runner.removeWorktree(first.id);
  await until(() => fx.trashed.mock.callCount() === 1);
  assert.equal(fx.row(first.id).worktreeState, "removing");
  const held = heldGit(t, join(fx.profile, ".."), "ls-files -v");
  const checking = assert.rejects(fx.runner.removeWorktree(second.id), /shutting down/);
  await until(held.reached);
  let down = false;
  const shutdown = fx.runner.shutdown().then(() => {
    down = true;
  });
  await checking;
  await sleep(50);
  assert.equal(down, false);
  release();
  await removal;
  await shutdown;
  assert.equal(fx.row(first.id).worktreeState, "removed");
  assert.equal(registered(fx.project, first.path), false);
  assert.deepEqual(fx.row(second.id), { worktreeState: null, kept: null });
  assert.equal(fx.trashed.mock.callCount(), 1);
});

test("a question task whose worktree is removed offers no findings", async (t) => {
  const fx = cardFixture(t);
  fx.scenario(async (context) => {
    context.emit({ type: "text", text: "The answer." });
  });
  let runner = await fx.launch();
  const id = await fx.start("Ask", true);
  assert.ok(taskOf(runner, id).findings);
  await runner.shutdown();
  const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"));
  db.prepare("UPDATE tasks SET worktreeState = 'removed' WHERE id = ?").run(id);
  db.close();
  runner = await fx.launch();
  assert.equal(taskOf(runner, id).findings, undefined);
  assert.equal(taskOf(runner, id).recovery, undefined);
});

// A merged task with a `.env` in its worktree and a Trash for it.
async function removableMerge(t: Parameters<typeof gitFixture>[0], trash = toBin) {
  const trashed = mock.fn(trash);
  const fx = await mergedTask(t, undefined, { trash: trashed });
  const path = fx.worktree(fx.id);
  addSecret(fx.project, path);
  await fx.found();
  const row = () => {
    const db = new DatabaseSync(join(fx.profile, "tasks", "state.sqlite"), { readOnly: true });
    const found = db.prepare("SELECT worktreeState, kept FROM tasks WHERE id = ?").get(fx.id);
    db.close();
    return { ...found };
  };
  return { ...fx, path, trashed, row };
}

test("T9: a task that closes itself sends its worktree to the Trash", async (t) => {
  const fx = await removableMerge(t);
  const branch = git(fx.path, "symbolic-ref", "--short", "HEAD");
  await fx.closes();
  assert.equal(existsSync(fx.path), false);
  assert.equal(readFileSync(join(binned(fx.path), ".env"), "utf8"), "PIN=1234");
  assert.equal(registered(fx.project, fx.path), false);
  assert.ok(git(fx.project, "rev-parse", "--verify", `refs/heads/${branch}`));
  assert.deepEqual(fx.row(), { worktreeState: "removed", kept: null });
  assert.equal(fx.task().removed, true);
  assert.equal(fx.task().kept, undefined);
});

test("T7: a merged task with an uncommitted edit closes and says why it stayed", async (t) => {
  const fx = await removableMerge(t);
  writeFileSync(join(fx.path, "work.txt"), "edited");
  await fx.closes();
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(readFileSync(join(fx.path, "work.txt"), "utf8"), "edited");
  assert.equal(fx.task().kept, "It has changes that are not committed.");
  assert.equal(fx.task().removed, undefined);
  // The next launch still says it.
  await fx.runner.shutdown();
  const second = new TaskRunner(fx.profile, [offlineAdapter("pi")]);
  t.after(() => second.shutdown().catch(() => {}));
  assert.equal(taskOf(second, fx.id).kept, "It has changes that are not committed.");
});

test("T7: a commit made while the session ends keeps the worktree", async (t) => {
  const fx = await removableMerge(t);
  const { sessions } = closerOf(fx.runner);
  const stop = sessions.stop.bind(sessions);
  sessions.stop = async (key) => {
    fx.commit(fx.id, "late");
    await stop(key);
  };
  await fx.closes();
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(existsSync(join(fx.path, "late.txt")), true);
  assert.equal(fx.task().kept, "It has commits that are not pushed.");
});

test("T7: a newer tip saved during the check keeps a merged task's worktree", async (t) => {
  const fx = await removableMerge(t);
  const held = heldGit(t, join(fx.profile, ".."), "ls-files -v");
  const closing = fx.closes();
  await until(held.reached);
  // As a pass that began while the task was still open would.
  const { store } = fx.runner as unknown as { store: TaskStore };
  store.saveTip(fx.id, git(fx.project, "rev-parse", "HEAD"));
  held.release();
  await closing;
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(fx.task().kept, "It has commits that are not pushed.");
});

test("T7: a commit that no read has saved still keeps a merged task's worktree", async (t) => {
  const fx = await removableMerge(t);
  const held = heldGit(t, join(fx.profile, ".."), "ls-files -v");
  const closing = fx.closes();
  // The check has passed `status` and not yet read `HEAD`.
  await until(held.reached);
  fx.commit(fx.id, "late");
  held.release();
  await closing;
  assert.equal(fx.trashed.mock.callCount(), 0);
  assert.equal(existsSync(join(fx.path, "late.txt")), true);
  assert.equal(fx.task().kept, "It has commits that are not pushed.");
  // Still marked merged: only the check of `HEAD` itself kept it.
  assert.equal(typeof fx.saved(fx.id).mergedAt, "number");
});

test("a refused Trash is named on a merged task", async (t) => {
  const fx = await removableMerge(t, async () => {
    throw new Error("The Trash refused.");
  });
  await fx.closes();
  assert.equal(existsSync(join(fx.path, ".env")), true);
  assert.equal(registered(fx.project, fx.path), true);
  assert.equal(fx.task().kept, "The Trash did not take it: The Trash refused.");
});

// A GitHub that the test answers by hand.
async function gitHubTask(t: Parameters<typeof gitFixture>[0]) {
  const asked: {
    input: PullInput;
    answer(pull?: PullRequest): void;
    fail(): void;
  }[] = [];
  const fx = await delivering(t, 60_000, {
    pullRequest: (input, signal) =>
      new Promise((answer, reject) => {
        const fail = () => reject(new Error("GitHub cannot be asked."));
        signal.addEventListener("abort", fail, { once: true });
        asked.push({ input, answer, fail });
      }),
  });
  const id = await fx.start("Deliver");
  // Behind the first turn's own read of the tip.
  await fx.runner.checkMerges();
  git(fx.worktree(id), "switch", "-qc", "work");
  const tip = fx.commit(id, "work");
  const pull: PullRequest = {
    number: 57,
    url: "https://github.com/o/r/pull/57",
    state: "open",
    checks: "passed",
  };
  return {
    ...fx,
    id,
    tip,
    pull,
    asked,
    shown: () => taskOf(fx.runner, id).pull,
    // Every read and question of earlier turns and passes is over.
    idle: () =>
      until(() => !(fx.runner as unknown as { remoteWork: Set<unknown> }).remoteWork.size),
    // A pass, up to the question it asks.
    async passAsks() {
      const count = asked.length;
      const pass = fx.runner.checkMerges();
      await until(() => asked.length > count);
      return { pass, ask: asked[count] };
    },
    async turn(work: () => void = () => {}) {
      const count = asked.length;
      fx.context().turn(async () => work());
      await nextTurn();
      return count;
    },
  };
}

test("GitHub is asked about a pushed tip by its own branch, and only that link opens", async (t) => {
  const fx = await gitHubTask(t);
  const { runner, id, tip, pull, asked, shown } = fx;
  await runner.checkMerges();
  assert.equal(asked.length, 0, "nothing is pushed yet");

  // Another branch holds the commit too: the local one's name is asked about.
  fx.push(id, "also");
  fx.push(id, "work");
  const first = await fx.passAsks();
  assert.deepEqual(first.ask.input, {
    project: fx.project,
    remote: "origin",
    branch: "work",
    tip,
  });
  assert.equal(shown(), undefined);
  first.ask.answer(pull);
  await first.pass;
  assert.deepEqual(shown(), pull);
  assert.equal(runner.openLink({ taskId: id, url: pull.url }), pull.url);
  assert.throws(() => runner.openLink({ taskId: id, url: `${pull.url}/files` }), /isn't in/);

  // The old answer stays while a pass asks again, and a failure takes it away.
  const again = await fx.passAsks();
  assert.deepEqual(shown(), pull);
  again.ask.fail();
  await again.pass;
  assert.equal(shown(), undefined);
  assert.throws(() => runner.openLink({ taskId: id, url: pull.url }), /isn't in/);

  // Only the target holds the commit now: nothing to ask about.
  fx.push(id, "main");
  git(fx.worktree(id), "push", "-q", "origin", "--delete", "work", "also");
  const count = asked.length;
  await runner.checkMerges();
  assert.equal(asked.length, count);
});

test("a turn's end drops the tick at once, and a late answer does not bring it back", async (t) => {
  const fx = await gitHubTask(t);
  const { runner, id, pull, asked, shown } = fx;
  fx.push(id, "work");
  const first = await fx.passAsks();
  first.ask.answer(pull);
  await first.pass;

  // Also when the turn changed nothing: the next answer says what is true now.
  const same = await fx.turn();
  assert.equal(shown(), undefined);
  await until(() => asked.length > same);
  asked[same].answer(pull);
  await until(() => !!shown());

  // Of two asks in flight the later one wins, also with nothing.
  const older = await fx.turn();
  await until(() => asked.length > older);
  const later = await fx.passAsks();
  later.ask.answer(undefined);
  await later.pass;
  asked[older].answer(pull);
  await nextTurn();
  assert.equal(shown(), undefined);

  // A pass is waiting for GitHub while a turn commits: its answer is about the old commit.
  const stale = await fx.passAsks();
  const count = await fx.turn(() => fx.commit(id, "more"));
  stale.ask.answer(pull);
  await stale.pass;
  await fx.idle();
  assert.equal(shown(), undefined);
  assert.equal(asked.length, count, "the new commit is not pushed");

  // A commit made outside any turn is found by the next pass.
  fx.push(id, "work");
  const pushed = await fx.passAsks();
  pushed.ask.answer(pull);
  await pushed.pass;
  assert.deepEqual(shown(), pull);
  fx.commit(id, "by-hand");
  await runner.checkMerges();
  assert.equal(shown(), undefined);

  // Also by a read that asks nothing, as before a close; an answer on its way is then old.
  fx.push(id, "work");
  const shownAgain = await fx.passAsks();
  shownAgain.ask.answer(pull);
  await shownAgain.pass;
  // A tip that cannot be read drops it too, and there is nothing to ask about.
  const head = join(git(fx.worktree(id), "rev-parse", "--absolute-git-dir"), "HEAD");
  const branch = readFileSync(head);
  writeFileSync(head, "garbage\n");
  const before = asked.length;
  await runner.checkMerges();
  assert.equal(shown(), undefined);
  assert.equal(asked.length, before);
  writeFileSync(head, branch);
  const restored = await fx.passAsks();
  restored.ask.answer(pull);
  await restored.pass;
  const inFlight = await fx.passAsks();
  assert.deepEqual(shown(), pull);
  fx.commit(id, "last");
  await (runner as unknown as { currentTip(id: string): Promise<unknown> }).currentTip(id);
  assert.equal(shown(), undefined);
  inFlight.ask.answer(pull);
  await inFlight.pass;
  assert.equal(shown(), undefined);

  // A quit does not wait for GitHub.
  fx.push(id, "work");
  const pending = await fx.passAsks();
  await runner.shutdown();
  await pending.pass;
});
