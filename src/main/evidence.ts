import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { SessionError } from "./session/manager";

export type EvidenceBaseline = Record<string, string>;

function candidate(name: string) {
  return /\.html?$/i.test(name) || /^\.plans\/[^/]+\/(plan|tasks|tier|run-state)\.md$/.test(name);
}

// The worker uses canonical, worktree-relative names. Never follow a symlink
// in a review path or trust a file name sent by the renderer or an agent.
async function openEvidence(worktree: string, name: string) {
  const path = resolve(worktree, name);
  if (
    !candidate(name) ||
    name.startsWith("../") ||
    relative(worktree, path) !== name ||
    name.split(sep).some((part) => part === ".git" || part === "node_modules") ||
    (await realpath(path)) !== path
  )
    throw new SessionError("The review file must be inside the current worktree.");

  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile() || (await realpath(path)) !== path)
      throw new SessionError("The review file is unavailable.");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function evidenceRevision(worktree: string, name: string) {
  const file = await openEvidence(worktree, name);
  try {
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

export async function readEvidence(worktree: string, name: string) {
  const file = await openEvidence(worktree, name);
  try {
    const bytes = Buffer.alloc(512 * 1024);
    const { bytesRead } = await file.read(bytes);
    if (!bytesRead || bytesRead >= bytes.length || bytesRead !== (await file.stat()).size)
      throw new Error("Workflow file incomplete or too large");
    const content = bytes.subarray(0, bytesRead);
    return { text: content.toString(), hash: createHash("sha256").update(content).digest("hex") };
  } finally {
    await file.close();
  }
}

// Capture only revisions, never the contents of reviews or a transcript.
export async function evidenceBaseline(worktree: string): Promise<EvidenceBaseline> {
  const revisions: EvidenceBaseline = {};
  async function visit(directory: string) {
    if ((await realpath(directory)) !== directory) throw new Error("Directory changed");
    for await (const entry of await opendir(directory)) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const name = relative(worktree, path);
        if (candidate(name)) revisions[name] = await evidenceRevision(worktree, name);
      }
    }
  }
  try {
    await visit(worktree);
    return revisions;
  } catch {
    throw new SessionError("Could not verify existing workflow files. Check worktree access.");
  }
}
