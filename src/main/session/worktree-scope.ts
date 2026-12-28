import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

function refuse(): never {
  throw new Error("Choose a readable file or directory inside the task worktree.");
}

// Keep path patterns relative and unambiguous across native glob dialects.
export function checkGlob(pattern: string) {
  if (
    !/^[\w*?./-]+$/.test(pattern) ||
    /^[/-]/.test(pattern) ||
    pattern.includes("..") ||
    /(^|\/)\.git(\/|$)/i.test(pattern)
  )
    refuse();
  return pattern;
}

// Both grep tools use rg. A linked worktree's .git is a regular pointer file,
// not a directory: --hidden alone can include it in content searches.
export function grepGlob(pattern?: string) {
  if (pattern === undefined || pattern === "*" || pattern === "**/*") return "!**/.git";
  const name = basename(checkGlob(pattern));
  if (/[*?]/.test(name) && !/\.[\w-]+$/.test(name)) refuse();
  if (/\.git$/i.test(name)) refuse();
  return pattern;
}

export async function worktreeScope(worktree: string) {
  const root = await realpath(worktree).catch(refuse);
  async function path(input: string) {
    if (
      !input.trim() ||
      input.startsWith("~") ||
      input.includes("\\") ||
      input.split(sep).some((part) => part === ".." || part.toLowerCase() === ".git")
    )
      refuse();
    const target = resolve(root, input);
    if (target !== root && !target.startsWith(root + sep)) refuse();
    // Only existing regular files/directories. Never fall back to a missing
    // ancestor or let a native tool reinterpret a symlink or dangling link.
    const canonical = await realpath(target).catch(refuse);
    if (canonical !== target) refuse();
    const stat = await lstat(target).catch(refuse);
    if (!stat.isDirectory() && !stat.isFile()) refuse();
    return { path: target, stat };
  }

  // Native search may follow links below an otherwise valid argument. Check
  // every directory, refusing links that leave the worktree or dangle.
  async function search(input: string, signal?: AbortSignal) {
    const target = await path(input);
    const pending = target.stat.isDirectory() ? [target.path] : [];
    for (const dir of pending) {
      signal?.throwIfAborted();
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(refuse)) {
        if (entry.name.toLowerCase() === ".git" && (entry.name !== ".git" || !entry.isFile()))
          refuse();
        if (entry.isDirectory()) pending.push(join(dir, entry.name));
        else if (entry.isSymbolicLink()) {
          // Links are never followed into, only allowed when they stay inside.
          const real = await realpath(join(dir, entry.name)).catch(refuse);
          if (real !== root && !real.startsWith(root + sep)) refuse();
        } else if (!entry.isFile()) refuse();
      }
    }
    return target;
  }
  return { root, path, search };
}

const notThere = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const namesGit = (parts: string[]) => parts.some((part) => part.toLowerCase() === ".git");

export type EditScope = Awaited<ReturnType<typeof editScope>>;

/**
 * Which calls of an editing worker run without asking: what they use is inside the worktree and
 * outside `.git`. False means "ask the user", also whenever this cannot be sure.
 */
export async function editScope(worktree: string) {
  const root = await realpath(worktree).catch(() => undefined);

  async function path(input: string, use?: "read" | "write" | "search", base = ".") {
    if (!root || !input || input !== input.trim() || input.includes("\0")) return false;
    // Checked as typed: resolving drops "..", and a `.git` link loses its name in its target.
    if (/^(~|file:)|\\/.test(input)) return false;
    const typed = input.split("/");
    if (typed.includes("..") || namesGit(typed)) return false;
    const target = resolve(root, base, input);
    // Find the deepest part that exists. Only a plain "not there" moves up.
    let known = target;
    const missing: string[] = [];
    let real: string | undefined;
    while (real === undefined) {
      try {
        real = join(await realpath(known), ...missing);
      } catch (error) {
        // A link that points nowhere also gives ENOENT, but `lstat` finds it.
        if (!notThere(error) || !(await lstat(known).then(() => false, notThere))) return false;
        missing.unshift(basename(known));
        known = dirname(known);
      }
    }
    if (real !== root && !real.startsWith(root + sep)) return false;
    if (namesGit(real.slice(root.length).split(sep))) return false;
    // For a missing file a client may try other spellings, which could be another file.
    if (missing.length)
      return use !== "search" && !(use === "read" && /[^ -~]|'| [ap]m\./i.test(target));
    if (use !== "write") return true;
    // Writing in place also changes every other name of a hard-linked file.
    const stat = await lstat(real).catch(() => undefined);
    return !!stat?.isFile() && stat.nlink === 1;
  }

  // A glob only filters below `base`, so its leading literal parts are checked as a path. Refused:
  // "..", also spelled with braces, "//", absolute or empty brace alternatives, extglobs, and
  // several globs in one.
  async function pattern(glob: string, base: string) {
    if (/^~|\\|\s|\.\.|\/\/|[{,][/~,}]|[?*+@!]\(/.test(glob)) return false;
    // A lone "." next to a brace or a comma can join another into "..".
    if (/(^|[/{},])\.[{},]|[{},]\.(\/|$)/.test(glob)) return false;
    if (namesGit(glob.split(/[/{},()|]/).map((part) => part.replace(/^!+/, "")))) return false;
    const parts = glob.split("/");
    const wild = parts.findIndex((part) => /[*?[{]/.test(part));
    const lead = parts.slice(0, wild < 0 ? parts.length : wild).join("/");
    return path(lead || (glob.startsWith("/") ? "/" : "."), undefined, base);
  }

  return {
    read: (input: string) => path(input, "read"),
    write: (input: string) => path(input, "write"),
    /** `dir` is where the search starts, and `glob` what it filters by. */
    search: async (dir: string, glob?: string) =>
      (await path(dir, "search")) && (glob === undefined || pattern(glob, dir)),
  };
}
