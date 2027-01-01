import { remoteOf } from "./branches";
import { allowExit1, gitWith, ownStart } from "./worktrees";

// The most commits of one branch that one call compares.
const WALK_LIMIT = 300;

// For a commit that only a comparison uses: the user may have set no name.
const nobody = {
  GIT_AUTHOR_NAME: "Aetheris",
  GIT_AUTHOR_EMAIL: "aetheris@localhost",
  GIT_COMMITTER_NAME: "Aetheris",
  GIT_COMMITTER_EMAIL: "aetheris@localhost",
};

// Exit code 0 is yes and 1 is no. Anything else is no answer, and throws.
function isAncestor(cwd: string, commit: string, of: string, signal?: AbortSignal) {
  return gitWith({ signal }, cwd, "merge-base", "--is-ancestor", commit, of).then(
    () => true,
    (error) => {
      allowExit1(error);
      return false;
    },
  );
}

/**
 * Where a task's work can be merged: its target and, for a local branch, the remote's branch of
 * that name, which a host merges into first.
 */
export async function mergeRefs(project: string, target: string, signal?: AbortSignal) {
  const branch = /^refs\/heads\/(.+)$/.exec(target)?.[1];
  const remote = branch && (await remoteOf(project, signal));
  return remote ? [target, `refs/remotes/${remote}/${branch}`] : [target];
}

/**
 * The commit that holds the task's own work, or nothing when `HEAD` has none to look for. It throws
 * on a Git failure and, when `saved` is the task's last tip, on commits beside it that cannot be
 * judged: then the task may be neither marked merged nor closed.
 */
export async function workTip(
  worktree: string,
  base: string,
  target: string,
  saved: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const read = (...args: string[]) => gitWith({ signal }, worktree, ...args);
  const existing = async (refs: string[]) => {
    const found = await Promise.all(
      refs.map((ref) => read("rev-parse", "--verify", "-q", ref).catch(allowExit1)),
    );
    return refs.filter((_, index) => found[index]);
  };
  const head = await read("rev-parse", "--verify", "HEAD");
  // The commits, merges aside, that neither the start nor one of `held` has.
  const beyond = async (held: string[]) =>
    Number(await read("rev-list", "--count", "--no-merges", head, "--not", base, ...held));
  const delivery = await existing(await mergeRefs(worktree, target, signal));
  // A worker can also sync from the local branch of a remote target.
  const local = /^refs\/remotes\/[^/]+\/(.+)$/.exec(target)?.[1];
  const synced = [...delivery, ...(local ? await existing([`refs/heads/${local}`]) : [])];

  const own = async () => {
    // Without its start commit, this history was reset, rewritten or is another branch.
    if (!(await isAncestor(worktree, base, head, signal))) return false;
    for (const ref of synced) {
      const shared = await read("merge-base", head, ref).catch(allowExit1);
      if (!shared) return false;
      const start = await ownStart(worktree, base, ref, signal, head);
      const [tree, ...there] = (
        await read("rev-parse", `${head}^{tree}`, `${shared}^{tree}`, `${start}^{tree}`)
      ).split("\n");
      // Nothing of its own beside this branch: a sync, a reset back, or work it already holds.
      if (there.includes(tree)) return false;
    }
    // A merge of two such branches has content that neither has, and still no work of the task's.
    return synced.length > 0 && (await beyond(synced)) > 0;
  };
  if (await own()) return head;
  if (saved && (await beyond([saved, ...delivery])))
    throw new Error("The worktree has commits that cannot be judged.");
}

// A merge driver can answer with one side's text and report success, the built-in `union` one too,
// and renormalizing can drop a change of line endings. Each would read as merged.
async function strictMerge(project: string, signal?: AbortSignal) {
  const drivers = await gitWith(
    { signal },
    project,
    "config",
    "--name-only",
    "-z",
    "--get-regexp",
    "^merge\\..*\\.driver$",
  ).catch(allowExit1);
  const settings = [...new Set(["merge.union.driver", ...drivers.split("\0").filter(Boolean)])].map(
    (key) => [key, ""],
  );
  settings.push(["merge.renormalize", "false"]);
  // Not `-c`, which would cut a driver's name at its first `=`.
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ]);
}

/**
 * Whether one of `refs` holds the work of `tip`: as a commit, or as changes that a squash or a
 * rebase brought in. Every doubt is a no. `after` keeps the last commit compared for each branch and
 * tip, so the next call goes on from there.
 */
export async function findMerge(
  project: string,
  tip: string,
  refs: string[],
  after: Map<string, string>,
  signal?: AbortSignal,
): Promise<boolean> {
  const read = (...args: string[]) => gitWith({ signal }, project, ...args);
  for (const ref of refs) {
    try {
      if (await isAncestor(project, tip, ref, signal)) return true;
      const from = await read("merge-base", ref, tip);
      const commits = (
        await read(
          "rev-list",
          "--first-parent",
          "--reverse",
          "--no-commit-header",
          "--format=%H %T",
          `${from}..${ref}`,
        )
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" "));
      const extra = await strictMerge(project, signal);
      const key = JSON.stringify([project, ref, tip]);
      // A rewritten branch no longer has the last commit, so the walk starts over.
      const next = commits.findIndex(([commit]) => commit === after.get(key)) + 1;
      // Exit 1 is a conflict or a missing object. Another failure leaves the commit for later.
      const mergeTree = (commit: string) =>
        gitWith({ extra, signal }, project, "merge-tree", "--write-tree", commit, tip).catch(
          allowExit1,
        );
      for (const [commit, tree] of commits.slice(next, next + WALK_LIMIT)) {
        if ((await mergeTree(commit)) === tree) {
          // A tip with the content of the commit the two share adds nothing, and matches any.
          const shared = await read("merge-base", commit, tip);
          const [own, both] = (await read("rev-parse", `${tip}^{tree}`, `${shared}^{tree}`)).split(
            "\n",
          );
          // Nor does a tip that takes merged work back. So its last change must be in there too,
          // seen from a commit of that content on the tip's parent. `shared` is the other parent,
          // or what a sync brought in would count as the tip's change.
          if (own !== both) {
            const parents = ["-p", `${tip}^`, "-p", shared];
            const beside = await gitWith(
              { extra: nobody, signal },
              project,
              ...["commit-tree", tree, ...parents, "-m", "Compare"],
            );
            if ((await mergeTree(beside)) === tree) return true;
          }
        }
        after.set(key, commit);
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return false;
}
