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
  if (spec.generation > 1) {
    context.emit({ type: "text", text: `New reply received: ${text}` });
  } else if (text.startsWith(`/${commands.forge} `)) {
    if (text.includes("[pr]")) pull.add(spec.taskId);
    context.emit({
      type: "text",
      text: "Should the notes retain their dates?",
    });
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
      text: `## Problem\nUnclear notes\n## Solution\nEdit notes\n## Acceptance criteria\nDates retained\nPrompt: ${text}`,
    });
  }
};

runWorker(process.argv[2], [
  offlineAdapter("pi"),
  offlineAdapter("claude", forge),
  offlineAdapter("antigravity", async (_spec, context, text) => {
    context.emit({ type: "text", text: `I have paused here. Prompt: ${text}` });
  }),
]);
