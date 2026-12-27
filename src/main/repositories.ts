import { basename, dirname } from "node:path";

const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const alphanumerics = `${letters}0123456789`;

export const folderOf = (path: string) => basename(path) || path;

// shortcut: without `remotes`, a remote name with a slash leaves its tail in the branch name, as in
// a card's start note; store the remote with the task if someone has one.
export function shortBranch(ref: string, remotes: readonly string[] = []) {
  const known = remotes.map((name) => `refs/remotes/${name}/`).find((p) => ref.startsWith(p));
  return known ? ref.slice(known.length) : ref.replace(/^refs\/(heads|remotes\/[^/]+)\//, "");
}

/** A three-character task-key prefix for a repository name, distinct from every prefix in `taken`. */
export function prefixFor(name: string, taken: ReadonlySet<string>): string {
  const segment = name.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const own = segment
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .padEnd(3, "X");
  const [first = "X", second = "X"] = own;
  const candidates = function* () {
    yield own.slice(0, 3);
    for (const letter of own.slice(3)) yield first + second + letter;
    for (const letter of alphanumerics) yield first + second + letter;
    for (const middle of alphanumerics)
      for (const last of alphanumerics) yield first + middle + last;
  };
  for (const candidate of candidates()) if (!taken.has(candidate)) return candidate;
  throw new Error("No repository prefix is free.");
}

/** The name a repository shows: its folder, then parent/folder, then a numbered suffix. */
export function displayName(path: string, taken: ReadonlySet<string>): string {
  const folder = folderOf(path);
  if (!taken.has(folder)) return folder;
  const parent = basename(dirname(path));
  const qualified = parent ? `${parent}/${folder}` : folder;
  if (!taken.has(qualified)) return qualified;
  for (let n = 2; ; n++) if (!taken.has(`${qualified} ${n}`)) return `${qualified} ${n}`;
}
