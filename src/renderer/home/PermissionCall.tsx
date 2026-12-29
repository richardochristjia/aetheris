import { z } from "zod";

const call = z.record(z.string(), z.unknown());
// The tools of Pi and Claude that read and edit inside their worktree without asking.
const PATH_TOOLS = new Set("Read Write Edit Glob Grep read write edit ls find grep".split(" "));

// What `displayText` in the main process puts in place of a credential or its path.
const MASKED = /\[(?:masked|credential|private key|private path)\]/;

/** What cannot be seen or turns the reading direction shows as its escape: the user approves this. */
export const shown = (text: string) =>
  text.replace(
    /(?![ \n\t])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]/gu,
    (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}}`,
  );

/** The parsed value itself: zod only checks it, and would drop a `__proto__` key. */
function parse(detail: string) {
  try {
    const value: unknown = JSON.parse(detail);
    return call.safeParse(value).success ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** One permission request: the command line, then the complete call. */
export function PermissionCall({
  tool,
  detail,
  worktree,
}: {
  tool: string;
  detail: string;
  /** A live session's worktree: paths inside it show without it. An ended task has none. */
  worktree?: string;
}) {
  const input = parse(detail);
  // Above the call: a mask can take the whole command with it, and the rest still looks complete.
  const masked = MASKED.test(detail) && <p className="hm-masked">Part of this call is hidden.</p>;
  if (!input)
    return (
      <div className="hm-call">
        {masked}
        <pre className="hm-card-text">{shown(detail)}</pre>
      </div>
    );
  const own = (key: string) => {
    const value = Object.hasOwn(input, key) ? input[key] : undefined;
    return typeof value === "string" ? value : undefined;
  };
  // Only the field the tool runs on: a worker can add others to the call.
  const command = tool === "Bash" || tool === "bash" ? own("command") : undefined;
  const full = own(["Read", "Write", "Edit"].includes(tool) ? "file_path" : "path");
  const path =
    worktree && full?.startsWith(`${worktree}/`) ? full.slice(worktree.length + 1) : full;
  const pattern = ["Glob", "Grep", "find", "grep"].includes(tool) ? own("pattern") : undefined;
  const target = pattern && path ? `${pattern} in ${path}` : (pattern ?? path);
  const touches = PATH_TOOLS.has(tool) && target !== undefined;
  const line = command !== undefined ? `$ ${command}` : touches ? `${tool} ${target}` : undefined;
  return (
    <div className="hm-call">
      {masked}
      {line !== undefined && <pre className="hm-command">{shown(line)}</pre>}
      <pre className="hm-card-text">{shown(JSON.stringify(input, null, 2))}</pre>
      {/* Without a live session the call may be from before free reads, when every call asked. */}
      {touches && worktree && (
        <p className="hm-unconfirmed">
          Aetheris could not confirm that this stays inside the task's worktree and outside .git.
        </p>
      )}
    </div>
  );
}

/** The way out of repeated asking, on the card and in the record. */
export function AutoAllowNote({
  repository,
  on,
  onAutoAllow,
}: {
  repository: string;
  /** Auto-allow is on already: it answers later requests, not this one. */
  on?: boolean;
  onAutoAllow: () => void;
}) {
  if (on)
    return (
      <p className="hm-allow-note">
        Auto-allow is on for {repository}. This request came before it, so it still needs your
        answer.
      </p>
    );
  return (
    <p className="hm-allow-note">
      Allow all lasts until this session ends. To stop asking for every task in {repository}, turn
      on{" "}
      <button type="button" className="hm-link" onClick={onAutoAllow}>
        Auto-allow
      </button>
      .
    </p>
  );
}
