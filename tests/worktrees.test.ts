import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { git, gitFixture } from "../.harness/fixture";
import { prepareTask } from "../src/main/worktrees";
import { newTask } from "../src/shared/contracts";

const model = { provider: "fixture", model: "demo", account: "offline" };

test("two concurrent tasks check out pinned commits without touching staged, unstaged or untracked work", async (t) => {
  const { project, profile, file } = gitFixture(t);
  function source() {
    return [
      git(project, "rev-parse", "HEAD"),
      git(project, "branch", "--show-current"),
      git(project, "status", "--porcelain"),
      git(project, "show", ":notes.txt"),
      readFileSync(file, "utf8"),
      readFileSync(join(project, "untracked"), "utf8"),
    ];
  }
  const before = source();
  const [one, two] = await Promise.all([
    prepareTask(profile, { ...model, project, base: "baseline", backend: "pi", brief: "First" }),
    prepareTask(profile, { ...model, project, base: "main", backend: "claude", brief: "Second" }),
  ]);
  assert.notEqual(one.worktree, two.worktree);
  assert.notEqual(one.id, two.id);
  for (const task of [one, two]) {
    assert.equal(git(task.worktree, "rev-parse", "HEAD"), task.base);
    assert.equal(git(task.worktree, "branch", "--show-current"), "");
    assert.equal(git(task.worktree, "status", "--porcelain"), "");
  }
  assert.equal(readFileSync(join(one.worktree, "notes.txt"), "utf8"), "initial");
  git(one.worktree, "switch", "-qc", "task-branch");
  writeFileSync(join(one.worktree, "notes.txt"), "new edit");
  assert.equal(readFileSync(join(two.worktree, "notes.txt"), "utf8"), "committed");
  writeFileSync(join(two.worktree, "notes.txt"), "second edit");
  assert.deepEqual(source(), before);
});

test("invalid roots, refs, source-contained profiles and symlinked worktree folders are rejected", async (t) => {
  const { project, profile } = gitFixture(t);
  const details = { ...model, project, base: "HEAD", backend: "pi" as const, brief: "Review" };
  const nested = join(project, "nested");
  mkdirSync(nested);
  await assert.rejects(prepareTask(profile, { ...details, project: nested }), /root folder/);
  await assert.rejects(
    prepareTask(profile, { ...details, base: "missing" }),
    /branch, tag or commit/,
  );
  await assert.rejects(
    prepareTask(profile, { ...details, base: "HEAD:notes.txt" }),
    /branch, tag or commit/,
  );
  await assert.rejects(prepareTask(nested, details), /outside/);
  symlinkSync(project, join(profile, "worktrees"));
  await assert.rejects(prepareTask(profile, details), /symbolic link/);
  assert.equal(git(project, "worktree", "list").split("\n").length, 1);
});

test("a request contains only a selected repository token, allowed worker, base and brief", () => {
  const input = {
    ...model,
    projectToken: crypto.randomUUID(),
    backend: "pi",
    base: "HEAD",
    brief: "Check",
  };
  assert.ok(newTask.safeParse(input).success);
  for (const change of [
    { project: "/tmp" },
    { mode: "ship-plan" },
    { workflow: { skillRoots: ["/tmp"] } },
    { backend: "shell" },
    { model: "" },
    { account: null },
    { provider: "bad\nvalue" },
    { brief: " " },
    { base: "-h" },
    { base: "foo\0bar" },
  ]) {
    assert.ok(!newTask.safeParse({ ...input, ...change }).success);
  }
});
