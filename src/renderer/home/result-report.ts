export interface Report {
  pr?: { number?: number; url?: string };
  branch?: string;
  commits?: number;
  ci?: string;
  tests: { label: string; value: number }[];
  shipped: string[];
  calls: { title: string; text: string }[];
  review?: string;
  fixes?: number;
  /** The text no section consumed, shown as markdown when nothing else parsed. */
  rest: string;
}

type Key = "shipped" | "calls" | "review" | "checks" | "other";
const KEYS: [string, Key][] = [
  ["what ship", "shipped"],
  ["needs your call", "calls"],
  ["review", "review"],
  ["checks", "checks"],
];
const HEADING = /^(?:#{1,6}\s+(.+?)|\*\*(.+?)\*\*(?:\s*\(.*\))?:?)\s*$/;
const ITEM = /^(?:[-*+]|\d+[.)])\s+(.*)$/;
const PR_URL = /https:\/\/[^\s<>)\]]+\/(?:pulls?|merge_requests)\/(\d+)/;
const strip = (s: string) => s.replace(/[*`_]/g, "");

/** Top-level list items of a section; nested bullets join the item with "; ". */
function items(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const m = ITEM.exec(line.trim());
    if (!m) continue;
    const nested = /^\s/.test(line) && out.length > 0;
    if (nested) out[out.length - 1] += `; ${m[1]}`;
    else out.push(m[1] as string);
  }
  return out;
}

/** Never throws; an unknown shape comes back as `{ rest: text }`. */
export function parseReport(text: string): Report {
  const report: Report = { tests: [], shipped: [], calls: [], rest: text };
  const sections: { key: Key; lines: string[] }[] = [{ key: "other", lines: [] }];
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const name = fence ? undefined : HEADING.exec(line.trim());
    if (name) {
      const heading = strip(name[1] ?? name[2] ?? "")
        .trim()
        .toLowerCase();
      sections.push({ key: KEYS.find(([p]) => heading.startsWith(p))?.[1] ?? "other", lines: [] });
    } else (sections[sections.length - 1] as { lines: string[] }).lines.push(line);
  }

  const url = PR_URL.exec(text);
  const number = url?.[1] ?? /(?:pull request|PR) #(\d+)/i.exec(text)?.[1];
  if (url || number) {
    report.pr = {};
    if (number) report.pr.number = Number(number);
    if (url) report.pr.url = url[0].replace(/[.,;:]+$/, "");
  }
  const branch = /[Bb]ranch `([^`]+)`/.exec(text)?.[1];
  if (branch) report.branch = branch;
  const commits = /(\d+) commits?/.exec(text)?.[1];
  if (commits) report.commits = Number(commits);
  if (/\bno CI\b|CI (?:unknown|none)/i.test(text)) report.ci = "none";
  const fixes = /(\d+) (?:\w+ )?fix(?:es)?\b/.exec(
    sections.find((s) => s.key === "review")?.lines.join(" ") ?? "",
  )?.[1];
  if (fixes) report.fixes = Number(fixes);

  for (const m of text.matchAll(/`([^`]+)`\s*\((\d+) pass(?:ed)?\)/g)) {
    const cmd = m[1] as string;
    const label = /test:desktop/.test(cmd)
      ? "desktop tests"
      : /\btest\b/.test(cmd)
        ? "unit tests"
        : strip(cmd);
    report.tests.push({ label, value: Number(m[2]) });
  }

  const consumed = new Set<Key>();
  for (const s of sections) {
    const list = items(s.lines);
    if (s.key === "shipped" && list.length) report.shipped = list;
    else if (s.key === "calls" && list.length) {
      report.calls = list.map((item) => {
        const m = /^\*\*(.+?)\*\*\s*/.exec(item);
        return m
          ? {
              title: (m[1] as string).replace(/:$/, "").trim(),
              text: item.slice(m[0].length).replace(/^:\s*/, ""),
            }
          : { title: "", text: item };
      });
    } else if (s.key === "review") {
      const para = s.lines.join(" ").trim();
      if (list.length) report.review = list.join("; ");
      else if (para) report.review = para;
    } else continue;
    consumed.add(s.key);
  }
  const rest = sections
    .filter((s) => s.key === "other" || !consumed.has(s.key))
    .flatMap((s) => s.lines)
    .join("\n")
    .trim();
  if (consumed.size) report.rest = rest;
  return report;
}
