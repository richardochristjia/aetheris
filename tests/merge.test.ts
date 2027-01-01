import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { git, gitFixture, localRemote } from "../.harness/fixture";
import { startPoint } from "../src/main/branches";
import { findMerge, mergeRefs, workTip } from "../src/main/merge";
import { prepareTask } from "../src/main/worktrees";

function commit(cwd: string, file: string, text: string) {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}

function prepare(profile: string, project: string, start?: Awaited<ReturnType<typeof startPoint>>) {
  return prepareTask(profile, {
    provider: "fixture",
    model: "demo",
    account: "offline",
    backend: "pi",
    brief: "Work",
    project,
    base: "main",
    start,
  });
}

/** A task on a remote's `main`, a teammate who merges there, and both reads of the task. */
async function onRemote(t: TestContext, shared?: string) {
  const { project, profile } = gitFixture(t);
  const { teammate } = localRemote(project);
  if (shared !== undefined) {
    commit(teammate, "shared.txt", shared);
    git(teammate, "push", "-q", "origin", "main");
  }
  const task = await prepare(profile, project, await startPoint(project, "main"));
  const { worktree, base } = task;
  const target = task.target ?? "";
  const branch = git(worktree, "branch", "--show-current");
  return {
    project,
    teammate,
    worktree,
    base,
    target,
    branch,
    tip: (saved?: string) => workTip(worktree, base, target, saved),
    found: async (commit: string, seen = new Map<string, string>()) =>
      findMerge(project, commit, await mergeRefs(project, target), seen),
    fetch: () => git(project, "fetch", "-q", "--prune", "origin"),
    push: () => git(worktree, "push", "-q", "-f", "origin", "HEAD"),
    /** What a host does to `main`, then what the app fetches. */
    host(...steps: string[][]) {
      git(teammate, "fetch", "-q", "origin");
      for (const step of steps) git(teammate, ...step);
      git(teammate, "push", "-q", "origin", "main");
      git(project, "fetch", "-q", "origin");
    },
  };
}

const squash = (ref: string) => [
  ["merge", "-q", "--squash", ref],
  ["commit", "-qm", "Squashed"],
];

const ways = {
  squash: (_base: string, branch: string) => squash(`origin/${branch}`),
  "merge commit": (_base: string, branch: string) => [
    ["merge", "-q", "--no-ff", "-m", "Merged", `origin/${branch}`],
  ],
  rebase: (base: string, branch: string) => [["cherry-pick", `${base}..origin/${branch}`]],
  "fast-forward": (_base: string, branch: string) => [
    ["merge", "-q", "--ff-only", `origin/${branch}`],
  ],
};

for (const [way, merge] of Object.entries(ways)) {
  test(`T3: work merged by ${way} is found, and only after the merge`, async (t) => {
    const repo = await onRemote(t);
    commit(repo.worktree, "notes.txt", "task");
    const head = commit(repo.worktree, "work.txt", "work");
    assert.equal(await repo.tip(), head);
    repo.push();
    // The pull request is open.
    assert.equal(await repo.found(head), false);
    const moved =
      way === "fast-forward"
        ? []
        : [
            ["commit", "-q", "--allow-empty", "-m", "Someone else"],
            ["push", "-q"],
          ];
    repo.host(...moved, ...merge(repo.base, repo.branch));
    assert.equal(await repo.found(head), true);
    // Where `main` holds the commit itself, nothing of the task's own is left to recognise.
    const held = way === "merge commit" || way === "fast-forward";
    assert.equal(await repo.tip(head), held ? undefined : head);
    // The worker pulls the merge: no new tip, so the saved one stays.
    git(repo.worktree, "merge", "-q", "--no-edit", "origin/main");
    assert.equal(await repo.tip(head), undefined);
  });
}

test("T4: a worker that only merged the working branch into its own has no tip", async (t) => {
  for (const flag of ["--ff-only", "--no-ff"]) {
    const repo = await onRemote(t);
    assert.equal(await repo.tip(), undefined);
    repo.host(["commit", "-q", "--allow-empty", "-m", "Someone else"]);
    commit(repo.teammate, "theirs.txt", "theirs");
    repo.host();
    git(repo.worktree, "merge", "-q", "--no-edit", flag, "origin/main");
    assert.equal(await repo.tip(), undefined, flag);
  }
});

