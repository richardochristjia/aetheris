import { lstat, readdir } from "node:fs/promises";
import { join, sep } from "node:path";
import { displayText } from "./masking";
import { workTip } from "./merge";
import type { Delivery, Task } from "./storage";
import { gitOutput, gitWith, hasOriginalWorktree, symbolicRef } from "./worktrees";

/** Whether nothing is at `path`. Any other failure to look throws. */
export function gone(path: string) {
  return lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return true;
    },
  );
}

// Git keeps these in the worktree's own git dir, which `git worktree remove` deletes.
const unfinished = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "BISECT_LOG",
];

const unchecked = (why: string) => `Git could not check it: ${displayText(why.trim())}`;

interface Rules extends Pick<Delivery, "tip" | "mergedAt"> {
  /** The removal after a merge, which takes only what that merge covers. */
  automatic: boolean;
  /** The folders of the registered repositories. */
  repositories: string[];
}

/**
 * Why an ended task's worktree must stay, or nothing when its removal loses no work. It only reads,
 * and every doubt keeps, also an aborted read: the caller then ignores the answer.
 */
export async function keepReason(
  profile: string,
  task: Task,
  { tip, mergedAt, automatic, repositories }: Rules,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!(await hasOriginalWorktree(profile, task)))
    return "Original worktree unavailable. Check git worktree list.";
  const { worktree, base, target, project } = task;
  const read = (...args: string[]) => gitWith({ signal }, worktree, ...args);
  const inside = (path: string) => path.startsWith(worktree + sep);
  try {
    const own = await readdir(await read("rev-parse", "--absolute-git-dir"));
    if (own.includes("locked")) return "It is locked.";
    if (own.includes("modules")) return "It has submodule repositories of its own.";
    if (unfinished.some((name) => own.includes(name)))
      return "It has a paused rebase, merge, cherry-pick, revert or bisect.";

    const listed = await gitWith({ signal }, project, "worktree", "list", "--porcelain", "-z");
    const others = listed.split("\0").flatMap((line) => /^worktree (.*)$/s.exec(line)?.[1] ?? []);
    if (others.some(inside) || repositories.some((path) => path === worktree || inside(path)))
      return "It holds another worktree or a registered repository.";

    const { stdout, stderr } = await gitOutput(
      { signal },
      worktree,
      "--no-optional-locks",
      "status",
      "--porcelain",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    );
    if (stdout) return "It has changes that are not committed.";
    // It exits 0 over a folder it cannot read and only warns.
    if (stderr) return unchecked(stderr);

    // `status` says nothing about these: a lowercase tag is assume-unchanged, `S` skip-worktree,
    // and mode 160000 a repository of its own, which may hold the only copy of its commits.
    for (const entry of (await read("ls-files", "-v", "-s", "-z")).split("\0").filter(Boolean)) {
      const [tag, mode] = entry.split(" ");
      const path = join(worktree, entry.slice(entry.indexOf("\t") + 1));
      // Without `.git` the submodule was never set up.
      if (mode === "160000" && !(await gone(join(path, ".git"))))
        return "It has submodule repositories of its own.";
      if (tag !== tag.toUpperCase() || (tag === "S" && !(await gone(path))))
        return "Git is set to skip changes to some of its files.";
    }

    const head = await read("rev-parse", "--verify", "HEAD");
    const merged = mergedAt !== undefined;
    const holding = (...refs: string[]) =>
      read("for-each-ref", "--contains", head, "--count=1", ...refs);

    // Commits on no ref go with the registration.
    if (
      !(await symbolicRef(worktree, "HEAD", signal)) &&
      !(merged && head === tip) &&
      !(await holding("refs/heads", "refs/remotes", "refs/tags"))
    )
      return "It has commits on no branch.";

    // By the button, work that is pushed or in the target is enough, and so is none at all.
    if (
      !automatic &&
      (head === base || (await holding("refs/remotes", ...(target ? [target] : []))))
    )
      return;
    if (merged && target) {
      if (head === tip || !(await workTip(worktree, base, target, tip, signal))) return;
    }
    return "It has commits that are not pushed.";
  } catch (error) {
    // Not the message of a failed command, which is its whole command line.
    const { stderr, message } = error as { stderr?: string; message: string };
    return unchecked(stderr?.trim() || message);
  }
}
