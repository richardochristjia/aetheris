import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { git, gitFixture, localRemote } from "../.harness/fixture";
import { startPoint } from "../src/main/branches";
import { isTaskFolder } from "../src/main/task-folder";
import {
  brief,
  checkRepository,
  diffSummary,
  hasOriginalWorktree,
  initRepository,
  prepareTask,
  verifyLocalBranch,
} from "../src/main/worktrees";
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
    prepareTask(profile, {
      ...model,
      project,
      base: "baseline",
      backend: "pi",
      brief: "First",
      readOnly: true,
    }),
    prepareTask(profile, {
      ...model,
      project,
      base: "main",
      backend: "claude",
      brief: "Second",
    }),
  ]);
  assert.notEqual(one.worktree, two.worktree);
  assert.notEqual(one.id, two.id);
  assert.equal(one.readOnly, true);
  assert.equal(two.readOnly, false);
  // An ordinary editing task has its own branch at once; a read-only one stays detached.
  assert.equal(git(one.worktree, "branch", "--show-current"), "");
  assert.equal(git(two.worktree, "branch", "--show-current"), "second");
  for (const task of [one, two]) {
    assert.equal(git(task.worktree, "rev-parse", "HEAD"), task.base);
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
  const details = {
    ...model,
    project,
    base: "HEAD",
    backend: "pi" as const,
    brief: "Review",
  };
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

test("a request contains only a registered repository id, allowed worker, base and brief", () => {
  const input = {
    ...model,
    repositoryId: crypto.randomUUID(),
    backend: "pi",
    base: "HEAD",
    brief: "Check",
  };
  assert.ok(newTask.safeParse(input).success);
  for (const change of [
    { project: "/tmp" },
    { mode: "ship-plan" },
    { mode: "question" },
    { readOnly: 1 },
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

test("recovery requires the original linked checkout, even for two tasks in one repository", async (t) => {
  const { project, profile } = gitFixture(t);
  const input = {
    ...model,
    project,
    base: "main",
    backend: "pi" as const,
    brief: "Review",
  };
  const one = await prepareTask(profile, input);
  const two = await prepareTask(profile, input);
  assert.ok(await hasOriginalWorktree(profile, one));
  const saved = `${one.worktree}-saved`;
  renameSync(one.worktree, saved);
  assert.equal(await hasOriginalWorktree(profile, one), false);
  renameSync(two.worktree, one.worktree);
  renameSync(saved, two.worktree);
  assert.equal(await hasOriginalWorktree(profile, one), false);
  assert.equal(await hasOriginalWorktree(profile, two), false);
});

test("local verification needs a matching branch strictly ahead of the pinned commit", async (t) => {
  const { project, profile } = gitFixture(t);
  const { worktree, base } = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Verify delivery",
  });
  const verified = () => verifyLocalBranch(worktree, "notes", base);
  git(worktree, "switch", "-qc", "notes", "baseline");
  assert.equal(await verified(), false);
  git(worktree, "switch", "-qc", "other");
  git(worktree, "commit", "-qm", "Diverged", "--allow-empty");
  assert.equal(await verifyLocalBranch(worktree, "other", base), false);
  git(worktree, "switch", "-q", "notes");
  git(worktree, "merge", "-q", "--ff-only", base);
  assert.equal(await verified(), false);
  git(worktree, "commit", "-qm", "Descendant", "--allow-empty");
  assert.ok(await verified());
  assert.equal(await verifyLocalBranch(worktree, "other", base), false);
});

test("the diff summary counts committed, uncommitted, untracked and binary changes against the base", async (t) => {
  const { project, profile } = gitFixture(t);
  const { worktree, base } = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Diff",
    readOnly: true,
  });
  const clean = { ahead: false, dirty: false, pushed: false };
  assert.deepEqual(await diffSummary(worktree, base), {
    files: [],
    more: 0,
    added: 0,
    removed: 0,
    git: clean,
    paths: [],
  });
  writeFileSync(join(worktree, "committed.txt"), "a\nb\n");
  git(worktree, "add", "committed.txt");
  git(worktree, "commit", "-qm", "Add");
  writeFileSync(join(worktree, "notes.txt"), "one\ntwo\nthree");
  writeFileSync(join(worktree, "image.bin"), Buffer.from([0, 1, 2]));
  git(worktree, "add", "image.bin");
  assert.deepEqual(await diffSummary(worktree, base), {
    files: [
      { path: "committed.txt", added: 2, removed: 0 },
      { path: "image.bin", added: 0, removed: 0 },
      { path: "notes.txt", added: 3, removed: 1 },
    ],
    more: 0,
    added: 5,
    removed: 1,
    git: { ahead: true, dirty: true, pushed: false },
    paths: ["committed.txt", "image.bin", "notes.txt"],
  });
  writeFileSync(join(worktree, "fresh.txt"), "x\ny\n");
  writeFileSync(join(worktree, "fresh2.txt"), "z");
  const summary = await diffSummary(worktree, base);
  assert.equal(summary.files.length, 5);
  assert.equal(summary.more, 0);
  assert.deepEqual([summary.added, summary.removed], [8, 1]);
  assert.deepEqual(summary.paths, [
    "committed.txt",
    "fresh.txt",
    "fresh2.txt",
    "image.bin",
    "notes.txt",
  ]);
  const other = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "New",
    readOnly: true,
  });
  writeFileSync(join(other.worktree, "fresh.txt"), "x\ny\n");
  assert.deepEqual(await diffSummary(other.worktree, other.base), {
    files: [{ path: "fresh.txt", added: 2, removed: 0 }],
    more: 0,
    added: 2,
    removed: 0,
    git: { ahead: false, dirty: true, pushed: false },
    paths: ["fresh.txt"],
  });
});

