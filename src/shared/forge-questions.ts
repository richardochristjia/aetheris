import type { Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

export const parse = (text: string): Root =>
  fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

export interface ParsedOption {
  letter: string;
  label: string;
  what?: string;
  why?: string;
  impl?: string;
  recommended: boolean;
}
export interface ParsedQuestion {
  n: number;
  title: string;
  body?: string;
  options: ParsedOption[];
  recommendation?: string;
}
export interface ParsedQuestions {
  intro: string;
  questions: ParsedQuestion[];
  outro: string;
}

// "A. x", "A) x", "A: x" or "A — x"; the dash needs spaces so "A-list" stays prose.
const OPTION = /^\s*(?:[-*]\s+)?(\*\*)?([A-H])(?:[.):]|\s+[—–-])\s+(.*)$/;
const RECOMMEND = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:Recommend(?:ed|s|ation)?\b|Why\s+[A-H]\b)/i;
const MARKER = /(?:\*\*)?\b(What|Why|Implications?|Trade-?offs?)\s*:(?:\*\*)?\s*/gi;
const TAG = /\s*\(recommended\)\.?/i;
// "(recommended unless the backend specifies one)": flag it, keep the condition.
const TAG_IF = /\(recommended\s+([^)]+)\)/i;

const clean = (s: string) =>
  s
    .replace(/\*\*/g, "")
    .replace(/^[\s.:]+|[\s.:]+$/g, "")
    .trim();

function parseOption(letter: string, bold: boolean, first: string, rest: string[]): ParsedOption {
  let label: string;
  let remainder: string;
  let s = first;
  const close = bold ? s.indexOf("**") : -1;
  if (bold && close > 0) {
    label = s.slice(0, close);
    remainder = s.slice(close + 2);
  } else {
    if (bold && close === 0) s = s.slice(2);
    const cut = /\s[—–-]\s|[:.]\s/.exec(s);
    label = cut ? s.slice(0, cut.index) : s;
    remainder = cut ? s.slice(cut.index + cut[0].length) : "";
  }
  const tagged = (t: string) => TAG.test(t);
  const lead = remainder.match(/^\s*\(recommended\)\.?/i);
  const recommended = tagged(label) || TAG_IF.test(label) || lead !== null;
  label = clean(label.replace(TAG, "").replace(TAG_IF, "($1)"));
  if (lead) remainder = remainder.slice(lead[0].length);
  const text = [remainder, ...rest.map((l) => l.replace(/^\s*[-*]\s+/, ""))]
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const option: ParsedOption = { letter, label, recommended };
  const marks = [...text.matchAll(MARKER)];
  const pre = clean(marks.length ? text.slice(0, marks[0]?.index) : text);
  if (pre) option.what = pre;
  marks.forEach((m, i) => {
    const value = clean(text.slice(m.index + m[0].length, marks[i + 1]?.index));
    if (!value) return;
    const key = m[1]?.toLowerCase() ?? "";
    if (key === "what") option.what = value;
    else if (key === "why") option.why = value;
    else option.impl = value;
  });
  return option;
}

function applyRecommendation(q: ParsedQuestion, rec: string[]) {
  if (!rec.length) return;
  const text = rec.join(" ").replace(/\s+/g, " ").trim();
  const colon = text.indexOf(":");
  const reason = clean(colon >= 0 ? text.slice(colon + 1) : text.replace(/^[-*]\s+/, ""));
  if (reason) q.recommendation = reason;
  const named =
    /Recommend(?:ed|s|ation)?\s*:?\s*(?:option\s*)?\**([A-H])\b/i.exec(text) ??
    /\b([A-H])\s+is\s+recommended/i.exec(text) ??
    /^\W*(?:\*\*)?Why\s+([A-H])\b/i.exec(text);
  const hit = q.options.find((o) => o.letter === named?.[1]?.toUpperCase());
  if (hit && !q.options.some((o) => o.recommended)) hit.recommended = true;
}