test("T4: work that is still open is not merged, also after a sync", async (t) => {
  const repo = await onRemote(t);
  commit(repo.worktree, "work.txt", "work");
  repo.push();
  commit(repo.teammate, "theirs.txt", "theirs");
  repo.host();
  git(repo.worktree, "merge", "-q", "--no-edit", "origin/main");
  const head = git(repo.worktree, "rev-parse", "HEAD");
  assert.equal(await repo.tip(), head);
  assert.equal(await repo.found(head), false);
});

test("T4: a commit made after the merge is not merged", async (t) => {
  for (const way of ["squash", "merge commit"] as const) {
    const repo = await onRemote(t);
    const first = commit(repo.worktree, "work.txt", "work");
    repo.push();
    repo.host(...ways[way](repo.base, repo.branch));
    assert.equal(await repo.found(first), true);
    const later = commit(repo.worktree, "work.txt", "more work");
    assert.equal(await repo.tip(), later, way);
    assert.equal(await repo.found(later), false, way);
  }
});

test("T4: a later commit that only takes merged work back is not merged", async (t) => {
  const edit = (cwd: string) => commit(cwd, "shared.txt", "a\nB\nc\n");
  const remove = (cwd: string) => {
    git(cwd, "rm", "-q", "debug.log");
    git(cwd, "commit", "-qm", "Remove the debug file");
  };
  const cases: [string, "squash" | "rebase", (cwd: string) => unknown][] = [
    ["a line put back", "squash", (cwd) => commit(cwd, "shared.txt", "a\nb\nc\n")],
    ["a file removed after a squash", "squash", remove],
    ["a file removed after a rebase", "rebase", remove],
    [
      // Made elsewhere on the task's branch, then pulled: it is on the tip's second parent.
      "a file removed in a pulled commit",
      "squash",
      (cwd) => {
        const own = git(cwd, "rev-parse", "HEAD");
        remove(cwd);
        const pulled = git(cwd, "rev-parse", "HEAD");
        git(cwd, "reset", "-q", "--hard", own);
        git(cwd, "merge", "-q", "--no-ff", "--no-edit", pulled);
      },
    ],
  ];
  for (const [name, way, takeBack] of cases) {
    const repo = await onRemote(t, "a\nb\nc\n");
    commit(repo.worktree, "debug.log", "debug");
    const merged = edit(repo.worktree);
    repo.push();
    repo.host(["commit", "-q", "--allow-empty", "-m", "Someone else"]);
    repo.host(...ways[way](repo.base, repo.branch));
    assert.equal(await repo.found(merged), true, name);
    takeBack(repo.worktree);
    const later = git(repo.worktree, "rev-parse", "HEAD");
    assert.equal(await repo.tip(merged), later, name);
    assert.equal(await repo.found(later), false, name);
    // The follow-up is merged too. Merging the branch again would not take the work back.
    repo.push();
    repo.host(
      ["read-tree", "-u", "--reset", `origin/${repo.branch}`],
      ["commit", "-qm", "Follow-up"],
    );
    assert.equal(await repo.found(later), true, name);
  }
});

test("work whose last commit is a sync is found, also after main edits the synced lines", async (t) => {
  for (const way of ["squash", "conflict"] as const) {
    const repo = await onRemote(t, "a\nb\nc\n");
    commit(repo.worktree, "work.txt", "work");
    if (way === "conflict") commit(repo.worktree, "shared.txt", "a\ntask\nc\n");
    commit(repo.teammate, "shared.txt", "a\nmain\nc\n");
    repo.host();
    if (way === "conflict") {
      assert.throws(() => git(repo.worktree, "merge", "-q", "--no-edit", "origin/main"));
      commit(repo.worktree, "shared.txt", "a\nboth\nc\n");
    } else {
      git(repo.worktree, "merge", "-q", "--no-edit", "origin/main");
      commit(repo.teammate, "shared.txt", "a\nmain again\nc\n");
    }
    const head = git(repo.worktree, "rev-parse", "HEAD");
    assert.equal(await repo.tip(), head, way);
    repo.push();
    repo.host();
    assert.equal(await repo.found(head), false, way);
    repo.host(...squash(`origin/${repo.branch}`));
    assert.equal(await repo.found(head), true, way);
  }
});

