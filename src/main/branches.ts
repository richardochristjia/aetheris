import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { allowExit1, gitCommand, gitWith, PreparationError } from "./worktrees";

export interface RemoteOptions {
  signal?: AbortSignal;
  /** Milliseconds before a call to the remote is given up. */
  timeout?: number;
}

export interface StartPoint {
  /** A full ref. */
  ref: string;
  from: "fetched" | "last-fetched" | "local";
}

export class RemoteError extends Error {
  /** The remote answered and does not have the ref. Every other failure counts as unreachable. */
  readonly missing: boolean;
  constructor(stderr: string) {
    super(stderr);
    this.missing = stderr.includes("couldn't find remote ref");
  }
}

// For `fetch` and `ls-remote`. It never asks for a password, and it has its own process group:
// a time limit on `git` alone leaves `git-remote-http` and `ssh` running.
export async function remoteGit(
  project: string,
  args: string[],
  { signal, timeout = 15_000 }: RemoteOptions = {},
): Promise<string> {
  signal?.throwIfAborted();
  const command = gitCommand(args, {
    // Empty, not unset: an unset value lets `core.askPass` run.
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
    LC_ALL: "C",
  });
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
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    kill("SIGTERM");
    // Also after `git` itself has gone: a child of it may ignore the first signal.
    setTimeout(kill, 1000, "SIGKILL").unref();
  };
  const limit = setTimeout(stop, timeout);
  signal?.addEventListener("abort", stop);
  try {
    // `exit`, not `close`: a background `ssh` master can hold the pipes open for minutes.
    const [code] = await once(child, "exit");
    await Promise.race([closed, delay(500, undefined, { ref: false })]);
    signal?.throwIfAborted();
    if (code !== 0) throw new RemoteError(stderr);
    return stdout;
  } finally {
    clearTimeout(limit);
    signal?.removeEventListener("abort", stop);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

// `origin` when there is one, else the first remote.
async function remoteOf(project: string, signal?: AbortSignal) {
  const names = (await gitWith({ signal }, project, "remote")).split("\n").filter(Boolean);
  return names.includes("origin") ? "origin" : (names[0] ?? null);
}

async function hasCommit(project: string, ref: string, signal?: AbortSignal) {
  return !!(await gitWith(
    { signal },
    project,
    "rev-parse",
    "--verify",
    "-q",
    `${ref}^{commit}`,
  ).catch(allowExit1));
}

// The full ref, or empty: `--short` answers `heads/<name>` when a tag has the branch's name.
function symbolicRef(project: string, name: string, signal?: AbortSignal) {
  return gitWith({ signal }, project, "symbolic-ref", "-q", name).catch(allowExit1);
}

/**
 * The repository's default branch, or null when it cannot be told. With a remote it is never the
 * checked-out branch, unless the remote is empty. `network: false` reads only what is stored here.
 */
export async function detectBranch(
  project: string,
  { network = true, ...options }: RemoteOptions & { network?: boolean } = {},
): Promise<string | null> {
  const { signal } = options;
  const remote = await remoteOf(project, signal);
  if (remote) {
    const prefix = `refs/remotes/${remote}/`;
    const head = await symbolicRef(project, `${prefix}HEAD`, signal);
    if (head) return head.slice(prefix.length);
    if (!network) return null;
    try {
      const answer = await remoteGit(project, ["ls-remote", "--symref", remote, "HEAD"], options);
      const named = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(answer)?.[1];
      if (named) return named;
      // No output means an empty remote, or one whose HEAD names a missing branch.
      if (answer || (await remoteGit(project, ["ls-remote", "--heads", remote], options))) {
        for (const name of ["main", "master"])
          if (await hasCommit(project, prefix + name, signal)) return name;
        return null;
      }
    } catch (error) {
      if (error instanceof RemoteError) return null;
      throw error;
    }
  }
  for (const name of ["main", "master"])
    if (await hasCommit(project, `refs/heads/${name}`, signal)) return name;
  const current = await symbolicRef(project, "HEAD", signal);
  return current.startsWith("refs/heads/") ? current.slice("refs/heads/".length) : null;
}

/** Returns the short name to store, or says why the typed one is no branch. */
export async function checkBranch(
  project: string,
  input: string,
  options: RemoteOptions = {},
): Promise<string> {
  const { signal } = options;
  const remote = await remoteOf(project, signal);
  const name = remote && input.startsWith(`${remote}/`) ? input.slice(remote.length + 1) : input;
  const unknown = new PreparationError(
    `There is no branch "${name}" in this repository${remote ? ` or on ${remote}` : ""}.`,
  );
  // `--branch` expands `@{-1}`, so only an unchanged answer is a name.
  const valid = await gitWith({ signal }, project, "check-ref-format", "--branch", name).catch(
    () => "",
  );
  signal?.throwIfAborted();
  if (valid !== name) throw unknown;
  if (remote && (await hasCommit(project, `refs/remotes/${remote}/${name}`, signal))) return name;
  if (await hasCommit(project, `refs/heads/${name}`, signal)) return name;
  if (!remote) throw unknown;
  const ref = `refs/heads/${name}`;
  const heads = await remoteGit(project, ["ls-remote", "--heads", remote, ref], options).catch(
    (error) => {
      if (!(error instanceof RemoteError)) throw error;
      throw new PreparationError(
        `Could not reach ${remote} to check "${name}". Connect and try again.`,
      );
    },
  );
  if (!heads.split("\n").some((line) => line.endsWith(`\t${ref}`))) throw unknown;
  return name;
}

/**
 * Where a new task on the working branch starts. Only the branch's remote-tracking ref changes in
 * the user's repository, and it never falls back to `HEAD`.
 */
export async function startPoint(
  project: string,
  branch: string,
  options: RemoteOptions = {},
): Promise<StartPoint> {
  const { signal } = options;
  const local = `refs/heads/${branch}`;
  const remote = await remoteOf(project, signal);
  const choose = "Choose another working branch in Settings → Repositories.";
  if (!remote) {
    if (await hasCommit(project, local, signal)) return { ref: local, from: "local" };
    throw new PreparationError(`There is no branch "${branch}" in this repository. ${choose}`);
  }
  const tracking = `refs/remotes/${remote}/${branch}`;
  try {
    await remoteGit(
      project,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-prune",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        // Without it the repository's own refspecs update other refs too.
        "--refmap=",
        remote,
        `+${local}:${tracking}`,
      ],
      options,
    );
    return { ref: tracking, from: "fetched" };
  } catch (error) {
    if (!(error instanceof RemoteError)) throw error;
    const tracked = await hasCommit(project, tracking, signal);
    if (error.missing) {
      // Never pushed, so the local branch is all there is.
      if (!tracked && (await hasCommit(project, local, signal)))
        return { ref: local, from: "local" };
      throw new PreparationError(`The branch "${branch}" no longer exists on ${remote}. ${choose}`);
    }
    if (tracked) return { ref: tracking, from: "last-fetched" };
    throw new PreparationError(
      `Could not reach ${remote}, and "${branch}" was never fetched. Connect and try again.`,
    );
  }
}