test("the diff summary never follows untracked symlinks", async (t) => {
  const { project, profile } = gitFixture(t);
  const { worktree, base } = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Diff",
    readOnly: true,
  });
  const fifo = join(profile, "pipe");
  execFileSync("mkfifo", [fifo]);
  symlinkSync(fifo, join(worktree, "pipe"));
  writeFileSync(join(worktree, "large.txt"), "line\n".repeat(300_000));
  let timer: NodeJS.Timeout | undefined;
  try {
    const summary = await Promise.race([
      diffSummary(worktree, base),
      new Promise<null>((done) => (timer = setTimeout(() => done(null), 2000))),
    ]);
    assert.deepEqual(summary, {
      files: [
        { path: "large.txt", added: 300_000, removed: 0 },
        { path: "pipe", added: 1, removed: 0 },
      ],
      more: 0,
      added: 300_001,
      removed: 0,
      git: { ahead: false, dirty: true, pushed: false },
      paths: ["large.txt", "pipe"],
    });
  } finally {
    clearTimeout(timer);
    // Release a reader blocked on the FIFO so a failing run does not hang the test process.
    try {
      closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch {}
  }
});

test("the diff summary ignores a core.fsmonitor hook from the repository config", async (t) => {
  const { project, profile } = gitFixture(t);
  const { worktree, base } = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Diff",
  });
  const marker = join(profile, "fsmonitor-ran");
  const hook = join(profile, "fsmonitor.sh");
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  git(project, "config", "core.fsmonitor", hook);
  writeFileSync(join(worktree, "notes.txt"), "changed");
  await diffSummary(worktree, base);
  assert.equal(existsSync(marker), false);
});

async function editingTask(t: TestContext) {
  const { project, profile } = gitFixture(t);
  const task = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Diff",
  });
  // These tests choose their own branches.
  git(task.worktree, "switch", "-q", "--detach");
  return { ...task, profile };
}

const lines = (count: number) => "line\n".repeat(count);

