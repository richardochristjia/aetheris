import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { git, gitFixture } from "../.harness/fixture";
import { offlineAdapter } from "../.harness/providers";
import { evidenceBaseline, evidenceRevision } from "../src/main/evidence";
import { SessionError, type SessionContext } from "../src/main/session/manager";
import { TaskStore } from "../src/main/storage";
import { TaskRunner } from "../src/main/task-runner";
import { verifyShipPlanFolder, WorkflowObserver } from "../src/main/workflow";
import type { WorkflowView } from "../src/shared/contracts";

const details = {
  provider: "offline",
  account: "fixture",
  model: "demo",
  backend: "claude",
  base: "main",
  brief: "Improve the notes",
  mode: "forge",
} as const;

test("Forge records worktree evidence before one discovered command, independent of the dirty checkout", async (t) => {
  const { project, profile } = gitFixture(t);
  const plan = ".plans/old/plan.md";
  const review = "reviews/nested/plan.html";
  mkdirSync(join(project, ".plans/old"), { recursive: true });
  mkdirSync(join(project, "reviews/nested"), { recursive: true });
  writeFileSync(join(project, plan), "old plan");
  writeFileSync(join(project, review), "old review");
  git(project, "add", "-f", plan, review);
  git(project, "commit", "-qm", "Previous reviews", "--", plan, review);
  writeFileSync(join(project, review), "dirty review");

  const prompts: string[] = [];
  const roots: (readonly string[] | undefined)[] = [];
  const adapter = offlineAdapter("claude", async (spec, _context, text) => {
    prompts.push(text);
    roots.push(spec.workflow?.skillRoots);
    if (spec.role === "worker") writeFileSync(join(spec.worktree, review), "current review");
  });
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  const task = await runner.start({ project, ...details });
  assert.equal(task.mode, "forge");
  assert.equal(task.state, "active");
  assert.deepEqual(prompts, ["/fixture:forge Improve the notes"]);
  assert.deepEqual(roots, [["/fixture/skills/forge"]]);
  await runner.shutdown();

  const store = new TaskStore(profile);
  t.after(() => store.close());
  const row = store.get(task.id);
  assert.equal(row?.mode, "forge");
  const baseline = store.baseline(task.id);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.deepEqual(baseline, { [plan]: hash("old plan"), [review]: hash("old review") });
  assert.throws(() => store.saveBaseline(task.id, 1, {}), /Stale/);
  assert.ok(row);
  assert.equal(await evidenceRevision(row.worktree, review), hash("current review"));
  assert.equal(await evidenceRevision(project, review), hash("dirty review"));
  assert.ok(!("baseline" in task));
});

test("failed preflight or unsupported mode creates no worktree and never silently starts an ordinary session", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const adapter = offlineAdapter("claude", async (_spec, _context, brief) => {
    prompts.push(brief);
  });
  const runner = new TaskRunner(profile, [adapter, offlineAdapter("pi")]);
  await runner.discover();
  const input = { ...details, project };
  await assert.rejects(runner.start({ ...input, backend: "pi" }), /Forge is unavailable/);
  adapter.preflightWorkflow = async () => {
    throw new SessionError("Missing Forge command");
  };
  await assert.rejects(runner.start(input), /Missing Forge/);
  assert.equal(git(project, "worktree", "list").split("\n").length, 1);
  assert.deepEqual(prompts, []);
  const [connection] = await runner.discover();
  assert.equal(connection.options[0].workflow, false);
  assert.equal(connection.workflowIssue, "Missing Forge command");
  const task = await runner.start({ ...input, mode: "ordinary" });
  assert.equal(task.mode, "ordinary");
  assert.deepEqual(prompts, [details.brief]);
  await runner.shutdown();
});

test("evidence excludes links, unrelated files and paths outside the worktree", async (t) => {
  const { project, profile } = gitFixture(t);
  writeFileSync(join(profile, "outside.html"), "outside");
  symlinkSync(profile, join(project, "reviews"));
  symlinkSync(join(profile, "outside.html"), join(project, "linked.html"));
  assert.deepEqual(await evidenceBaseline(project), {});
  for (const name of [
    "linked.html",
    "reviews/outside.html",
    "../profile/outside.html",
    join(profile, "outside.html"),
    "notes.txt",
  ]) {
    await assert.rejects(evidenceRevision(project, name));
  }
});

