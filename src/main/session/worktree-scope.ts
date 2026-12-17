import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";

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
