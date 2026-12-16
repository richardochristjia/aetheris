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
function headingOf(line: string): { id: PlanTabId; level: number } | undefined {
  const hash = /^(#{1,6})\s+(.*)$/.exec(line);
  const heading = hash?.[2] ?? /^\*\*(.+?)\*\*:?$/.exec(line.trim())?.[1];
  if (heading === undefined) return undefined;
  const name = heading
    .replace(/[#*:\s]+/g, " ")
    .trim()
    .toLowerCase();
  // NaN for a bold line: it never nests, and nothing nests under it.
  const level = hash ? hash[1].length : NaN;
  if (name.startsWith("phase")) return { id: "phases", level };
  if (name.startsWith("acceptance criteria")) return { id: "criteria", level };
  if (name.startsWith("test")) return { id: "tests", level };
  return { id: "plan", level };
}

/**
 * Splits plan markdown into tabs; a heading starts its section, other text follows the last one.
 * Fenced code is never a heading, and a deeper heading stays in the tab its section started.
 */
export function planTabs(text: string): PlanTab[] {
  const bodies: Record<PlanTabId, string[]> = { plan: [], phases: [], criteria: [], tests: [] };
  let current: PlanTabId = "plan";
  let level = 0;
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence) {
      const heading = headingOf(line);
      if (heading && !(current !== "plan" && heading.level > level)) {
        current = heading.id;
        level = heading.level;
      }
    }
    bodies[current].push(line);
  }
  return ORDER.flatMap(([id, label]) => {
    const body = bodies[id].join("\n").trim();
    return body ? [{ id, label, body }] : [];
  });
}
