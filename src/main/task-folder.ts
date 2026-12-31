import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/** Whether `path` is the worktree folder of task `id` in this profile, with no link on the way. */
export async function isTaskFolder(profile: string, id: string, path: string) {
  if (!z.uuid().safeParse(id).success) return false;
  const expected = join(await realpath(profile), "worktrees", id);
  return path === expected && (await realpath(path).catch(() => "")) === expected;
}