test("a squash stays found after main changes the same line and the branch is deleted", async (t) => {
  const repo = await onRemote(t);
  const head = commit(repo.worktree, "notes.txt", "task");
  repo.push();
  repo.host(...squash(`origin/${repo.branch}`));
  commit(repo.teammate, "notes.txt", "rewritten by the next change");
  repo.host();
  git(repo.teammate, "push", "-q", "origin", "--delete", repo.branch);
  repo.fetch();
  assert.equal(await repo.found(head), true);
});

test("a merge driver cannot make missing work read as merged", async (t) => {
  // The task deletes a line that `main` changes. A real merge conflicts.
  const repo = await onRemote(t, "a\nb\nc\n");
  const head = commit(repo.worktree, "shared.txt", "a\nc\n");
  commit(repo.teammate, "shared.txt", "a\nB\nc\n");
  repo.host();
  const { project } = repo;
  const theirs = git(project, "rev-parse", "origin/main^{tree}");
  const attributes = join(project, ".git/info/attributes");
  const checkedIn = join(project, ".gitattributes");
  const cases: [string, () => void][] = [
    ["built-in union", () => writeFileSync(attributes, "shared.txt merge=union")],
    ["union as default", () => git(project, "config", "merge.default", "union")],
    [
      "configured driver",
      () => {
        git(project, "config", "merge.keep.driver", "true");
        writeFileSync(attributes, "shared.txt merge=keep");
      },
    ],
    [
      "checked-in attributes",
      () => {
        git(project, "config", "merge.keep.driver", "true");
        writeFileSync(checkedIn, "shared.txt merge=keep\n");
      },
    ],
    [
      "a name with =",
      () => {
        git(project, "config", "merge.a=b.driver", "true");
        writeFileSync(attributes, "shared.txt merge=a=b");
      },
    ],
  ];
  mkdirSync(join(project, ".git/info"), { recursive: true });
  for (const [name, configure] of cases) {
    configure();
    // The trap is real: plain Git reports success and `main`'s own tree.
    const plain = git(project, "merge-tree", "--write-tree", "origin/main", head);
    assert.equal(plain.split("\n")[0], theirs, name);
    assert.equal(await repo.found(head), false, name);
    rmSync(attributes, { force: true });
    rmSync(checkedIn, { force: true });
    for (const key of ["merge.default", "merge.keep.driver", "merge.a=b.driver"])
      try {
        git(project, "config", "--unset", key);
      } catch {
        // This case did not set it.
      }
  }
});

test("renormalizing cannot drop a change of line endings", async (t) => {
  const repo = await onRemote(t, "a\nb\n");
  const head = commit(repo.worktree, "shared.txt", "a\r\nb\r\n");
  commit(repo.teammate, "shared.txt", "a\nB\n");
  repo.host();
  writeFileSync(join(repo.project, ".git/info/attributes"), "shared.txt text=auto\n");
  git(repo.project, "config", "merge.renormalize", "true");
  const plain = git(repo.project, "merge-tree", "--write-tree", "origin/main", head);
  assert.equal(plain.split("\n")[0], git(repo.project, "rev-parse", "origin/main^{tree}"));
  assert.equal(await repo.found(head), false);
});

test("a worker that reset back, or left its history, has no tip", async (t) => {
  const repo = await onRemote(t);
  const first = commit(repo.worktree, "work.txt", "work");
  commit(repo.worktree, "work.txt", "more work");
  git(repo.worktree, "reset", "-q", "--hard", first);
  assert.equal(await repo.tip(), first);
  git(repo.worktree, "reset", "-q", "--hard", repo.base);
  assert.equal(await repo.tip(), undefined);
  git(repo.worktree, "reset", "-q", "--hard", "baseline");
  assert.equal(await repo.tip(), undefined);
  // A commit on a history without the start commit: someone else's old branch, say.
  commit(repo.worktree, "old.txt", "old");
  assert.equal(await repo.tip(), undefined);
});

