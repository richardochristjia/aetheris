import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { relative, resolve } from "node:path";
import { z } from "zod";
import type { ReviewRequest } from "../shared/contracts";
import type { SessionUpdate } from "../shared/session";
import { evidenceRevision, type EvidenceBaseline } from "./evidence";
import { SessionError } from "./session/manager";

const receipt = z.object({
  session: z.object({
    file: z.string().min(1).max(4096),
    status: z.enum(["opened", "ready", "feedback", "ended", "user-ended", "browser_disconnected"]),
    url: z.string().max(200).optional(),
  }),
});

// Only the result of the parent agent's Lavish invocation can offer a review.
// Never turn a URL mentioned in chat, a permission preview or an old file into an action.
export function lavishResult(output: string): SessionUpdate | undefined {
  if (output.length > 262144) return;
  try {
    // axi-sdk-js renders TOON. Match only its flat session fields and ignore the
    // free-form feedback, which can itself contain arbitrary URLs or instructions.
    const block =
      /^session:\r?\n {2}file: (.+)\r?\n(?: {2}url: (.+)\r?\n)? {2}status: ([\w-]+)\r?$/m.exec(
        output,
      );
    const value = (line?: string) => (line?.startsWith('"') ? JSON.parse(line) : line);
    const { session } = receipt.parse(
      block
        ? { session: { file: value(block[1]), url: value(block[2]), status: block[3] } }
        : JSON.parse(output),
    );
    const { status, file, url } = session;
    if (status === "opened" || status === "ready") {
      if (url) return { type: "review", file, url };
    } else return { type: "review-end", file };
  } catch {
    // Malformed receipts and ambiguous tool results stay in the native session.
  }
}

function reviewURL(path: string, supplied: string) {
  // Lavish computes its session key from the canonical path, not the file contents.
  const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
  const port = Number(process.env.LAVISH_AXI_PORT || 4387);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const url = `http://${host}:${port}/session/${key}`;
    if (supplied === url || supplied === `${url}?no-gate=1`) return url;
  }
}

type Review = {
  ref: ReviewRequest["review"];
  name: string;
  url: string;
  hash: string;
  watcher: FSWatcher;
};

export class LavishReview {
  private serial = 0;
  private active?: Review;
  private file?: string;
  private invalid = false;

  constructor(
    private readonly worktree: string,
    private readonly baseline: EvidenceBaseline,
    private readonly changed: () => void,
  ) {}

  get ref() {
    return this.active?.ref;
  }

  get needsInspection() {
    return this.invalid;
  }

  get pending() {
    return this.file !== undefined;
  }

  clear(file?: string) {
    if (file !== undefined && file !== this.file) return;
    this.serial++;
    this.active?.watcher.close();
    this.active = undefined;
    this.file = undefined;
    this.invalid = false;
  }

  private expire(serial: number) {
    if (serial !== this.serial) return;
    this.clear();
    this.invalid = true;
    this.changed();
  }

  async offer(file: string, supplied: string) {
    this.clear();
    this.file = file;
    const serial = this.serial;
    const url = reviewURL(file, supplied);
    const name = relative(this.worktree, file);
    if (!url || resolve(this.worktree, name) !== file || !/\.html?$/i.test(name))
      return this.expire(serial);
    try {
      const hash = await evidenceRevision(this.worktree, name);
      if (serial !== this.serial) return;
      if (this.baseline[name] === hash) return this.expire(serial);
      const watcher = watch(file, { persistent: false }, () => this.expire(serial));
      watcher.on("error", () => this.expire(serial));
      this.active = { ref: { id: randomUUID(), revision: serial }, name, url, hash, watcher };
      this.changed();
    } catch {
      this.expire(serial);
    }
  }

  async open(ref: ReviewRequest["review"]) {
    const current = this.active;
    if (current && current.ref.id === ref.id && current.ref.revision === ref.revision) {
      const hash = await evidenceRevision(this.worktree, current.name).catch(() => undefined);
      if (this.active === current && hash === current.hash) return current.url;
      this.expire(current.ref.revision);
    }
    throw new SessionError("This review has changed or expired. Check the session.");
  }
}