test("the diff summary totals every committed, staged, unstaged and new file and changes nothing", async (t) => {
  const { worktree, base, profile } = await editingTask(t);
  for (const n of [1, 2, 3]) writeFileSync(join(worktree, `committed${n}.txt`), lines(17));
  git(worktree, "add", ".");
  git(worktree, "commit", "-qm", "Add");
  for (const n of [1, 2]) writeFileSync(join(worktree, `staged${n}.txt`), lines(17));
  git(worktree, "add", ".");
  writeFileSync(join(worktree, "notes.txt"), lines(17));
  for (const n of [1, 2, 3]) writeFileSync(join(worktree, `new${n}.txt`), lines(17));

  const scratch = join(profile, "tmp");
  mkdirSync(scratch);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const index = join(git(worktree, "rev-parse", "--absolute-git-dir"), "index");
  const status = git(worktree, "status", "--porcelain");
  const bytes = readFileSync(index);
  const summary = await diffSummary(worktree, base);
  assert.deepEqual(readFileSync(index), bytes);
  assert.equal(git(worktree, "status", "--porcelain"), status);
  assert.deepEqual(readdirSync(scratch), []);
  assert.equal(summary.files.length, 9);
  assert.equal(summary.more, 0);
  assert.equal(summary.paths.length, 9);
  assert.deepEqual([summary.added, summary.removed], [153, 1]);
});

test("the diff summary lists 1,000 files at most, and the short one three", async (t) => {
  const { worktree, base } = await editingTask(t);
  for (let n = 0; n < 1002; n++) writeFileSync(join(worktree, `new${n}.txt`), "x\n");
  const summary = await diffSummary(worktree, base);
  assert.deepEqual([summary.files.length, summary.more, summary.added], [1000, 2, 1002]);
  assert.equal(summary.paths.length, 1002);
  const short = brief(summary);
  assert.deepEqual([short.files.length, short.more, short.added], [3, 999, 1002]);
  assert.deepEqual(brief(short), short);
});

test("the diff summary counts a same-size rewrite made right after a commit", async (t) => {
  const { worktree } = await editingTask(t);
  const file = join(worktree, "notes.txt");
  // Git can only miss the rewrite when it shares a second with the commit and the call comes later.
  const nextSecond = () => new Promise((done) => setTimeout(done, 1000 - (Date.now() % 1000) + 20));
  await nextSecond();
  writeFileSync(file, "first");
  git(worktree, "commit", "-qam", "Round");
  writeFileSync(file, "other");
  await nextSecond();
  const { paths } = await diffSummary(worktree, git(worktree, "rev-parse", "HEAD"));
  assert.deepEqual(paths, ["notes.txt"]);
});

test("the diff summary skips a nested repository without a commit and counts the rest", async (t) => {
  const { worktree, base } = await editingTask(t);
  mkdirSync(join(worktree, "nested"));
  git(join(worktree, "nested"), "init", "-q");
  writeFileSync(join(worktree, "nested", "inner.txt"), "inner\n");
  writeFileSync(join(worktree, "new.txt"), "new\n");
  assert.deepEqual((await diffSummary(worktree, base)).paths, ["new.txt"]);
});

test("a new file Git can't read keeps the summary", async (t) => {
  const { worktree, base } = await editingTask(t);
  writeFileSync(join(worktree, "notes.txt"), "one\ntwo");
  writeFileSync(join(worktree, "secret"), "x\n", { mode: 0o000 });
  const summary = await diffSummary(worktree, base);
  assert.deepEqual(summary.paths, ["notes.txt", "secret"]);
  assert.deepEqual([summary.added, summary.removed], [2, 1]);
});

test("the diff summary counts a new file outside a sparse checkout", async (t) => {
  const { worktree } = await editingTask(t);
  const old = join(worktree, "out", "old");
  mkdirSync(join(worktree, "out"));
  writeFileSync(old, "a\n");
  git(worktree, "add", "out");
  git(worktree, "commit", "-qm", "Add");
  const base = git(worktree, "rev-parse", "HEAD");
  git(worktree, "sparse-checkout", "set", "in");
  assert.equal(existsSync(old), false);
  mkdirSync(join(worktree, "out"), { recursive: true });
  writeFileSync(join(worktree, "out", "new"), "1\n2\n");
  assert.deepEqual((await diffSummary(worktree, base)).files, [
    { path: "out/new", added: 2, removed: 0 },
  ]);
});