function parseQuestion(n: number, source: string): ParsedQuestion {
  const lines = source.split("\n");
  lines[0] = (lines[0] ?? "").replace(/^\s*\d+[.)]\s*/, "");
  // "**Question?** context…" on one line: the bold part is the title, the rest is body.
  const lead = /^\*\*(.+?)\*\*\s*(.*)$/.exec(lines[0] ?? "");
  const q: ParsedQuestion = { n, title: clean(lead?.[1] ?? lines[0] ?? ""), options: [] };
  const body: string[] = lead?.[2] ? [lead[2].trim()] : [];
  const rec: string[] = [];
  let cur: { letter: string; bold: boolean; first: string; rest: string[] } | undefined;
  const flush = () => {
    if (cur) q.options.push(parseOption(cur.letter, cur.bold, cur.first, cur.rest));
    cur = undefined;
  };
  for (const line of lines.slice(1)) {
    const opt = OPTION.exec(line);
    if (RECOMMEND.test(line)) {
      flush();
      rec.push(line);
    } else if (opt) {
      flush();
      cur = { letter: opt[2] ?? "", bold: Boolean(opt[1]), first: opt[3] ?? "", rest: [] };
    } else if (cur) cur.rest.push(line);
    else if (rec.length) rec.push(line);
    else body.push(line.trim());
  }
  flush();
  const bodyText = body.join("\n").trim();
  if (bodyText) q.body = bodyText;
  applyRecommendation(q, rec);
  return q;
}

/** Reads a worker's text as numbered questions with lettered options, or undefined when unsure. */
export function parseForgeQuestions(text: string): ParsedQuestions | undefined {
  const tree = parse(text);
  const list = tree.children.find((n) => n.type === "list" && n.ordered);
  if (list?.type !== "list" || !list.position) return undefined;
  const start = list.start ?? 1;
  const questions = list.children.map((item, i) =>
    parseQuestion(start + i, text.slice(item.position?.start.offset, item.position?.end.offset)),
  );
  if (questions.some((q) => q.options.length === 1)) return undefined;
  if (!questions.some((q) => q.options.length >= 2)) return undefined;
  // A numbered line after the list is a question we didn't parse; sending a partial reply is worse than no flow.
  if (/^\s*\d+[.)]\s/m.test(text.slice(list.position.end.offset))) return undefined;
  // Forge may put its "Why B: ..." lines after the list, one per question in order.
  const outro: string[] = [];
  const pending = questions.filter((q) => q.options.length);
  for (const line of text.slice(list.position.end.offset).split("\n")) {
    const target = pending.find((q) => !q.recommendation);
    if (target && /^\s*(?:\*\*)?Why\s+[A-H]\b/i.test(line)) applyRecommendation(target, [line]);
    else outro.push(line);
  }
  return {
    intro: text.slice(0, list.position.start.offset).trim(),
    questions,
    outro: outro.join("\n").trim(),
  };
}

/** One labelled line per answered question, so the worker never has to guess a letter. */
export function replyText(
  questions: ParsedQuestion[],
  answers: Array<{ letter?: string; text?: string }>,
): string {
  return questions
    .map((q, i) => {
      const a = answers[i];
      const label = q.options.find((o) => o.letter === a?.letter)?.label;
      const pick = a?.letter ? `${a.letter} — ${label ?? ""}`.trim() : "";
      const free = a?.text?.trim() ?? "";
      const body = pick && free ? `${pick}. ${free}` : pick || free;
      return body ? `${q.n}. ${body}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** The review chip: `1A · 2B · 3 ✎`, where ✎ marks a question answered by free text alone. */
export function shortForm(
  questions: ParsedQuestion[],
  answers: Array<{ letter?: string; text?: string }>,
): string {
  return questions
    .map((q, i) => {
      const a = answers[i];
      if (a?.letter) return `${q.n}${a.letter}`;
      return a?.text?.trim() ? `${q.n} ✎` : "";
    })
    .filter(Boolean)
    .join(" · ");
}