test("after a rewritten target, a task that did nothing is not merged", async (t) => {
  const repo = await onRemote(t);
  git(repo.teammate, "reset", "-q", "--hard", "HEAD~1");
  commit(repo.teammate, "theirs.txt", "theirs");
  git(repo.teammate, "push", "-q", "-f", "origin", "main");
  repo.fetch();
  // Untouched: it differs from what the two still share, by work that is not its own.
  assert.equal(await repo.tip(), undefined);
  assert.equal(await repo.found(repo.base), false);
  // Also once the user's local branch has followed, so no branch holds the start commit.
  git(repo.project, "update-ref", "refs/heads/main", "origin/main");
  assert.equal(await repo.tip(), undefined);
  const done = commit(repo.worktree, "work.txt", "work");
  git(repo.worktree, "revert", "--no-edit", done);
  assert.equal(await repo.tip(), undefined);
  git(repo.worktree, "reset", "-q", "--hard", "origin/main");
  assert.equal(await repo.tip(), undefined);
  // Moved onto the new history by its own commit, which is not merged.
  git(repo.worktree, "reset", "-q", "--hard", repo.base);
  git(repo.worktree, "merge", "-q", "--no-edit", "origin/main");
  assert.equal(await repo.found(git(repo.worktree, "rev-parse", "HEAD")), false);
});

test("every doubt reads as not merged", async (t) => {
  const repo = await onRemote(t);
  const { project, worktree, target } = repo;
  commit(repo.teammate, "theirs.txt", "theirs");
  repo.host();
  const seen = new Map<string, string>();
  // No content of its own: every commit would "hold" it.
  git(worktree, "commit", "-q", "--allow-empty", "-m", "Empty");
  assert.equal(await repo.found(git(worktree, "rev-parse", "HEAD")), false);
  assert.equal(await repo.tip(), undefined);
  const done = commit(worktree, "work.txt", "work");
  git(worktree, "revert", "--no-edit", done);
  assert.equal(await repo.found(git(worktree, "rev-parse", "HEAD")), false);
  assert.equal(await repo.tip(), undefined);
  // A missing commit or branch.
  assert.equal(await findMerge(project, "0".repeat(40), [target], seen), false);
  assert.equal(await findMerge(project, done, ["refs/remotes/origin/gone"], seen), false);
  assert.equal(await findMerge(project, done, [], seen), false);
  assert.equal(
    await workTip(worktree, repo.base, "refs/remotes/origin/gone", undefined),
    undefined,
  );
  await assert.rejects(findMerge(project, done, [target], seen, AbortSignal.abort()));
  assert.equal(seen.size, 0);
});

test("a local target is checked without a remote", async (t) => {
  const { project, profile } = gitFixture(t);
  git(project, "reset", "-q", "--hard");
  const task = await prepare(profile, project);
  const { worktree, base } = task;
  const target = task.target ?? "";
  assert.equal(target, "refs/heads/main");
  assert.deepEqual(await mergeRefs(project, target), [target]);
  const head = commit(worktree, "work.txt", "work");
  assert.equal(await workTip(worktree, base, target, undefined), head);
  assert.equal(await findMerge(project, head, [target], new Map()), false);
  for (const step of squash(git(worktree, "branch", "--show-current"))) git(project, ...step);
  assert.equal(await findMerge(project, head, [target], new Map()), true);
  git(worktree, "merge", "-q", "--no-edit", "main");
  assert.equal(await workTip(worktree, base, target, undefined), undefined);
});

test("a typed base with a remote counterpart is found on the remote first", async (t) => {
  const { project, profile } = gitFixture(t);
  const { teammate } = localRemote(project);
  const task = await prepare(profile, project);
  const { worktree } = task;
  const target = task.target ?? "";
  assert.equal(target, "refs/heads/main");
  const refs = await mergeRefs(project, target);
  assert.deepEqual(refs, [target, "refs/remotes/origin/main"]);
  const head = commit(worktree, "work.txt", "work");
  git(worktree, "push", "-q", "origin", "HEAD");
  git(teammate, "fetch", "-q", "origin");
  for (const step of squash(`origin/${git(worktree, "branch", "--show-current")}`))
    git(teammate, ...step);
  git(teammate, "push", "-q", "origin", "main");
  git(project, "fetch", "-q", "origin");
  assert.equal(await findMerge(project, head, [target], new Map()), false);
  assert.equal(await findMerge(project, head, refs, new Map()), true);
});

test("T4: a sync from the other branch of the same name is not work", async (t) => {
  // A local target behind its remote: the worker pulls the remote's commits.
  const { project, profile } = gitFixture(t);
  const { teammate } = localRemote(project);
  const task = await prepare(profile, project);
  commit(teammate, "theirs.txt", "theirs");
  git(teammate, "push", "-q", "origin", "main");
  git(project, "fetch", "-q", "origin");
  git(task.worktree, "merge", "-q", "--ff-only", "origin/main");
  assert.equal(await workTip(task.worktree, task.base, task.target ?? "", undefined), undefined);

  // A remote target behind its local branch: the worker merges unpushed commits.
  const repo = await onRemote(t);
  git(repo.project, "reset", "-q", "--hard");
  commit(repo.project, "mine.txt", "mine");
  git(repo.worktree, "merge", "-q", "--ff-only", "main");
  assert.equal(await repo.tip(), undefined);
});

