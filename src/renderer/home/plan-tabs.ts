import type { ListItem, Root, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

/** Legacy tab splitter, used by CardBody until the plan card moves to planSections; then delete it. */
export type LegacyTabId = "plan" | "phases" | "criteria" | "tests";
export interface PlanTab {
  id: LegacyTabId;
  label: string;
  body: string;
}

const ORDER: [LegacyTabId, string][] = [
  ["plan", "Plan"],
  ["phases", "Phases"],
  ["criteria", "Criteria"],
  ["tests", "Tests"],
];

/** A heading is `#… text` or a whole bold line, optionally ending in a colon. */
function headingOf(line: string): { id: LegacyTabId; level: number } | undefined {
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
  const bodies: Record<LegacyTabId, string[]> = { plan: [], phases: [], criteria: [], tests: [] };
  let current: LegacyTabId = "plan";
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

export type PlanTabId = "overview" | "phases" | "criteria" | "tests" | "decisions";
type Key =
  | "problem"
  | "solution"
  | "probes"
  | "limits"
  | "record"
  | "phases"
  | "criteria"
  | "tests"
  | "decisions"
  | "other";

export interface PlanSections {
  tabs: { id: PlanTabId; label: string; count?: number }[];
  tier?: "S" | "M" | "L";
  stats: { label: string; value: number }[];
  files: { folder: string; files: string[] }[];
  overview: {
    problem?: string;
    solution: { title?: string; text: string }[];
    probes?: string;
    limits?: string;
    record?: string;
    rest: string;
  };
  phases: { title: string; text: string; files: string[] }[];
  phasesRaw?: string;
  criteria: string[];
  manual: string[];
  criteriaRaw?: string;
  tests: { header: string[]; rows: string[][] } | undefined;
  testsRaw?: string;
  decisions: { text: string; rejected: string[] }[];
  decisionsRaw?: string;
  /** Every input line, grouped by section, headings included; for coverage checks and raw fallbacks. */
  sections: { key: Key; text: string }[];
}

const KEYS: [string, Key][] = [
  ["problem", "problem"],
  ["solution", "solution"],
  ["probe", "probes"],
  ["known limit", "limits"],
  ["record", "record"],
  ["phase", "phases"],
  ["acceptance criteria", "criteria"],
  ["test", "tests"],
  ["decision", "decisions"],
  ["dialectical", "decisions"],
];
const keyOf = (line: string): { key: Key; level: number } | undefined => {
  const hash = /^(#{1,6})\s+(.*)$/.exec(line);
  const heading = hash?.[2] ?? /^\*\*(.+?)\*\*:?$/.exec(line.trim())?.[1];
  if (heading === undefined) return undefined;
  const name = heading
    .replace(/[#*:\s]+/g, " ")
    .trim()
    .toLowerCase();
  return {
    key: KEYS.find(([prefix]) => name.startsWith(prefix))?.[1] ?? "other",
    level: hash ? hash[1].length : NaN,
  };
};

interface Split {
  key: Key;
  lines: string[];
  heading: boolean;
}
/** Same heading rules as planTabs: fenced code is never a heading, a deeper heading stays in a named section. */
function split(text: string): Split[] {
  const out: Split[] = [{ key: "other", lines: [], heading: false }];
  let level = 0;
  let fence = false;
  for (const line of text.split("\n")) {
    const now = out[out.length - 1] as Split;
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence) {
      const head = keyOf(line);
      if (head && !(now.key !== "other" && head.level > level)) {
        out.push({ key: head.key, lines: [line], heading: true });
        level = head.level;
        continue;
      }
    }
    now.lines.push(line);
  }
  return out;
}

const EXT = "tsx?|jsx?|mjs|cjs|json|css|html|md|ya?ml|toml|rs|py|go|sh|swift|kt|java|sql|lock";
const FILE = new RegExp(`^[\\w.@~-][\\w./@~-]*\\.(?:${EXT})$`);
const CODE_SPAN = /`([^`\s]+)`/g;
const BARE = new RegExp(`(?<![\\w/.\`-])((?:[\\w.-]+/)*[\\w.-]+\\.(?:${EXT})):\\d+`, "g");

function filesIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(CODE_SPAN)) {
    const path = (m[1] as string).replace(/:\d+(?:-\d+)?$/, "");
    if (FILE.test(path)) found.add(path);
  }
  for (const m of text.matchAll(BARE)) found.add(m[1] as string);
  return [...found];
}

function groupFiles(all: string[]): PlanSections["files"] {
  const groups = new Map<string, string[]>();
  for (const file of all.slice(0, 24)) {
    const folder = file.includes("/") ? (file.split("/")[0] as string) : "other";
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups].map(([folder, files]) => ({ folder, files }));
}

const parse = (text: string): Root =>
  fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
const slice = (src: string, node: { position?: RootContent["position"] }) =>
  node.position ? src.slice(node.position.start.offset, node.position.end.offset) : "";

/** An item's source without its marker, continuation lines dedented to the item's content column. */
function itemText(src: string, item: ListItem): string {
  const raw = slice(src, item);
  const first = item.children[0]?.position;
  const indent = first ? first.start.column - (item.position?.start.column ?? 1) : 2;
  const [head = "", ...rest] = raw.split("\n");
  const lines = [
    head.replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, ""),
    ...rest.map((l) => l.replace(new RegExp(`^ {0,${indent}}`), "")),
  ];
  return lines.join("\n").trim();
}

