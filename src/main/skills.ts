import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { SessionError } from "./session/manager";

// The tier and loop aren't known until after planning. Include the helpers for
// every tier, including skills which deliberately have no public slash command.
export const workflowResources = {
  forge: ["record-preamble.md"],
  "approve-plan": [],
  "ship-plan": [],
  "pick-tier": ["CONFIG.md", "tier.mjs"],
  "micro-loop": ["task-loop-rules.md"],
  "simple-loop": ["task-loop-rules.md"],
  "phased-loop": ["task-loop-rules.md", "ORCHESTRATED.md"],
  "context-pack": [],
  interrogate: [
    "references/reviewer-prompt.md",
    "references/rubric.md",
    "references/code-quality-review.md",
    "references/lead-judgment.md",
  ],
  "check-impact": [],
  falsify: [],
  deslop: [],
  "gap-analysis": [],
  "taste-test": [],
  "make-fixture": ["CONTRACT.md"],
} as const;

export async function resolveSkillRoots(directory: string) {
  const roots: string[] = [];
  // One at a time, so the error always names the first broken skill in this order.
  for (const [name, files] of Object.entries(workflowResources)) {
    const root = join(directory, name);
    for (const resource of ["SKILL.md", ...files]) {
      let path = root;
      for (const segment of resource.split("/")) {
        if (!(await lstat(path).catch(() => undefined))?.isDirectory())
          throw new SessionError(`Check the ${name} skill directory and refresh connections.`);
        path = join(path, segment);
      }
      const file = await lstat(path).catch(() => undefined);
      if (!file?.isFile() || !file.size)
        throw new SessionError(`Restore ${name}/${resource} and refresh connections.`);
    }
    roots.push(root);
  }
  return roots;
}

export function resolveCommands(names: readonly string[]) {
  function command(name: string) {
    const matches = names.filter((candidate) => candidate.endsWith(`:${name}`));
    if (matches.length !== 1 || !/^[\w-]+:[\w-]+$/.test(matches[0]))
      throw new SessionError(`Check the ${name} workflow command and refresh connections.`);
    return matches[0];
  }
  const commands = {
    forge: command("forge"),
    approvePlan: command("approve-plan"),
    shipPlan: command("ship-plan"),
  };
  const namespaces = new Set(Object.values(commands).map((c) => c.split(":")[0]));
  if (namespaces.size !== 1) throw new SessionError("Select a single workflow plugin.");
  return commands;
}

export interface Workflow {
  skillRoots: readonly string[];
  commands: ReturnType<typeof resolveCommands>;
}