test("the diff summary reads uncommitted, branch and pushed state from Git", async (t) => {
  const { worktree, base, project, profile } = await editingTask(t);
  const state = async () => (await diffSummary(worktree, base)).git;
  const file = join(worktree, "notes.txt");
  writeFileSync(file, "edited");
  assert.deepEqual(await state(), { ahead: false, dirty: true, pushed: false });
  // A user's own setting must not hide new files.
  git(worktree, "checkout", "-q", "--", "notes.txt");
  git(project, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(worktree, "new.txt"), "new");
  assert.equal((await state()).dirty, true);
  git(worktree, "add", "new.txt");
  git(worktree, "commit", "-qm", "Detached");
  assert.deepEqual(await state(), { ahead: true, dirty: false, pushed: false });
  // A tag with the branch's name must not change the name.
  git(worktree, "switch", "-qc", "notes");
  git(worktree, "tag", "notes");
  assert.deepEqual(await state(), { branch: "notes", ahead: true, dirty: false, pushed: false });
  const remote = join(profile, "remote.git");
  git(profile, "init", "-q", "--bare", remote);
  git(worktree, "remote", "add", "origin", remote);
  git(worktree, "push", "-q", "origin", "refs/heads/notes");
  assert.deepEqual(await state(), { branch: "notes", ahead: true, dirty: false, pushed: true });
  git(worktree, "commit", "-qm", "Local only", "--allow-empty");
  assert.deepEqual(await state(), { branch: "notes", ahead: true, dirty: false, pushed: false });
  git(worktree, "reset", "-q", "HEAD~1");
  writeFileSync(file, "edited");
  assert.deepEqual(await state(), { branch: "notes", ahead: true, dirty: true, pushed: true });
});

test("a branch from a newer remote main with only edits does not read as pushed", async (t) => {
  const { worktree, base, profile } = await editingTask(t);
  const remote = join(profile, "remote.git");
  git(profile, "init", "-q", "--bare", remote);
  git(worktree, "remote", "add", "origin", remote);
  git(worktree, "commit", "-qm", "Someone else's", "--allow-empty");
  git(worktree, "push", "-q", "origin", "HEAD:refs/heads/main");
  git(worktree, "switch", "-qc", "mine", "origin/main");
  writeFileSync(join(worktree, "notes.txt"), "edited");
  assert.deepEqual((await diffSummary(worktree, base)).git, {
    branch: "mine",
    ahead: true,
    dirty: true,
    pushed: false,
  });
});

test("T5: a taken branch name gets a number, and the name comes from the masked first line", async (t) => {
  const { project, profile } = gitFixture(t);
  const start = async (brief: string) => {
    const task = await prepareTask(profile, {
      ...model,
      project,
      base: "main",
      backend: "pi",
      brief,
    });
    return git(task.worktree, "branch", "--show-current");
  };
  // A branch under the name, in another case, takes it too, here and on a remote.
  git(project, "branch", "Fix/login");
  assert.equal(await start("Fix"), "fix-2");
  git(project, "update-ref", "refs/remotes/origin/deja-vu", "HEAD");
  assert.equal(await start("\n  Déjà vu!  \nmore"), "deja-vu-2");
  assert.equal(await start(`Use sk-${"a1".repeat(12)} for the deploy`), "use-for-the-deploy");
  assert.equal(await start("???"), "task");
  assert.equal(await start("HEAD"), "head-2");
  const long = await start(`${"word ".repeat(20)}end`);
  assert.equal(long, "word-word-word-word-word-word-word-word-word-word");
  const twins = await Promise.all([start("Same words"), start("Same words")]);
  assert.deepEqual(twins.sort(), ["same-words", "same-words-2"]);
});