const itemsOf = (src: string, tree: Root): string[] =>
  tree.children.flatMap((n) => (n.type === "list" ? n.children.map((i) => itemText(src, i)) : []));

/** A leading `**Bold.**` or `**Bold:**` is the title; without one the title is empty. */
function lead(text: string): { title?: string; text: string } {
  const m = /^\*\*(.+?)[.:]?\*\*[.:]?\s*/.exec(text);
  return m ? { title: m[1], text: text.slice(m[0].length).trim() } : { text };
}

function phasesOf(body: string): PlanSections["phases"] {
  const lines = body.split("\n");
  let fence = false;
  const heads: { at: number; level: number }[] = [];
  lines.forEach((line, at) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence) {
      const m = /^(#{1,6})\s+\S/.exec(line);
      if (m) heads.push({ at, level: (m[1] as string).length });
    }
  });
  if (heads.length) {
    const level = Math.min(...heads.map((h) => h.level));
    const cuts = heads.filter((h) => h.level === level).map((h) => h.at);
    return cuts.map((at, i) => {
      const chunk = lines.slice(at, cuts[i + 1] ?? lines.length).join("\n");
      const title = (lines[at] as string)
        .replace(/^#+\s+/, "")
        .replace(/\*\*/g, "")
        .trim();
      return {
        title,
        text: lines
          .slice(at + 1, cuts[i + 1] ?? lines.length)
          .join("\n")
          .trim(),
        files: filesIn(chunk),
      };
    });
  }
  return itemsOf(body, parse(body)).map((item) => {
    const { title, text } = lead(item);
    const sentence = /^(.+?[.!?])(?:\s|$)/s.exec(text)?.[1] ?? text.split("\n")[0] ?? "";
    return title === undefined
      ? { title: sentence, text: text.slice(sentence.length).trim(), files: filesIn(item) }
      : { title, text, files: filesIn(item) };
  });
}

function decisionsOf(body: string): PlanSections["decisions"] {
  return itemsOf(body, parse(body)).map((item) => {
    const text: string[] = [];
    const rejected: string[] = [];
    let into: string[] = text;
    for (const line of item.split("\n")) {
      const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
      const plain = (bullet?.[1] ?? line).trim();
      const m = /^(?:\*\*)?rejected\b(?:\*\*)?[.:]?(?:\*\*)?\s*(.*)$/i.exec(plain);
      if (m) {
        rejected.push(m[1] as string);
        into = rejected;
      } else if (bullet) into = text;
      if (!m) {
        if (into === rejected && !bullet) rejected[rejected.length - 1] += ` ${plain}`;
        else if (into === text) text.push(line);
      }
    }
    return { text: text.join("\n").trim(), rejected };
  });
}

function criteriaOf(body: string): { criteria: string[]; manual: string[] } {
  const tree = parse(body);
  const criteria: string[] = [];
  const manual: string[] = [];
  // A bare "Manual:" line right under the list is lazily absorbed into its last item.
  const take = (raw: string) => {
    const text = raw.replace(/\n\s*(?:\*\*)?manual:(?:\*\*)?\s*$/i, "");
    const m = /^(?:\*\*)?manual:(?:\*\*)?\s*(.*)$/is.exec(text);
    if (!m) criteria.push(text);
    else if (m[1]) manual.push(m[1]);
  };
  for (const node of tree.children) {
    if (node.type === "list") for (const item of node.children) take(itemText(body, item));
    else if (node.type === "paragraph")
      for (const line of slice(body, node).split("\n")) {
        const m = /^(?:\*\*)?manual:(?:\*\*)?\s*(.*)$/i.exec(line.trim());
        if (m?.[1]) manual.push(m[1]);
      }
  }
  return { criteria, manual };
}

