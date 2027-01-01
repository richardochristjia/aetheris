import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { NewTask, TaskDiff } from "../shared/contracts";
import type { StartPoint } from "./branches";
import { mask } from "./masking";
import { folderOf } from "./repositories";
import type { Task } from "./storage";

const execute = promisify(execFile);
export class PreparationError extends Error {}

function git(cwd: string, ...args: string[]) {
  return gitWith({}, cwd, ...args);
}

/** For Git that may reach a remote. `GIT_ASKPASS` is empty, not unset, or `core.askPass` runs. */
export const noPrompt = { GIT_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never" };

// A GUI launched from a Git hook or another worktree may inherit its index and repository, so no
// `GIT_*` variable reaches Git or a tool that runs it.
export const envWithoutGit = () =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

/** No repository hook runs. */
export function gitCommand(args: string[], extra?: NodeJS.ProcessEnv) {
  const env = envWithoutGit();
  return {
    args: ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", ...extra },
  };
}

interface GitOptions {
  extra?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/** All that Git says: it can exit 0 and only warn about what it could not read. */
export async function gitOutput({ extra, signal }: GitOptions, cwd: string, ...args: string[]) {
  // An aborted read must not start its next step.
  signal?.throwIfAborted();
  const command = gitCommand(args, extra);
  return execute("git", command.args, {
    cwd,
    env: command.env,
    timeout: 120000,
    signal,
    // A numstat of thousands of files outgrows the 1 MiB default.
    maxBuffer: 64 * 1024 * 1024,
  });
}

export async function gitWith(options: GitOptions, cwd: string, ...args: string[]) {
  const { stdout } = await gitOutput(options, cwd, ...args);
  return stdout.replace(/\n$/, "");
}

export interface RemoteOptions {
  signal?: AbortSignal;
  /** Milliseconds before a call to the remote is given up. */
  timeout?: number;
  extra?: NodeJS.ProcessEnv;
}

export class RemoteError extends Error {
  /** The remote answered and does not have the ref. Every other failure counts as unreachable. */
  readonly missing: boolean;
  constructor(stderr: string) {
    super(stderr);
    this.missing = stderr.includes("couldn't find remote ref");
  }
}

// For every command that may talk to a remote. It never asks for a password, and it has its own process group:
// a time limit on `git` alone leaves `git-remote-http` and `ssh` running.
export async function remoteGit(
  project: string,
  args: string[],
  { signal, timeout = 15_000, extra }: RemoteOptions = {},
): Promise<string> {
  signal?.throwIfAborted();
  const command = gitCommand(args, { ...noPrompt, ...extra });
  // A new session has no terminal, so `ssh` fails instead of asking.
  const child = spawn("git", command.args, {
    cwd: project,
    env: command.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text) => {
    stderr += text;
  });
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  const kill = (name: NodeJS.Signals) => {
    try {
      if (child.pid) process.kill(-child.pid, name);
    } catch {
      // The whole group has already gone.
    }
  };
  let force: NodeJS.Timeout | undefined;
  const stop = () => {
    if (force) return;
    kill("SIGTERM");
    force = setTimeout(kill, 1000, "SIGKILL");
  };
  const limit = setTimeout(stop, timeout);
  signal?.addEventListener("abort", stop);
  try {
    // `exit`, not `close`: a background `ssh` master can hold the pipes open for minutes.
    const [code] = await once(child, "exit");
    await Promise.race([closed, delay(500, undefined, { ref: false })]);
    // What is left of the group ignored the first signal. Now, because a quit ends this process.
    if (force) kill("SIGKILL");
    signal?.throwIfAborted();
    if (code !== 0) throw new RemoteError(stderr);
    return stdout;
  } finally {
    clearTimeout(limit);
    clearTimeout(force);
    signal?.removeEventListener("abort", stop);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

export async function verifyLocalBranch(worktree: string, name: string, base: string) {
  if ((await realpath(worktree)) !== worktree) return false;
  if ((await git(worktree, "symbolic-ref", "--short", "HEAD")) !== name) return false;
  const head = await git(worktree, "rev-parse", "--verify", "HEAD");
  return head !== base && (await git(worktree, "merge-base", base, head)) === base;
}

// Exit code 1 is an answer for some commands; every other failure still throws.
export function allowExit1(error: unknown) {
  if ((error as { code?: unknown }).code !== 1) throw error;
  return "";
}

// New files only show in a diff once Git knows them, so they are added to a throwaway copy of the
// index. The worker's index and `git status` stay as they are.
async function numstat(worktree: string, base: string, signal?: AbortSignal) {
  const index = join(
    await gitWith({ signal }, worktree, "rev-parse", "--absolute-git-dir"),
    "index",
  );
  const folder = await mkdtemp(join(tmpdir(), "aetheris-index-"));
  try {
    const copy = join(folder, "index");
    // Read before copying: a later time on older content would hide an edit.
    const seconds = Math.floor((await stat(index)).mtimeMs / 1000);
    await copyFile(index, copy);
    // Git rechecks files not older than the index, so the copy keeps the original's time.
    await utimes(copy, seconds, seconds);
    const run = (...args: string[]) =>
      gitWith(
        { extra: { GIT_INDEX_FILE: copy }, signal },
        worktree,
        "-c",
        "core.bigFileThreshold=50m",
        ...args,
      );
    // Exit 1: a nested repository without a commit was skipped, everything else was added.
    await run("add", "-A", "-N", "--sparse", "--ignore-errors", "--", ".").catch(allowExit1);
    return await run("diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", base, "--");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// For when Git can't read a new file or run a required filter. `diff-index` never writes the
// worker's index.
// shortcut: every new file counts 0 lines, readable ones included, so `added` is too low; leave out
// only the files Git can't read when such totals mislead someone.
async function withoutNewLines(worktree: string, base: string, signal?: AbortSignal) {
  const read = (...args: string[]) => gitWith({ signal }, worktree, ...args);
  const [tracked, fresh] = await Promise.all([
    read("diff-index", "--numstat", "-z", "--no-renames", "--no-ext-diff", base, "--"),
    read("ls-files", "-o", "--exclude-standard", "-z"),
  ]);
  const rows = fresh.split("\0").filter(Boolean);
  return tracked + rows.map((path) => `0\t0\t${path}\0`).join("");
}

async function gitState(
  worktree: string,
  base: string,
  signal?: AbortSignal,
): Promise<TaskDiff["git"]> {
  const read = (...args: string[]) => gitWith({ signal }, worktree, ...args);
  const [ref, head, status] = await Promise.all([
    // The full ref: `--short` answers `heads/<name>` when a tag has the branch's name.
    read("symbolic-ref", "-q", "HEAD").catch(allowExit1),
    read("rev-parse", "HEAD"),
    read("--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=normal"),
  ]);
  const branch = ref.replace(/^refs\/heads\//, "");
  const ahead = head !== base;
  // Only a remote branch of the same name counts: other remote branches can hold HEAD too.
  const pushed =
    ahead &&
    !!branch &&
    !!(await read("for-each-ref", "--contains", "HEAD", "--count=1", `refs/remotes/*/${branch}`));
  return { ...(branch && { branch }), ahead, dirty: !!status, pushed };
}

// Where the task's own work starts: after the target's commits that the worker merged in.
export async function ownStart(
  worktree: string,
  base: string,
  target?: string,
  signal?: AbortSignal,
  head = "HEAD",
) {
  if (!target) return base;
  const read = (...args: string[]) => gitWith({ signal }, worktree, ...args);
  const shared = await read("merge-base", head, target).catch(() => "");
  if (!shared) return base;
  return read("merge-base", "--is-ancestor", base, shared).then(
    () => shared,
    () => base,
  );
}

// The most files Changes lists.
const FILE_LIMIT = 1000;

/** The first three files, which is all a task list or a card's totals carry. */
export function brief(diff: TaskDiff): TaskDiff {
  const rest = Math.max(0, diff.files.length - 3);
  return { ...diff, files: diff.files.slice(0, 3), more: diff.more + rest };
}

// Working tree against the task's own start: workers often edit without committing.
export async function diffSummary(
  worktree: string,
  base: string,
  signal?: AbortSignal,
  target?: string,
): Promise<TaskDiff & { paths: string[]; merged?: true }> {
  const from = await ownStart(worktree, base, target, signal);
  const counts = numstat(worktree, from, signal).catch(() =>
    withoutNewLines(worktree, from, signal),
  );
  // Also when the other side fails first: the copied index must be gone before this returns.
  const [output, state] = await Promise.all([counts, gitState(worktree, from, signal)]).finally(
    () => counts.catch(() => {}),
  );
  const files: TaskDiff["files"] = output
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
  return {
    files: files.slice(0, FILE_LIMIT),
    more: Math.max(0, files.length - FILE_LIMIT),
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
    git: state,
    paths: files.map((file) => file.path),
    // No commit of the task's own is left beside the target.
    ...(from !== base && !state.ahead && { merged: true as const }),
  };
}

export type Preparation = Omit<NewTask, "repositoryId" | "source" | "base"> & {
  project: string;
  base: string;
  /** Set when starting from the working branch: it wins over `base`. */
  start?: StartPoint;
};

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

export interface Refusal {
  reason: string;
  /** Git has nothing here yet, so `git init` is safe to offer. */
  canInit: boolean;
}

/** The resolved root of a repository, or why the folder cannot be registered. */
export async function checkRepository(path: string): Promise<{ project: string } | Refusal> {
  const refuse = (reason: string, canInit = false) => ({ reason, canInit });
  const project = await realpath(path).catch(() => undefined);
  if (!project) return refuse("This folder no longer exists.");
  try {
    const top = await gitWith({ extra: { LC_ALL: "C" } }, project, "rev-parse", "--show-toplevel");
    const root = await realpath(top);
    if (root === project) return { project };
    return refuse(
      `This folder is inside the repository "${folderOf(root)}". Choose that folder instead.`,
    );
  } catch (error) {
    const { code, stderr = "" } = error as { code?: unknown; stderr?: string };
    if (code === "ENOENT" || /xcode-select|xcrun/.test(stderr))
      return refuse("Git is not installed. Install Apple's command line tools, then try again.");
    if (stderr.includes("dubious ownership"))
      return refuse("Git does not trust this folder, because another user owns it.");
    if (stderr.includes("must be run in a work tree"))
      return refuse("This repository has no files checked out. Choose a normal clone.");
    // A broken `.git` says the same words; `git init` there could write somewhere else.
    if (stderr.includes("not a git repository") && !existsSync(join(project, ".git")))
      return refuse("This folder is not a Git repository.", true);
    return refuse("Git could not read this folder.");
  }
}

/**
 * `git init`, with an empty first commit only in an empty folder: the user's files are never added.
 * Answers what the user has to do before a task can start, or nothing when there is a commit.
 */
export async function initRepository(project: string): Promise<string | undefined> {
  const empty = (await readdir(project)).every((name) => name === ".DS_Store");
  await git(project, "init");
  if (!empty) return "Commit your files before you start a task. A task only sees committed files.";
  // No signing key is used or asked for.
  const commit = ["-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "Initial commit"];
  const named = ["-c", "user.name=Aetheris", "-c", "user.email=aetheris@localhost"];
  return gitWith({ extra: { LC_ALL: "C" } }, project, ...commit)
    .catch((error: { stderr?: string }) => {
      // Git has no identity of its own on this machine.
      if (!/tell me who you are|empty ident|auto-detect/.test(error.stderr ?? "")) throw error;
      return git(project, ...named, ...commit);
    })
    .then(
      () => undefined,
      () => "The first commit failed. Make a commit in this folder before you start a task.",
    );
}

/** Throws the reason when the repository has no commit at all. */
export async function assertHasCommits(project: string) {
  if (await git(project, "rev-parse", "--verify", "-q", "HEAD").catch(allowExit1)) return;
  if (await git(project, "for-each-ref", "--count=1")) return;
  throw new PreparationError(
    "This repository has no commits yet. Commit your files, then start the task.",
  );
}

/** The full ref a symbolic ref points at, or empty: for `HEAD`, the checked-out branch. */
export function symbolicRef(cwd: string, name: string, signal?: AbortSignal) {
  // Full: `--short` answers `heads/<name>` when a tag has the branch's name.
  return gitWith({ signal }, cwd, "symbolic-ref", "-q", name).catch(allowExit1);
}

// Masked, because branch names get pushed.
function branchName(brief: string) {
  const line = mask(brief)
    .replaceAll("[masked]", " ")
    .split("\n")
    .find((l) => l.trim());
  let slug = (line ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug.length > 50) {
    const cut = slug.slice(0, 51).lastIndexOf("-");
    slug = slug.slice(0, cut > 0 ? cut : 50);
  }
  return slug || "task";
}

/** Puts a detached worktree on a new branch named after its brief. */
export async function nameBranch(worktree: string, brief: string) {
  const name = branchName(brief);
  // Also `<name>/x`, on any remote, in any case: a Mac disk holds only one of `Fix` and `fix`.
  const taken = async (branch: string) =>
    branch === "head" ||
    !!(await git(
      worktree,
      "for-each-ref",
      "--ignore-case",
      "--count=1",
      `refs/heads/${branch}`,
      `refs/heads/${branch}/**`,
      `refs/remotes/*/${branch}`,
      `refs/remotes/*/${branch}/**`,
    ));
  let lost = 0;
  for (let n = 1; ; n++) {
    const branch = n === 1 ? name : `${name}-${n}`;
    if (await taken(branch)) continue;
    try {
      await git(worktree, "switch", "-q", "-c", branch);
      return;
    } catch {
      // Another task may have made it meanwhile. Any other failure would repeat for every number.
      if (++lost === 50 || !(await taken(branch)))
        throw new PreparationError(
          "Could not create the task's branch. Inspect git worktree list and git branch.",
        );
    }
  }
}

// The branch a typed base names. A commit, a tag or a detached `HEAD` has none.
async function branchOf(project: string, base: string) {
  const name = await git(
    project,
    "rev-parse",
    "--verify",
    "--symbolic-full-name",
    "--end-of-options",
    base,
  ).catch(() => "");
  return /^refs\/(heads\/|remotes\/(?!.*\/HEAD$))/.test(name) ? name : undefined;
}

export async function prepareTask(
  profile: string,
  input: Preparation,
  signal?: AbortSignal,
): Promise<Task> {
  const project = await assertRepositoryRoot(input.project);
  const from = input.start?.ref ?? input.base;
  const base = await git(
    project,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${from}^{commit}`,
  ).catch(async () => {
    await assertHasCommits(project);
    throw new PreparationError("Choose a branch, tag or commit available in the local repository.");
  });
  const target = input.start?.ref ?? (await branchOf(project, input.base));

  const root = join(await realpath(profile), "worktrees");
  if (root === project || root.startsWith(project + sep)) {
    throw new PreparationError("The task directory must be outside the source checkout.");
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await realpath(root)) !== root)
    throw new PreparationError("The task directory cannot be a symbolic link.");

  const id = randomUUID();
  const worktree = join(root, id);
  await mkdir(worktree, { mode: 0o700 });
  // Use a pinned commit and leave branching to the selected workflow. Never clean a failed checkout.
  // A partial clone has to load the files it lacks, so this one command may reach the remote.
  await remoteGit(project, ["worktree", "add", "--detach", "--", worktree, base], {
    signal,
    timeout: 120_000,
    extra: { GIT_NO_LAZY_FETCH: "0" },
  }).catch(() => {
    throw new PreparationError(
      "Could not create the worktree. Check disk space and inspect git worktree list. A partial clone also needs its remote: connect and try again.",
    );
  });
  // Forge runs name their own branch, and a read-only task never commits.
  const mode = input.mode ?? "ordinary";
  if (mode === "ordinary" && !input.readOnly) await nameBranch(worktree, input.brief);
  return {
    id,
    project,
    base,
    worktree,
    ...(target && { target }),
    ...(input.start && { startedFrom: input.start.from }),
    brief: input.brief,
    mode,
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