test("a partial clone loads the files a worktree needs, and an empty repository says why", async (t) => {
  const { project, profile } = gitFixture(t);
  const root = dirname(project);
  const partial = join(root, "partial");
  git(project, "config", "uploadpack.allowFilter", "true");
  git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${project}`, partial);
  const input = { ...model, backend: "pi" as const, brief: "Read", readOnly: true };
  const task = await prepareTask(profile, { ...input, project: partial, base: "main" });
  assert.equal(readFileSync(join(task.worktree, "notes.txt"), "utf8"), "committed");

  // Without its remote, the reason names more than the disk.
  const offline = join(root, "offline");
  git(root, "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${project}`, offline);
  git(offline, "remote", "set-url", "origin", `file://${root}/gone`);
  await assert.rejects(
    prepareTask(profile, { ...input, project: offline, base: "main" }),
    /A partial clone also needs its remote: connect and try again\./,
  );

  const empty = join(root, "empty");
  git(root, "init", "-q", "-b", "main", empty);
  await assert.rejects(prepareTask(profile, { ...input, project: empty, base: "main" }), {
    message: "This repository has no commits yet. Commit your files, then start the task.",
  });
  await assert.rejects(startPoint(empty, "main"), /no commits yet/);
});

test("T6: totals leave out a teammate's commits that the worker merged in", async (t) => {
  const { project, profile } = gitFixture(t);
  const { teammate } = localRemote(project);
  const task = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    start: { ref: "refs/remotes/origin/main", from: "fetched" },
    backend: "pi",
    brief: "Own work",
  });
  const { worktree, base, target } = task;
  assert.equal(target, "refs/remotes/origin/main");
  const totals = async (against = target ?? undefined) => {
    const { added, merged, git: state } = await diffSummary(worktree, base, undefined, against);
    return [added, state.ahead, merged ?? false];
  };
  const write = (cwd: string, file: string, count: number, message?: string) => {
    writeFileSync(join(cwd, file), lines(count));
    git(cwd, "add", file);
    if (message) git(cwd, "commit", "-qm", message);
  };
  const push = (file: string, count: number) => {
    write(teammate, file, count, file);
    git(teammate, "push", "-q", "origin", "main");
    git(worktree, "fetch", "-q", "origin", "main");
  };
  const merge = () => git(worktree, "merge", "-q", "--no-edit", "origin/main");
  git(worktree, "config", "user.name", "Fixture");

  write(worktree, "own.txt", 2, "Own");
  assert.deepEqual(await totals(), [2, true, false]);
  push("theirs.txt", 50);
  assert.deepEqual(await totals(), [2, true, false]);
  merge();
  assert.deepEqual(await totals(), [2, true, false]);
  write(worktree, "edit.txt", 1);
  assert.deepEqual(await totals(), [3, true, false]);
  // A task stored before targets counts from its base.
  assert.equal((await totals(""))[0], 53);

  // The teammate merges the task with a merge commit: nothing of its own is left.
  git(worktree, "commit", "-qm", "Edit");
  git(worktree, "push", "-q", "origin", "HEAD:refs/heads/work");
  git(teammate, "fetch", "-q", "origin");
  git(teammate, "merge", "-q", "--no-ff", "--no-edit", "origin/work");
  git(teammate, "push", "-q", "origin", "main");
  git(worktree, "fetch", "-q", "origin", "main");
  merge();
  assert.deepEqual(await totals(), [0, false, true]);
});

test("T6: after a fast-forward only uncommitted edits count, and a clean one shows nothing", async (t) => {
  const { project, profile } = gitFixture(t);
  const { teammate } = localRemote(project);
  const { worktree, base } = await prepareTask(profile, {
    ...model,
    project,
    base: "main",
    backend: "pi",
    brief: "Forward",
  });
  git(teammate, "commit", "-q", "--allow-empty", "-m", "Theirs");
  writeFileSync(join(teammate, "theirs.txt"), lines(9));
  git(teammate, "add", "theirs.txt");
  git(teammate, "commit", "-qm", "Lines");
  git(teammate, "push", "-q", "origin", "main");
  git(worktree, "fetch", "-q", "origin", "main");
  git(worktree, "merge", "-q", "--ff-only", "origin/main");
  const read = () => diffSummary(worktree, base, undefined, "refs/remotes/origin/main");
  const clean = await read();
  assert.deepEqual([clean.files, clean.git.ahead, clean.merged], [[], false, true]);
  writeFileSync(join(worktree, "notes.txt"), "committed\nmine\n");
  const dirty = await read();
  assert.deepEqual([dirty.added, dirty.git.ahead, dirty.merged], [2, false, true]);
});

