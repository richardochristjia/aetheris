export type PlanTabId = "plan" | "phases" | "criteria" | "tests";
export interface PlanTab {
  id: PlanTabId;
  label: string;
  body: string;
}

const ORDER: [PlanTabId, string][] = [
  ["plan", "Plan"],
  ["phases", "Phases"],
  ["criteria", "Criteria"],
  ["tests", "Tests"],
];

/** A heading is `#… text` or a whole bold line, optionally ending in a colon. */
function tabFor(line: string): PlanTabId | undefined {
  const heading = /^#{1,6}\s+(.*)$/.exec(line)?.[1] ?? /^\*\*(.+?)\*\*:?$/.exec(line.trim())?.[1];
  if (heading === undefined) return undefined;
  const name = heading
    .replace(/[#*:\s]+/g, " ")
    .trim()
    .toLowerCase();
  if (name.startsWith("phase")) return "phases";
  if (name.startsWith("acceptance criteria")) return "criteria";
  if (name.startsWith("test")) return "tests";
  return "plan";
}

/** Splits plan markdown into tabs; a heading starts its section, other text follows the last one. */
export function planTabs(text: string): PlanTab[] {
  const bodies: Record<PlanTabId, string[]> = { plan: [], phases: [], criteria: [], tests: [] };
  let current: PlanTabId = "plan";
  for (const line of text.split("\n")) {
    current = tabFor(line) ?? current;
    bodies[current].push(line);
  }
  return ORDER.flatMap(([id, label]) => {
    const body = bodies[id].join("\n").trim();
    return body ? [{ id, label, body }] : [];
  });
}