test("Ship Plan launch accepts only an explicit current canonical plan folder", async (t) => {
  const { project } = gitFixture(t);
  const plan = ".plans/notes";
  mkdirSync(join(project, plan), { recursive: true });
  writeFileSync(join(project, plan, "plan.md"), "Approved plan");
  writeFileSync(join(project, plan, "tasks.md"), "- [ ] Test");
  writeFileSync(join(project, plan, "tier.md"), "TIER: L\nLOOP: phased\nDELIVERY: local");
  const baseline = await evidenceBaseline(project);
  await assert.rejects(verifyShipPlanFolder(project, plan, baseline), /Stale workflow file/);
  symlinkSync("notes", join(project, ".plans/escape"));
  for (const folder of [
    join(project, plan),
    `${plan}/`,
    `${plan}\n`,
    ".plans/../.plans/notes",
    ".plans/escape",
  ])
    await assert.rejects(verifyShipPlanFolder(project, folder, {}));
  assert.deepEqual(await verifyShipPlanFolder(project, plan, {}), {
    slug: "notes",
    loop: "phased",
  });
});

async function until(predicate: () => boolean) {
  for (let i = 0; i < 250 && !predicate(); i++) await setTimeout(20);
  assert.ok(predicate());
}

function runnerFiles(worktree: string, slug: string, state: string) {
  const root = join(worktree, ".plans", slug);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "plan.md"), "Tier S. Change notes.");
  writeFileSync(join(root, "tasks.md"), "- [x] Change notes");
  writeFileSync(join(root, "tier.md"), "TIER: S\nLOOP: micro\nDELIVERY: local (user)\n");
  writeFileSync(join(root, "run-state.md"), state);
  return join(root, "run-state.md");
}

const ship = {
  type: "helper",
  id: "private-runner",
  name: "Sensitive prompt",
  state: "running",
  shipPlan: "notes",
  runId: "01",
} as const;

test("a quiet parent preserves one live runner, nested helpers, checkpoint states and local delivery proof", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  let ctx!: SessionContext;
  let worktree = "";
  let checkpoint = "";
  let launches = 0;
  const adapter = offlineAdapter("claude", async (spec, context, text) => {
    assert.ok(spec.worktree);
    worktree = spec.worktree;
    ctx = context;
    prompts.push(text);
    if (text === "/fixture:approve-plan") {
      launches++;
      checkpoint = runnerFiles(
        worktree,
        "notes",
        "## Build\nstatus: done\noutcome: no secrets here\n## Verify\nstatus: skipped\noutcome: no command\n## CI status\nstatus: failed\noutcome: private information\n## Deliver\nstatus: done\n",
      );
      context.emit(ship, "start");
      context.emit(ship, "start");
      context.emit(ship, "repeated-start");
      // A real turn lasts as long as its helpers do.
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve()),
      );
      return;
    }
    context.emit({
      type: "text",
      text: "## Problem\nNotes\n## Solution\nFix\n## Acceptance criteria\nSaved",
    });
  });
  const runner = new TaskRunner(profile, [adapter]);

  await runner.discover();
  await runner.start({ ...details, project });
  const task = () => runner.list()[0];
  const conversation = task().conversation;
  assert.ok(conversation);
  const { id, revision } = conversation.offers[0];
  const reply = {
    session: conversation.session,
    answer: { kind: "plan", id, revision, approve: true },
  } as const;
  runner.respond(reply);
  assert.throws(() => runner.respond(reply), /expired/);
  await until(() => task().workflow?.steps.length === 4);
  assert.equal(launches, 1);
  assert.deepEqual(prompts, ["/fixture:forge Improve the notes", "/fixture:approve-plan"]);
  const workflow = task().workflow;
  assert.equal(workflow?.phase, "ship-plan");
  assert.deepEqual(workflow.helpers, [{ id: 1, name: "Ship Plan", state: "running" }]);
  assert.deepEqual(
    workflow.steps.map((s) => s.status),
    ["done", "skipped", "failed", "incomplete"],
  );
  assert.equal(workflow.delivery?.status, "planned");
  assert.equal(task().state, "active");
  assert.equal(task().conversation?.checkSession, false);
  assert.doesNotMatch(JSON.stringify(workflow), /Sensitive|private/);
  const nested = { ...ship, id: "child", parentId: ship.id, shipPlan: undefined };
  ctx.emit(nested);
  ctx.emit({ ...nested, runId: "02" });
  ctx.emit({ ...nested, state: "completed" });
  ctx.emit({ ...nested, runId: "00" });
  assert.deepEqual(task().workflow?.helpers[1], {
    id: 2,
    parentId: 1,
    name: "Helper",
    state: "running",
  });
  ctx.emit({ ...nested, runId: "02", state: "stopped" });
  assert.equal(task().workflow?.helpers[1].state, "stopped");

  writeFileSync(checkpoint, "## Deliver\nstatus: done\noutcome: branch notes, not pushed\n");
  await until(() => task().workflow?.delivery?.status === "reported");
  git(worktree, "switch", "-qc", "notes");
  git(worktree, "commit", "-qm", "Offline fixture", "--allow-empty");
  ctx.emit({ ...ship, state: "completed" });
  await until(() => task().workflow?.delivery?.status === "verified");
  assert.equal(task().workflow?.helpers[0].state, "completed");
  ctx.emit({ ...ship, id: "another-runner" });
  assert.match(task().workflow?.issue ?? "", /Multiple/);
  assert.equal(launches, 1);
  await runner.shutdown();
});