test("a refused folder says why, and only a folder Git knows nothing about can be started", async (t) => {
  const { project, profile } = gitFixture(t);
  const folder = (name: string) => {
    const path = join(dirname(profile), name);
    mkdirSync(path);
    return path;
  };
  const refusal = async (path: string) => {
    const found = await checkRepository(path);
    assert.ok(!("project" in found));
    return [found.reason, found.canInit];
  };
  assert.deepEqual(await checkRepository(project), { project });
  assert.deepEqual(await refusal(join(profile, "gone")), ["This folder no longer exists.", false]);
  assert.deepEqual(await refusal(folder("plain")), ["This folder is not a Git repository.", true]);
  const nested = join(project, "nested");
  mkdirSync(nested);
  assert.deepEqual(await refusal(nested), [
    'This folder is inside the repository "Sample project". Choose that folder instead.',
    false,
  ]);
  const bare = folder("bare");
  git(bare, "init", "-q", "--bare");
  assert.deepEqual(await refusal(bare), [
    "This repository has no files checked out. Choose a normal clone.",
    false,
  ]);
  const broken = folder("broken");
  writeFileSync(join(broken, ".git"), "gitdir: /nowhere/at/all\n");
  assert.deepEqual(await refusal(broken), ["Git could not read this folder.", false]);
});

test("Start Git Here commits only in an empty folder, with no identity or signing key", async (t) => {
  const { profile } = gitFixture(t);
  const home = join(dirname(profile), "home");
  const empty = join(dirname(profile), "empty");
  const full = join(dirname(profile), "full");
  for (const path of [home, empty, full]) mkdirSync(path);
  writeFileSync(
    join(home, ".gitconfig"),
    "[user]\nuseConfigOnly = true\n[commit]\ngpgSign = true\n",
  );
  writeFileSync(join(empty, ".DS_Store"), "");
  writeFileSync(join(full, "secret.txt"), "not committed");
  const { HOME, XDG_CONFIG_HOME } = process.env;
  t.after(() => {
    process.env.HOME = HOME;
    if (XDG_CONFIG_HOME !== undefined) process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME;
  });
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  assert.equal(await initRepository(empty), undefined);
  assert.equal(git(empty, "log", "--format=%an %s"), "Aetheris Initial commit");
  assert.equal(git(empty, "ls-files"), "");
  assert.match((await initRepository(full)) ?? "", /^Commit your files/);
  assert.equal(git(full, "status", "--porcelain"), "?? secret.txt");
  assert.equal(git(full, "for-each-ref"), "");
  // An empty folder has no files to commit, so a failed first commit says something else.
  writeFileSync(join(home, ".gitconfig"), "[commit]\ncleanup = nonsense\n");
  const failed = join(dirname(profile), "failed");
  mkdirSync(failed);
  assert.match((await initRepository(failed)) ?? "", /^The first commit failed/);
});

test("main trashes only a task's own folder, with no link on the way", async (t) => {
  const { profile } = gitFixture(t);
  const [id, other] = [randomUUID(), randomUUID()];
  const worktrees = join(profile, "worktrees");
  mkdirSync(join(worktrees, other), { recursive: true });
  const path = join(worktrees, id);
  assert.equal(await isTaskFolder(profile, id, path), false, "missing");
  mkdirSync(path);
  assert.equal(await isTaskFolder(profile, id, path), true);
  assert.equal(await isTaskFolder(profile, id, join(worktrees, other)), false, "another task's");
  assert.equal(await isTaskFolder(profile, id, `${path}/`), false);
  mkdirSync(join(worktrees, "notes"));
  assert.equal(await isTaskFolder(profile, "notes", join(worktrees, "notes")), false);
  assert.equal(await isTaskFolder(profile, "..", profile), false);
  // A link to another task's folder sits directly in `worktrees/` all the same.
  rmSync(path, { recursive: true });
  symlinkSync(join(worktrees, other), path);
  assert.equal(await isTaskFolder(profile, id, path), false, "a linked folder");
  renameSync(worktrees, join(profile, "moved"));
  symlinkSync(join(profile, "moved"), worktrees);
  assert.equal(await isTaskFolder(profile, other, join(worktrees, other)), false, "linked parent");
});
