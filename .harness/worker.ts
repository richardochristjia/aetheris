import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { SessionError } from "../src/main/session/manager";
import { runWorker } from "../src/main/worker";
import type { ActionDetail } from "../src/shared/session";
import { git } from "./fixture";
import { offlineAdapter, type Scenario, stoppableAdapter, working } from "./providers";

// The simulated harness owns approval and handoff, just as the real plugin does.
const pull = new Set<string>();
const lettered = new Set<string>();
const limited = new Set<string>();
const LETTERED_QUESTIONS = `Three decisions before I plan.

1. **Which scope should this cover?**
   - **A. Question cards only (Recommended).** What: only cards ending in a question mark. Why: smallest change. Implications: misses check-ins.
   - **B. Question and check-in cards.** What: both card kinds. Why: forge often ends on its recommendation. Implications: slightly more false-positive risk.
   - **C. Everything.** What: every card. Why: uniform. Implications: touches results.

   Recommend A: it is the smallest change.
2. **Where should it live?**
A. Home cards. Popup cards only.
B. Home and Session. Both surfaces.
3. **Anything else I should know?**`;
const letteredPlan = (reply: string) => `Tier L. A stepped question flow and a visual plan card.

## Problem
Forge questions arrive as a wall of text.

## Solution
- **Parse the turn.** Read lettered questions from the text.
- **Draw the flow.** Step through one question at a time.

## Decisions
- **Presentation only.** Keep the skills untouched.
  - Rejected: reclassifying the turn.

## Phases
### Phase 1: Parser
Add \`src/renderer/home/forge-questions.ts\`.
### Phase 2: Flow
Add \`src/renderer/home/QuestionFlow.tsx\`.
### Phase 3: Plan
Add \`src/renderer/home/PlanView.tsx\`.

## Acceptance criteria
1. The flow shows one question at a time.
2. Send answers sends one reply.
3. The plan shows five tabs.
- manual: Run a real forge task.

## Test cases
| Case | Expect |
|---|---|
| Parse a turn | three questions |
| Pick an option | Why unfolds |
| Send answers | one labelled reply |

## Probes
Reply: ${reply}

## Known limits
None.

## Record updates
- (home) entry`;
const PR_LINK = "https://git.example.invalid/notes/repo/pull/19";
// The shape ship-plan reports in: the result card reads these sections.
const shipReport = (
  branch: string,
  pr: boolean,
  note: string,
) => `I ran every step and ${pr ? "opened the pull request" : "kept the branch local"}.

**What ships**
- Branch \`${branch}\` has 1 commit.
- Notes keep their dates.
${note && `- ${note}\n`}
**Checks**
- \`npm test\` (3 pass) and \`npm run test:desktop\` (2 pass) all pass.

**Review**
- The review led to one fix.

**Needs your call**
1. **Archive notes:** whether old notes should be kept.
2. **Date format:** ISO or local.

${pr ? `${branch}: pull request ${PR_LINK}. CI unknown.` : `${branch}: local branch, not pushed.`}`;
const forge: Scenario = async (spec, context, text) => {
  const commands = spec.workflow?.commands;
  // A [limit] brief hits the usage limit once; after Continue it repeats what it received.
  if (spec.role === "worker" && spec.generation === 1 && text.includes("[limit]")) {
    limited.add(spec.taskId);
    throw new SessionError("The usage limit was reached. Try again later or switch providers.");
  }
  if (limited.has(spec.taskId) && !text.startsWith("/")) {
    context.emit({ type: "text", text: `New reply received: ${text}` });
    return;
  }
  // A [long] brief says a lot, then asks to edit: the permission card must keep the request on top.
  if (spec.role === "worker" && text.includes("[long]")) {
    const message = Array.from({ length: 40 }, (_, i) => `Note ${i + 1} keeps its date.`);
    context.emit({ type: "text", text: message.join("\n\n") });
    await context.request({
      kind: "permission",
      id: "long",
      revision: 1,
      tool: "Edit",
      detail: "Update notes.txt",
    });
    return;
  }
  // [helper] answers while its helper still runs, so the turn stays open until Stop.
  if (spec.role === "worker" && text.includes("[helper]")) {
    context.emit({ type: "helper", id: "watch", name: "Watcher", state: "running" });
    context.emit({ type: "text", text: "A helper is still checking the notes." });
    context.emit({ type: "answered" });
    await new Promise<void>((resolve) =>
      context.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return;
  }
  // [actions] runs commands and edits, one on a private file and two with a token.
  if (spec.role === "worker" && text.includes("[actions]")) {
    const token = `ghp_${"a1".repeat(18)}`;
    const file = (name: string) => join(spec.worktree, name);
    const run = (
      id: string,
      detail: ActionDetail,
      end: { failed?: true; patch?: string; created?: true } = {},
    ) => {
      context.emit({ type: "action", id, detail });
      context.emit({ type: "action-end", id, ...end });
    };
    run("test", { kind: "command", command: "npm test" });
    run(
      "push",
      { kind: "command", command: `git push https://app:${token}@example.invalid/notes.git` },
      { failed: true },
    );
    run("read", { kind: "tool", name: "Read", target: file("notes.txt") });
    const lines = Array.from({ length: 15 }, (_, i) => `+line ${i + 1}`);
    run("edit", { kind: "edit", path: file("notes.txt"), patch: ["-old", ...lines].join("\n") });
    // The real patch of a private file must stay out as well.
    run(
      "env",
      { kind: "edit", path: file(".env"), patch: "+PIN=1234" },
      { patch: "@@ -1 +1 @@\n-PIN=1234\n+PIN=5678" },
    );
    run(
      "key",
      { kind: "edit", path: file("config.ts"), write: true, patch: `+const key = "${token}";` },
      { created: true },
    );
    context.emit({ type: "text", text: "The notes are updated." });
    return;
  }
  // [push] delivers a branch with one commit to the repository's local remote, and stays idle.
  if (spec.role === "worker" && text.includes("[push]")) {
    const branch = `notes-${spec.taskId}`;
    git(spec.worktree, "switch", "-qc", branch);
    await writeFile(join(spec.worktree, "notes.txt"), "Updated notes\n");
    git(spec.worktree, "commit", "-qm", "Update notes", "--", "notes.txt");
    git(spec.worktree, "push", "-q", "origin", branch);
    context.emit({ type: "text", text: "The notes are pushed." });
    return;
  }
  // [permissions] asks for three commands at once, then one more, and says what was allowed.
  if (spec.role === "worker" && text.includes("[permissions]")) {
    const ask = async (id: string, command: string) => {
      const answer = await context.request({
        kind: "permission",
        id,
        revision: 1,
        tool: "Bash",
        detail: JSON.stringify({ command }),
      });
      return `${id} ${answer?.kind === "permission" && answer.allow ? "allowed" : "denied"}`;
    };
    const first = await Promise.all([
      ask("status", "git status --short"),
      ask("log", "git log --oneline -1"),
      ask("list", "ls notes.txt"),
    ]);
    const results = [...first, await ask("diff", "git diff --stat")];
    context.emit({ type: "text", text: results.join(", ") });
    return;
  }
  // [gate:name] asks only once the test writes that file, so the test decides when a card arrives.
  const gate = spec.role === "worker" ? /\[gate:([\w-]+)\]/.exec(text)?.[1] : undefined;
  if (gate) {
    const file = join(process.env.AETHERIS_FIXTURE_GATE ?? "", gate);
    while (!context.signal.aborted && !existsSync(file)) await setTimeout(50);
    if (context.signal.aborted) return;
    await context.request({
      kind: "permission",
      id: gate,
      revision: 1,
      tool: "Bash",
      detail: JSON.stringify({ command: `echo ${gate}` }),
    });
    return;
  }
  if (spec.role !== "worker" || !commands) return working(spec, context, text);
  // A promoted question task starts a fresh Forge run at generation 2, so only plain text is a follow-up.
  if (lettered.has(spec.taskId) && !text.startsWith("/")) {
    context.emit({ type: "text", text: letteredPlan(text) });
  } else if (spec.generation > 1 && !text.startsWith("/")) {
    context.emit({ type: "text", text: `New reply received: ${text}` });
  } else if (text.startsWith(`/${commands.forge} `)) {
    if (text.includes("[pr]")) pull.add(spec.taskId);
    if (text.includes("[decisions]")) {
      const answers = await Promise.all([
        context.request({ kind: "question", id: "dates", revision: 1, text: "Which dates?" }),
        context.request({ kind: "question", id: "notes", revision: 1, text: "Which notes?" }),
        context.request({
          kind: "permission",
          id: "read",
          revision: 1,
          tool: "Read",
          detail: "Read notes.txt",
        }),
      ]);
      context.emit({
        type: "text",
        text: answers
          .map((answer) =>
            answer?.kind === "question"
              ? answer.text
              : String(answer?.kind === "permission" && answer.allow),
          )
          .join(" / "),
      });
    } else if (text.includes("[lettered]")) {
      lettered.add(spec.taskId);
      context.emit({ type: "text", text: LETTERED_QUESTIONS });
    } else if (text.includes("[ask]")) {
      await context.request({
        kind: "question",
        id: "ask-0",
        revision: 1,
        text: "Keep the dates?",
        options: [
          {
            label: "Keep",
            description: "Leave dates as they are.",
            recommended: true,
            preview: "2026-12-16 → 2026-12-16",
          },
          { label: "Drop", description: "Remove all dates." },
        ],
        step: { index: 1, total: 2 },
      });
      const answer = await context.request({
        kind: "question",
        id: "ask-1",
        revision: 1,
        text: "Which notes?",
        multiSelect: true,
        options: [{ label: "Today" }, { label: "Archive" }],
        step: { index: 2, total: 2 },
      });
      const picked = answer?.kind === "question" ? answer.text : "";
      context.emit({
        type: "text",
        text: `## Problem\nUnclear notes\n## Solution\nEdit notes\nPrompt: ${text} (${picked})\n## Phases\n1. Edit\n## Acceptance criteria\nDates retained\n## Test cases\nNotes keep dates`,
      });
    } else {
      context.emit({
        type: "text",
        text:
          spec.selection.backend === "pi"
            ? "## Problem\nUnclear notes\n## Solution\nEdit notes\n## Acceptance criteria\nDates retained"
            : "Should the notes retain their dates?",
      });
    }
  } else if (text === `/${commands.approvePlan}` || text.startsWith(`/${commands.approvePlan} `)) {
    // Words typed beside Approve arrive after the command; the ship report repeats them.
    const note = text.slice(`/${commands.approvePlan} `.length);
    const root = join(spec.worktree, ".plans", "notes");
    await mkdir(join(spec.worktree, ".plans"));
    await mkdir(root);
    await writeFile(join(root, "plan.md"), "Update notes");
    await writeFile(join(root, "tasks.md"), "- [x] Update notes");
    await writeFile(
      join(root, "tier.md"),
      `TIER: S\nLOOP: micro\nDELIVERY: ${pull.has(spec.taskId) ? "pr" : "local"}`,
    );
    await writeFile(
      join(root, "run-state.md"),
      "## Verify\nstatus: skipped\noutcome: offline fixture",
    );
    context.emit({
      type: "helper",
      id: "runner",
      name: "Ship Plan",
      state: "running",
      shipPlan: "notes",
    });
    const answer = await context.request({
      kind: "permission",
      id: "edit",
      revision: 1,
      tool: "Edit",
      detail: "Update notes.txt",
    });
    if (answer?.kind !== "permission" || !answer.allow) {
      context.emit({
        type: "end",
        state: "failed",
        reason: `The fixture could not edit the notes.${answer?.kind === "permission" && answer.message ? ` ${answer.message}` : ""}`,
      });
      return;
    }
    const branch = `notes-${spec.taskId}`;
    const file = join(spec.worktree, "notes.txt");
    if (!(await lstat(file)).isFile()) throw new Error("Expected the notes fixture.");
    git(spec.worktree, "switch", "-qc", branch);
    await writeFile(file, "Updated notes\n");
    git(spec.worktree, "commit", "-qm", "Update notes", "--", "notes.txt");
    await appendFile(
      join(root, "run-state.md"),
      `\n## Deliver\nstatus: done\noutcome: ${pull.has(spec.taskId) ? "pull request opened" : `branch ${branch}, not pushed`}\n`,
    );
    context.emit({
      type: "helper",
      id: "runner",
      name: "Ship Plan",
      state: "completed",
    });
    context.emit({ type: "text", text: shipReport(branch, pull.has(spec.taskId), note) });
    // A pull request run stays idle like a real worker, so the report remains the card's reply;
    // the conversation is dropped when a session ends.
    if (!pull.has(spec.taskId)) context.emit({ type: "end", state: "completed" });
  } else {
    context.emit({
      type: "text",
      text: `## Problem\nUnclear notes\n## Solution\nEdit notes\nPrompt: ${text}\n## Acceptance criteria\nDates retained`,
    });
  }
};

function withAttachments(fallback: Scenario): Scenario {
  return async (spec, context, text) => {
    if (spec.role !== "worker" || !text.endsWith("[attachment fixture]"))
      return fallback(spec, context, text);
    const images = spec.readOnly
      ? [
          ["overview.png", "Overview PNG"],
          ["detail.jpg", "Detail JPEG"],
          ["layout.webp", "Layout WebP"],
          ["secondary.png", "Secondary PNG"],
        ]
      : [["overview.png", "Updated overview"]];
    for (const [path, caption] of images) {
      const receipt = await context.attachImage?.({ path, caption });
      if (!receipt?.ok) throw new Error(receipt?.error ?? "Attachment tool unavailable.");
    }
    if (!spec.readOnly)
      context.emit({
        type: "text",
        text: 'Screenshot: overview.png. ![Remote Markdown](https://example.invalid/markdown.png) <img src="https://example.invalid/raw.png"> https://example.invalid/paste.png',
      });
  };
}

const adapters = [
  stoppableAdapter("pi", withAttachments(forge)),
  stoppableAdapter("claude", withAttachments(forge)),
  offlineAdapter("antigravity", async (_spec, context, text) => {
    context.emit({ type: "text", text: `I have paused here. Prompt: ${text}` });
  }),
];
// Merges are looked for only when a test asks, so no other test sees a task close by itself.
const ms = (name: string) => Number(process.env[name]) || undefined;
runWorker(process.argv[2], adapters, {
  mergeEvery: ms("AETHERIS_FIXTURE_MERGE_EVERY"),
  closeDelay: ms("AETHERIS_FIXTURE_CLOSE_DELAY"),
  // GitHub is a file in the profile, for the commit it names: no test reaches the real one.
  pullRequest: async ({ tip }) => {
    const file = await readFile(join(process.argv[2], "pull.json"), "utf8").catch(() => undefined);
    const { tip: at, ...pull } = file ? JSON.parse(file) : {};
    return at === tip ? pull : undefined;
  },
});