test("old plans, unrelated checkpoints and text never imply approval or delivery", async (t) => {
  const { profile, project } = gitFixture(t);
  runnerFiles(project, "notes", "## Deliver\nstatus: done\noutcome: stale\n");
  git(project, "add", "-f", ".plans");
  git(project, "commit", "-qm", "Existing plan", "--", ".plans");
  let ctx!: SessionContext;
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (spec, context) => {
      ctx = context;
      assert.ok(spec.worktree);
      runnerFiles(spec.worktree, "other", "## Deliver\nstatus: done\noutcome: unrelated\n");
      context.emit({ type: "text", text: "ship-plan complete, approval received" });
    }),
  ]);

  await runner.discover();
  await runner.start({ ...details, project });
  const view = () => runner.list()[0].workflow;
  assert.equal(view(), undefined);
  ctx.emit({ type: "approve-plan" });
  assert.equal(view()?.phase, "approve-plan");
  ctx.emit(ship);
  await until(() => !!view()?.issue);
  assert.deepEqual(view()?.steps, []);
  assert.equal(view()?.delivery, undefined);
  ctx.emit({ type: "end", state: "interrupted" });
  ctx.emit({ ...ship, state: "completed" });
  assert.equal(view()?.helpers[0].state, "interrupted");
  assert.equal(runner.list()[0].state, "interrupted");
  await runner.shutdown();
});

test("shutdown retains the final checkpoint when the runner finishes during its first poll", async (t) => {
  const { project, profile } = gitFixture(t);
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (spec, context) => {
      assert.ok(spec.worktree);
      const file = runnerFiles(spec.worktree, "notes", "## Build\nstatus: done\noutcome: ok\n");
      context.emit({ type: "approve-plan" });
      context.emit(ship);
      writeFileSync(file, "## Deliver\nstatus: done\noutcome: branch notes, not pushed\n");
      context.emit({ ...ship, state: "completed" });
    }),
  ]);
  await runner.discover();
  const task = await runner.start({ ...details, project });
  await runner.shutdown();

  const store = new TaskStore(profile);
  t.after(() => store.close());
  const saved = store.workflow(task.id);
  assert.equal(saved?.saved, true);
  assert.equal(saved?.helpers[0].state, "completed");
  assert.deepEqual(saved?.steps, [{ name: "Deliver", status: "done" }]);
  assert.equal(saved?.delivery?.status, "reported");
  assert.equal(store.get(task.id)?.state, "interrupted");
});

test("a turn's end ends its helpers, and a helper's own helper only when the turn was stopped", async (t) => {
  const { project } = gitFixture(t);
  let view!: WorkflowView;
  const observer = new WorkflowObserver(project, "main", {}, (next) => (view = next));
  const states = () => view.helpers.map((helper) => helper.state);
  const checkpoint = runnerFiles(project, "notes", "## Build\nstatus: done\noutcome: ok\n");
  observer.receive({ type: "approve-plan" });
  observer.receive(ship);
  observer.receive({ ...ship, id: "child", parentId: ship.id, shipPlan: undefined });
  // A parent that was never seen leaves no `parentId` in the view, and is a parent all the same.
  observer.receive({ ...ship, id: "orphan", parentId: "unseen", shipPlan: undefined });
  await until(() => view.steps.length === 1);

  writeFileSync(checkpoint, "## Deliver\nstatus: done\noutcome: branch notes, not pushed\n");
  observer.receive({ type: "turn-end" });
  assert.deepEqual(states(), ["completed", "running", "running"]);
  observer.receive({ type: "turn-end", stopped: true });
  assert.deepEqual(states(), ["completed", "stopped", "stopped"]);
  // The Ship Plan's last read is on its way.
  await observer.close();
  assert.deepEqual(view.steps, [{ name: "Deliver", status: "done" }]);
});
