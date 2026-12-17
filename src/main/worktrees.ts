import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { NewTask, TaskDiff } from "../shared/contracts";
import type { Task } from "./storage";

const execute = promisify(execFile);
export class PreparationError extends Error {}

async function git(cwd: string, ...args: string[]) {
  // A GUI launched from a Git hook or another worktree may inherit its index and repository.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const overrides = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  const { stdout } = await execute("git", [...overrides, ...args], {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" },
    timeout: 120000,
  });
  return stdout.replace(/\n$/, "");
}

export async function verifyLocalBranch(worktree: string, name: string, base: string) {
  if ((await realpath(worktree)) !== worktree) return false;
  if ((await git(worktree, "symbolic-ref", "--short", "HEAD")) !== name) return false;
  const head = await git(worktree, "rev-parse", "--verify", "HEAD");
  return head !== base && (await git(worktree, "merge-base", base, head)) === base;
}

// Working tree against the pinned base: workers edit a detached checkout, often without committing.
export async function diffSummary(
  worktree: string,
  base: string,
): Promise<TaskDiff & { paths: string[] }> {
  const [tracked, untracked] = await Promise.all([
    git(worktree, "diff", "--numstat", "-z", "--no-renames", base, "--"),
    git(worktree, "ls-files", "-o", "--exclude-standard", "-z"),
  ]);
  const files: TaskDiff["files"] = tracked
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [added, removed, ...path] = row.split("\t");
      return {
        path: path.join("\t"),
        added: Number(added) || 0,
        removed: Number(removed) || 0,
      };
    });
  const fresh = untracked.split("\0").filter(Boolean);
  const shown = files.slice(0, 3);
  // Only the files shown are read, so a build output folder costs nothing.
  for (const path of fresh.slice(0, 3 - shown.length)) {
    // A worker controls these paths: never follow a symlink, open a device or read a huge file.
    const file = join(worktree, path);
    const stat = await lstat(file).catch(() => null);
    const readable = stat?.isFile() && stat.size <= 1024 * 1024;
    const text = readable ? await readFile(file, "utf8").catch(() => "\0") : "\0";
    shown.push({
      path,
      added: text.includes("\0") ? 0 : text.split("\n").length - +text.endsWith("\n"),
      removed: 0,
    });
  }
  return {
    files: shown,
    more: files.length + fresh.length - shown.length,
    paths: [...new Set([...files.map((file) => file.path), ...fresh])],
  };
}

export type Preparation = Omit<NewTask, "repositoryId" | "source"> & { project: string };

// Returns the resolved root, so the registry and a task store the same path.
export async function assertRepositoryRoot(path: string): Promise<string> {
  const project = await realpath(path).catch(() => {
    throw new PreparationError("Choose an existing Git repository.");
  });
  const top = await git(project, "rev-parse", "--show-toplevel").catch(() => {
    throw new PreparationError("Check that Git is installed and choose a Git working directory.");
  });
  if ((await realpath(top)) !== project) {
    throw new PreparationError("Select the root folder of the repository.");
  }
  return project;
}

export async function prepareTask(
  profile: string,
  input: Preparation,
  validate?: () => void,
): Promise<Task> {
  const project = await assertRepositoryRoot(input.project);
  const base = await git(
    project,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${input.base}^{commit}`,
  ).catch(() => {
    throw new PreparationError("Choose a branch, tag or commit available in the local repository.");
  });

  const root = join(await realpath(profile), "worktrees");
  if (root === project || root.startsWith(project + sep)) {
    throw new PreparationError("The task directory must be outside the source checkout.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await realpath(root)) !== root)
    throw new PreparationError("The task directory cannot be a symbolic link.");

  validate?.();
  const id = randomUUID();
  const worktree = join(root, id);
  await mkdir(worktree, { mode: 0o700 });
  // Use a pinned commit and leave branching to the selected workflow. Never clean a failed checkout.
  await git(project, "worktree", "add", "--detach", "--", worktree, base).catch(() => {
    throw new PreparationError(
      "Could not create the worktree. Check disk space and inspect git worktree list.",
    );
  });
  return {
    id,
    project,
    base,
    worktree,
    brief: input.brief,
    mode: input.mode ?? "ordinary",
    readOnly: input.readOnly ?? false,
    backend: input.backend,
    provider: input.provider,
    model: input.model,
    account: input.account,
    generation: 1,
    sessionRef: null,
    state: "starting",
  };
}

// A linked task can lose its source while Git is still preparing the new checkout.
export function discardPreparedTask(task: Task) {
  return git(task.project, "worktree", "remove", "--", task.worktree);
}

// A missing checkout must never cause a worker to run in the source repository,
// a substituted directory or another task's worktree.
export async function hasOriginalWorktree(profile: string, task: Task) {
  try {
    const expected = join(await realpath(profile), "worktrees", task.id);
    if (task.worktree !== expected || (await realpath(expected)) !== expected) return false;
    const common = (cwd: string) =>
      git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const [top, registered, projectGit, checkoutGit, metadata] = await Promise.all([
      git(expected, "rev-parse", "--show-toplevel"),
      git(task.project, "worktree", "list", "--porcelain", "-z"),
      common(task.project),
      common(expected),
      git(expected, "rev-parse", "--absolute-git-dir"),
    ]);
    if (
      top !== expected ||
      projectGit !== checkoutGit ||
      !registered.split("\0").includes(`worktree ${expected}`)
    )
      return false;
    // A stale worktree registration can still list this path after a directory swap.
    const backlink = await readFile(join(metadata, "gitdir"), "utf8");
    return resolve(metadata, backlink.trimEnd()) === join(expected, ".git");
  } catch {
    return false;
  }
}
