import { appendFile, lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./fixture";
import { runWorker } from "../src/main/worker";
import { offlineAdapter, working, type Scenario } from "./providers";

// The simulated harness owns approval and handoff, just as the real plugin does.
const pull = new Set<string>();
const forge: Scenario = async (spec, context, text) => {
  const commands = spec.workflow?.commands;
  if (spec.role !== "worker" || !commands) return working(spec, context, text);
  // A promoted question task starts a fresh Forge run at generation 2, so only plain text is a follow-up.
  if (spec.generation > 1 && !text.startsWith("/")) {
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
  } else if (text === `/${commands.approvePlan}`) {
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
    context.emit({ type: "end", state: "completed" });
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

runWorker(process.argv[2], [
  offlineAdapter("pi", withAttachments(forge)),
  offlineAdapter("claude", withAttachments(forge)),
  offlineAdapter("antigravity", async (_spec, context, text) => {
    context.emit({ type: "text", text: `I have paused here. Prompt: ${text}` });
  }),
]);