test("T4: a sync while the local and remote branch have diverged is not work", async (t) => {
  const { project, profile } = gitFixture(t);
  git(project, "reset", "-q", "--hard");
  const { teammate } = localRemote(project);
  commit(project, "mine.txt", "mine");
  const task = await prepare(profile, project);
  const target = task.target ?? "";
  commit(teammate, "theirs.txt", "theirs");
  git(teammate, "push", "-q", "origin", "main");
  git(project, "fetch", "-q", "origin");
  git(task.worktree, "merge", "-q", "--no-edit", "origin/main");
  assert.equal(await workTip(task.worktree, task.base, target, undefined), undefined);
  // The trap: once the user pulls, `main` holds all that merge holds.
  git(project, "merge", "-q", "--no-edit", "origin/main");
  const head = git(task.worktree, "rev-parse", "HEAD");
  assert.equal(await findMerge(project, head, [target], new Map()), true);
});

test("T4: after a merge, commits that cannot be judged throw instead of reading as none", async (t) => {
  const repo = await onRemote(t);
  const { project, worktree, base, branch } = repo;
  git(project, "reset", "-q", "--hard");
  const saved = commit(worktree, "work.txt", "work");
  repo.push();
  repo.host(...squash(`origin/${branch}`));
  const unjudged = /cannot be judged/;
  const back = () => git(worktree, "reset", "-q", "--hard", saved);

  git(worktree, "merge", "-q", "--no-edit", "origin/main");
  assert.equal(await repo.tip(saved), undefined);
  back();
  git(worktree, "revert", "--no-edit", saved);
  await assert.rejects(repo.tip(saved), unjudged);
  git(worktree, "reset", "-q", "--hard", "baseline");
  assert.equal(await repo.tip(saved), undefined);
  commit(worktree, "old.txt", "old");
  await assert.rejects(repo.tip(saved), unjudged);
  back();
  commit(worktree, "work.txt", "more work");
  await assert.rejects(workTip(worktree, base, "refs/remotes/origin/gone", saved), unjudged);
  // Merged into the user's own `main` only, which is not where a remote target is delivered.
  git(project, "merge", "-q", "--no-edit", branch);
  await assert.rejects(repo.tip(saved), unjudged);
});

test("more than 300 commits are compared 300 at a time, oldest first", async (t) => {
  const repo = await onRemote(t);
  const head = commit(repo.worktree, "work.txt", "work");
  repo.push();
  const { teammate } = repo;
  /** 305 empty commits on the teammate's `main`. */
  const pile = () => {
    const parent = git(teammate, "rev-parse", "main");
    const commits = Array.from(
      { length: 305 },
      (_, i) =>
        `commit refs/heads/main\ncommitter T <t@example.invalid> ${1700000000 + i} +0000\ndata 1\nx\n${i ? "" : `from ${parent}\n`}\n`,
    );
    execFileSync("git", ["fast-import", "--quiet"], { cwd: teammate, input: commits.join("") });
    git(teammate, "reset", "-q", "--hard", "main");
  };
  git(teammate, "fetch", "-q", "origin");
  git(teammate, "branch", "-q", "early");
  // Merged early, with over 300 commits since: the oldest are compared first.
  for (const step of squash(`origin/${repo.branch}`)) git(teammate, ...step);
  pile();
  repo.host();
  assert.equal(await repo.found(head), true);

  // Merged after position 300: the first call stops short and the next goes on.
  git(teammate, "reset", "-q", "--hard", "early");
  pile();
  for (const step of squash(`origin/${repo.branch}`)) git(teammate, ...step);
  git(teammate, "push", "-q", "-f", "origin", "main");
  repo.fetch();
  const seen = new Map<string, string>();
  assert.equal(await repo.found(head, seen), false);
  assert.deepEqual([...seen.values()], [git(repo.project, "rev-parse", "origin/main~6")]);
  assert.equal(await repo.found(head, seen), true);
});