function testsOf(body: string): PlanSections["tests"] {
  const tree = parse(body);
  const table = tree.children.find((n): n is Table => n.type === "table");
  if (table) {
    const [head, ...rows] = table.children.map((r) =>
      r.children.map((c) =>
        slice(body, c)
          .replace(/^\s*\|\s*|\s*\|\s*$/g, "")
          .trim(),
      ),
    );
    return head && rows.length ? { header: head, rows } : undefined;
  }
  const items = itemsOf(body, tree);
  return items.length ? { header: ["Case"], rows: items.map((i) => [i]) } : undefined;
}

const LABELS: Record<PlanTabId, string> = {
  overview: "Overview",
  phases: "Phases",
  criteria: "Criteria",
  tests: "Tests",
  decisions: "Decisions",
};

/** Parses a forge plan into the sections the plan card draws; whatever won't parse comes back as `*Raw` markdown. */
export function planSections(text: string): PlanSections {
  const sections = split(text);
  const seen = new Set<Key>();
  const bodies = new Map<Key, string>();
  for (const sec of sections) {
    // The first section of a key drops its heading line; later ones keep theirs (they may be sub-headings).
    const lines = !seen.has(sec.key) && sec.heading ? sec.lines.slice(1) : sec.lines;
    seen.add(sec.key);
    bodies.set(
      sec.key,
      [bodies.get(sec.key), lines.join("\n")].filter((s) => s !== undefined).join("\n"),
    );
  }
  const body = (key: Key) => bodies.get(key)?.trim() || undefined;

  const solutionBody = body("solution");
  const solutionItems = solutionBody ? itemsOf(solutionBody, parse(solutionBody)) : [];
  const solution = solutionBody
    ? solutionItems.length
      ? solutionItems.map(lead)
      : [{ text: solutionBody }]
    : [];

  const phasesBody = body("phases");
  const phases = phasesBody ? phasesOf(phasesBody) : [];
  const criteriaBody = body("criteria");
  const { criteria, manual } = criteriaBody
    ? criteriaOf(criteriaBody)
    : { criteria: [], manual: [] };
  const testsBody = body("tests");
  const tests = testsBody ? testsOf(testsBody) : undefined;
  const decisionsBody = body("decisions");
  const decisions = decisionsBody ? decisionsOf(decisionsBody) : [];

  const rest = [...bodies]
    .filter(([k]) => k === "other")
    .map(([, v]) => v.trim())
    .filter(Boolean)
    .join("\n");
  const all = filesIn(text);
  const probes = body("probes");
  const stats = [
    { label: "phases", value: phases.length },
    { label: "criteria", value: criteria.length + manual.length },
    { label: "tests", value: tests?.rows.length ?? 0 },
    { label: "files", value: all.length },
    { label: "probes", value: probes && !/^(none|no probes)\.?$/i.test(probes) ? 1 : 0 },
  ].filter((s) => s.value > 0);
  const counts: Record<PlanTabId, number> = {
    overview: 0,
    phases: phases.length,
    criteria: criteria.length + manual.length,
    tests: tests?.rows.length ?? 0,
    decisions: decisions.length,
  };
  const present: Record<PlanTabId, boolean> = {
    overview: true,
    phases: !!phasesBody,
    criteria: !!criteriaBody,
    tests: !!testsBody,
    decisions: !!decisionsBody,
  };
  const grouped = new Map<Key, string[]>();
  for (const sec of sections)
    grouped.set(sec.key, [...(grouped.get(sec.key) ?? []), sec.lines.join("\n")]);
  return {
    tabs: (Object.keys(LABELS) as PlanTabId[])
      .filter((id) => present[id])
      .map((id) => ({ id, label: LABELS[id], ...(counts[id] ? { count: counts[id] } : {}) })),
    tier: /\bTier\s+([SML])\b/.exec(text)?.[1] as PlanSections["tier"],
    stats,
    files: groupFiles(all),
    overview: {
      problem: body("problem"),
      solution,
      probes,
      limits: body("limits"),
      record: body("record"),
      rest,
    },
    phases,
    phasesRaw: phasesBody && !phases.length ? phasesBody : undefined,
    criteria,
    manual,
    criteriaRaw: criteriaBody && !criteria.length && !manual.length ? criteriaBody : undefined,
    tests,
    testsRaw: testsBody && !tests ? testsBody : undefined,
    decisions,
    decisionsRaw: decisionsBody && !decisions.length ? decisionsBody : undefined,
    sections: [...grouped].map(([key, parts]) => ({ key, text: parts.join("\n") })),
  };
}
