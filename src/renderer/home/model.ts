// DOM-free logic behind the Home screen: ring layout, orbit maths, labels, task groups and the
// activity feed. No React, no CSS, no DOM, so node tests import it directly.
import {
  type Crew,
  crewNames,
  type HomeBriefing,
  type HomeAsk,
  type FindingsSource,
  type NewTask,
  taskBriefLimit,
  isRunning,
  type Repository,
  type TaskDiff,
  type TaskSummary,
  workerModelSetting,
} from "../../shared/contracts";
import {
  cardRef,
  type Connection,
  type ModelOption,
  type Offer,
  type Selection,
} from "../../shared/session";
import { modelKey } from "./panels";
import {
  attention,
  endCard,
  hasStoredAnswer,
  openFor,
  overlapFiles,
  staleStartNote,
  stateWord,
  waitsOnUser,
} from "../task-labels";

export const DEG = Math.PI / 180;

// ---- Orbit scene -----------------------------------------------------------------------------

export const SCENE = { width: 760, height: 520, cx: 380, cy: 258 } as const;
// Reduced motion paints one settled frame at this time on the orbit clock.
export const SETTLED_T = 2.6;
export const MAX_LABELED_CREW = 12;

export interface RingSpec {
  id: "outer" | "inner";
  tilt: number;
  orient: number;
  /** Radians per second at full speed. */
  speed: number;
  phase: number;
  rMin: number;
  rMax: number;
  cap: number;
  /** Which side of the ring carries the repository tag. */
  tag: "left" | "right";
}

export const RING_SPECS: Record<RingSpec["id"], RingSpec> = {
  outer: {
    id: "outer",
    tilt: 64 * DEG,
    orient: -12 * DEG,
    speed: 9 * DEG,
    phase: 0,
    rMin: 230,
    rMax: 320,
    cap: 8,
    tag: "left",
  },
  inner: {
    id: "inner",
    tilt: 52 * DEG,
    orient: 24 * DEG,
    speed: -16 * DEG,
    phase: 0.5,
    rMin: 140,
    rMax: 190,
    cap: 6,
    tag: "right",
  },
};

export interface LayoutCrew {
  id: string;
  repository: string;
  /** Falling home: still drawn, but not counted when ranking or sizing rings. */
  leaving?: boolean;
}

export interface Ring extends RingSpec {
  repositories: string[];
  /** Every crewmate on the ring, falling ones included. */
  members: string[];
  /** Members that are not falling home; they share the ring evenly. */
  active: string[];
}

export interface RingLayout {
  rings: Ring[];
  /** Repositories by live-crew count (descending), ties by first appearance. */
  ranked: string[];
}

export function rankRepositories(crew: readonly LayoutCrew[]): string[] {
  const live = new Map<string, number>();
  for (const member of crew) {
    live.set(member.repository, (live.get(member.repository) ?? 0) + (member.leaving ? 0 : 1));
  }
  // Map keeps insertion order and Array.sort is stable, so ties keep first appearance.
  return [...live.keys()].sort((a, b) => (live.get(b) ?? 0) - (live.get(a) ?? 0));
}

/** Rank 0 takes the outer ring, rank 1 the inner, the rest join whichever has fewer members. */
export function layoutRings(crew: readonly LayoutCrew[]): RingLayout {
  const ranked = rankRepositories(crew);
  const outer: Ring = { ...RING_SPECS.outer, repositories: [], members: [], active: [] };
  const inner: Ring = { ...RING_SPECS.inner, repositories: [], members: [], active: [] };
  const count = (ring: Ring) => crew.filter((c) => ring.repositories.includes(c.repository)).length;
  ranked.forEach((repository, rank) => {
    const ring =
      rank === 0 ? outer : rank === 1 ? inner : count(inner) < count(outer) ? inner : outer;
    ring.repositories.push(repository);
  });
  const rings = [outer, inner].filter((ring) => ring.repositories.length > 0);
  for (const ring of rings) {
    for (const c of crew) {
      if (!ring.repositories.includes(c.repository)) continue;
      ring.members.push(c.id);
      if (!c.leaving) ring.active.push(c.id);
    }
  }
  return { rings, ranked };
}

export function ringRadius(ring: Pick<RingSpec, "rMin" | "rMax" | "cap">, active: number) {
  const n = Math.max(1, active);
  return ring.rMin + (ring.rMax - ring.rMin) * Math.min(1, (n - 1) / Math.max(1, ring.cap - 1));
}

/** One exponential-ish step toward a target; `rate` is per second, dt in seconds. */
export function spring(current: number, target: number, dt: number, rate = 3.2) {
  return current + (target - current) * Math.min(1, dt * rate);
}

export function wrapAngle(angle: number) {
  const turn = 2 * Math.PI;
  return angle - turn * Math.round(angle / turn);
}

/** Even spacing: member i of n wants offset 2*pi*i/n. */
export function wantedOffset(index: number, count: number) {
  return (2 * Math.PI * index) / Math.max(1, count);
}

export function place(
  ring: Pick<RingSpec, "tilt" | "orient">,
  r: number,
  angle: number,
  cx: number = SCENE.cx,
  cy: number = SCENE.cy,
) {
  const px = r * Math.cos(angle);
  const py = r * Math.sin(angle);
  const yy = py * Math.cos(ring.tilt);
  const z = py * Math.sin(ring.tilt);
  const co = Math.cos(ring.orient);
  const so = Math.sin(ring.orient);
  return { x: cx + px * co - yy * so, y: cy + px * so + yy * co, z };
}

export function depth(z: number, r: number) {
  const norm = z / r;
  return {
    scale: 1 + 0.12 * norm,
    alpha: 0.62 + 0.38 * ((norm + 1) / 2),
    zIndex: 1000 + Math.round(z),
  };
}

/** 0 while a crewmate is hovered, 0.3 while the pointer is in the stage, else 1. */
export function nextSpeed(
  speed: number,
  input: { hovered: boolean; inStage: boolean },
  dt: number,
) {
  return spring(speed, input.hovered ? 0 : input.inStage ? 0.3 : 1, dt, 5);
}

const SPAWN_SECONDS = 0.75;
const FALL_SECONDS = 0.7;

export interface Motion {
  /** Fraction of the way from the core to the crewmate's ring position. */
  reach: number;
  scale: number;
  alpha: number;
  done: boolean;
}

/** Arrival: ease-out cubic out of the core. */
export function spawnMotion(age: number): Motion {
  const grow = Math.min(1, Math.max(0, age / SPAWN_SECONDS));
  const reach = 1 - (1 - grow) ** 3;
  return { reach, scale: 0.35 + 0.65 * reach, alpha: Math.min(1, grow * 2), done: grow >= 1 };
}

/** Falling home: ease-in quadratic back into the core; `done` means remove it. */
export function fallMotion(age: number): Motion {
  const k = Math.min(1, Math.max(0, age / FALL_SECONDS));
  return { reach: 1 - k * k, scale: 1 - 0.6 * k * k, alpha: 1 - k, done: k >= 1 };
}

export const SPARK_SECONDS = 0.75;
export interface Point {
  x: number;
  y: number;
}

/** Xenon's spark: a lead dot and two trailing dots along a quadratic Bezier to a crewmate. */
export function sparkDots(from: Point, to: Point, progress: number) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const qx = (from.x + to.x) / 2 - dy * 0.22;
  const qy = (from.y + to.y) / 2 + dx * 0.22 - 30;
  const fade = progress < 0.1 ? progress / 0.1 : progress > 0.85 ? (1 - progress) / 0.15 : 1;
  return [0, 1, 2].map((i) => {
    const u = Math.max(0, Math.min(1, 1 - (1 - progress) ** 2 - i * 0.05));
    return {
      x: (1 - u) ** 2 * from.x + 2 * (1 - u) * u * qx + u * u * to.x,
      y: (1 - u) ** 2 * from.y + 2 * (1 - u) * u * qy + u * u * to.y,
      opacity: fade * (1 - i * 0.3),
    };
  });
}

/**
 * Crewmates that stopped running between two snapshots keep a spot in `leaving` (with their newest
 * summary) while they fall home; one that runs again leaves the map.
 */
export function departures(
  previous: readonly TaskSummary[],
  next: readonly TaskSummary[],
  leaving: ReadonlyMap<string, TaskSummary>,
) {
  const now = new Map(next.map((task) => [task.id, task]));
  const out = new Map(leaving);
  for (const [id, task] of now) {
    if (isRunning(task.state)) out.delete(id);
  }
  for (const task of previous) {
    const current = now.get(task.id);
    if (isRunning(task.state) && !(current && isRunning(current.state))) {
      out.set(task.id, current ?? task);
    }
  }
  return out;
}

/** The scene is one fixed 760x520 box, scaled to the room it has, never below 0.6 or above 1. */
export function sceneScale(width: number, height: number) {
  const fit = Math.min(width / SCENE.width, height / SCENE.height);
  return Math.min(1, Math.max(0.6, Number.isFinite(fit) ? fit : 1));
}

const CARD_WIDTH = 210;
/** The hover card sits right of the glyph and flips left near the scene's right edge. */
export function cardPlacement(x: number, half: number) {
  const flip = x + half + CARD_WIDTH + 12 > SCENE.width;
  return { flip, dx: flip ? -(half + CARD_WIDTH + 10) : half + 10, dy: -half - 8 };
}

// ---- Labels ----------------------------------------------------------------------------------

export type LabelMode = "model" | "key" | "off";

export function keyPrefix(key: string) {
  const dash = key.lastIndexOf("-");
  return dash > 0 ? key.slice(0, dash) : key;
}

/**
 * Text under a crewmate, or null when nothing is drawn. More than 12 live crew hides every label,
 * and a repository ranked 2 or lower (sharing a ring) prefixes its model with the key prefix.
 */
export function crewLabel(input: {
  mode: LabelMode;
  live: number;
  rank: number;
  key: string;
  model: string;
}) {
  if (input.mode === "off" || input.live > MAX_LABELED_CREW) return null;
  if (input.mode === "key") return input.key;
  return input.rank >= 2 ? `${keyPrefix(input.key)} · ${input.model}` : input.model;
}

// ---- Tasks -----------------------------------------------------------------------------------

export const CREW_NAMES: Record<Crew | "xe", string> = { ...crewNames, xe: "Xenon" };

export function briefTitle(brief: string) {
  return (
    brief
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? "New task"
  );
}

export type TaskGroupId = "waiting" | "working" | "aside" | "done";
export interface TaskGroup {
  id: TaskGroupId;
  label: string;
  tasks: TaskSummary[];
}
/** How long an ended task stays under Done. */
export const DONE_MS = 7 * 24 * 60 * 60 * 1000;

export function groupOf(task: TaskSummary): TaskGroupId {
  if (waitsOnUser(task)) return "waiting";
  if (openFor(task)) return "aside";
  return isRunning(task.state) ? "working" : "done";
}

/** Waiting, Working, Set aside (hidden cards), Done (ended in the last seven days). Empty groups are dropped. */
export function groupTasks(tasks: readonly TaskSummary[], now: number): TaskGroup[] {
  const groups: TaskGroup[] = [
    { id: "waiting", label: "Waiting on you", tasks: [] },
    { id: "working", label: "Working", tasks: [] },
    { id: "aside", label: "Set aside", tasks: [] },
    { id: "done", label: "Done", tasks: [] },
  ];
  for (const task of tasks) {
    const id = groupOf(task);
    if (id === "done" && !(task.endedAt !== undefined && now - task.endedAt < DONE_MS)) continue;
    groups.find((g) => g.id === id)?.tasks.push(task);
  }
  return groups.filter((g) => g.tasks.length > 0);
}

export type CrewStatus = "working" | "waiting" | "idle";
const CREW_STATES = {
  waiting: { word: "Waiting on you", status: "waiting" },
  working: { word: "Working", status: "working" },
  aside: { word: "Set aside", status: "idle" },
  done: { word: "Idle", status: "idle" },
} as const satisfies Record<TaskGroupId, { word: string; status: CrewStatus }>;

/** The orbit's state word and Avatar status for a task. */
export function crewState(task: TaskSummary) {
  return CREW_STATES[groupOf(task)];
}

/**
 * Accessible name of a Tasks panel row: its visible words first, then the state the coloured mark
 * alone would hide.
 */
export function rowName(task: TaskSummary) {
  const action = attention(task);
  return [
    `${task.key} ${briefTitle(task.brief)}`,
    CREW_NAMES[task.crew],
    stateWord(task),
    ...(action ? [action] : []),
  ].join(" · ");
}

/** Accessible name of an orbit crewmate: key and crewmate only, never the title. */
export function crewName(task: TaskSummary) {
  return `${task.key}, ${CREW_NAMES[task.crew]}`;
}

// ---- Search ----------------------------------------------------------------------------------

const SEARCH_TASKS = 8;
const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);
const hasAll = (text: string, words: readonly string[]) =>
  words.every((word) => text.toLowerCase().includes(word));

/** Tasks whose key or title hold every word: an exact key first, then the newest. */
export function searchTasks(tasks: readonly TaskSummary[], query: string) {
  const words = wordsOf(query);
  const key = query.trim().toLowerCase();
  const exact = (task: TaskSummary) => Number(task.key.toLowerCase() === key);
  const found = tasks
    .filter((task) => hasAll(`${task.key}\n${briefTitle(task.brief)}`, words))
    .sort((a, b) => exact(b) - exact(a) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
  return { tasks: found.slice(0, SEARCH_TASKS), more: Math.max(0, found.length - SEARCH_TASKS) };
}

/** Settings sections whose name holds every word; an empty query names none. */
export function searchSections<T extends { label: string }>(
  sections: readonly T[],
  query: string,
): T[] {
  const words = wordsOf(query);
  return words.length ? sections.filter((section) => hasAll(section.label, words)) : [];
}

// ---- Activity --------------------------------------------------------------------------------

export const MAX_ACTIVITY = 20;

export interface ActivityLine {
  id: string;
  key: string;
  text: string;
  /** Epoch milliseconds. */
  at: number;
  /** Amber: the line needs the user. */
  waiting: boolean;
  /** Repository name, for focus dimming. */
  repository: string;
  /** Shown in full: cut to one row it would lose what went wrong. */
  wrap?: true;
}

const offerText = {
  plan: "brought a plan",
  question: "has a question",
  permission: "asks for permission",
} as const;
const endText = { completed: "finished", stopped: "stopped", failed: "failed" } as const;

/**
 * Lines for what changed between two snapshots. The first snapshot (`prev` null) is a baseline and
 * emits nothing. Lines never carry worker text: only keys, crewmate names and fixed words.
 */
export function activityFrom(
  prev: readonly TaskSummary[] | null,
  next: readonly TaskSummary[],
  now: number,
): ActivityLine[] {
  if (!prev) return [];
  const before = new Map(prev.map((task) => [task.id, task]));
  const lines: ActivityLine[] = [];
  const add = (task: TaskSummary, event: string, text: string, waiting = false) =>
    lines.push({
      id: `${now}:${task.id}:${event}`,
      key: task.key,
      text: `${CREW_NAMES[task.crew]} ${text}`,
      at: now,
      waiting,
      repository: task.repository,
    });
  for (const task of next) {
    const old = before.get(task.id);
    if (!old) {
      // A running task has no card yet, so its first line says that the fetch failed.
      const stale = staleStartNote(task);
      add(task, "started", stale ? `started. ${stale}` : "started");
      const line = lines.at(-1);
      if (stale && line) line.wrap = true;
      continue;
    }
    const seen = new Set(old.conversation?.offers.map((o) => `${o.id}:${o.revision}`));
    for (const offer of task.conversation?.offers ?? []) {
      const id = `${offer.id}:${offer.revision}`;
      if (!seen.has(id)) add(task, `offer:${id}`, offerText[offer.kind], true);
    }
    const reply = task.conversation?.reply;
    if (
      task.readOnly &&
      reply &&
      task.conversation?.text.trim() &&
      reply.id !== old.conversation?.reply?.id
    )
      add(task, `answered:${reply.id}`, "answered");
    if (
      isRunning(old.state) &&
      (task.state === "completed" || task.state === "stopped" || task.state === "failed")
    ) {
      add(task, task.state, endText[task.state], task.state === "failed");
    }
    if (task.merged && !old.merged) {
      add(task, "merged", "work was merged");
      const line = lines.at(-1);
      if (line) line.text = `${CREW_NAMES[task.crew]}'s work was merged`;
    }
    // Compare cards, not reply ids: the diff arrives after the turn. A card that lost its reply
    // field is the same result, so only a new card or a new reply speaks.
    const [card] = cardsOf(task);
    if (card?.kind === "result") {
      const [was] = cardsOf(old);
      if (was?.kind !== "result" || (card.reply && was.stamp !== card.stamp))
        add(task, `result:${card.stamp}`, "has work ready", true);
    }
    // Both tasks of a pair carry the overlap: only the one whose key sorts first speaks.
    const known = new Set(old.overlaps?.map((o) => o.key));
    for (const overlap of task.overlaps ?? []) {
      if (!known.has(overlap.key) && task.key.localeCompare(overlap.key) < 0)
        add(
          task,
          `overlap:${overlap.key}`,
          `and ${overlap.key} both changed ${overlapFiles(overlap)}`,
        );
    }
  }
  return lines;
}

export function appendActivity(lines: readonly ActivityLine[], added: readonly ActivityLine[]) {
  return [...lines, ...added].slice(-MAX_ACTIVITY);
}

/** Oldest line first (`rank` 0): opacity .15 + .85*t^2 with t = (rank + 1) / count. */
export function activityOpacity(rank: number, count: number) {
  const t = (rank + 1) / Math.max(1, count);
  return 0.15 + 0.85 * t * t;
}

export function clockTime(at: number) {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

// ---- Proposals -------------------------------------------------------------------------------

/** What Xenon drafted. Nothing starts until the user accepts it. */
export type WorkProposal = NonNullable<HomeBriefing["proposal"]> & { mode: TaskSummary["mode"] };
export type Proposal = WorkProposal & { id: number; question: string; hidden?: boolean };

/** Store rotation counts only tasks without a findings origin. */
const CREW_ORDER = ["he", "ne", "ar", "kr", "rn"] as const satisfies readonly Crew[];

/** The crewmate the next started task gets, given how many tasks exist. */
export function nextCrew(taskCount: number): Crew {
  return CREW_ORDER[taskCount % CREW_ORDER.length];
}

/** The key the repository's next task gets. */
export function nextKey(repository: Pick<Repository, "prefix" | "tasks">) {
  return `${repository.prefix}-${repository.tasks + 1}`;
}

/**
 * A proposal can recommend a compatible worker before confirmation. An existing
 * preference is exact and cannot silently switch account, model or workflow.
 */
export function chooseWorker(
  connections: readonly Connection[],
  mode: "ordinary" | "forge",
  preferred?: Selection,
): { option: ModelOption; mode: "ordinary" | "forge" } | undefined {
  const options = connections.flatMap((c) => c.options.filter((o) => o.roles.includes("worker")));
  const option = options.find(
    (o) =>
      (mode === "ordinary" || o.workflow) && (!preferred || modelKey(o) === modelKey(preferred)),
  );
  return option && { option, mode };
}

export type WorkerPreference = Selection | null | "unreadable";

export function parseWorkerPreference(value: unknown): WorkerPreference {
  const parsed = workerModelSetting.safeParse(value);
  return parsed.success ? parsed.data : "unreadable";
}

export async function readWorkerPreference(): Promise<WorkerPreference> {
  try {
    return parseWorkerPreference(await window.aetheris.getSetting("workerModel"));
  } catch {
    return "unreadable";
  }
}

/** Keep saved identities even when blocked, so discovery cannot substitute another account. */
export function initialWorkerSelection(
  connections: readonly Connection[],
  preference: WorkerPreference,
  explicit?: Selection,
  mode: NewTaskDraft["mode"] = "ordinary",
): Selection | undefined {
  return (
    explicit ??
    (preference === null
      ? chooseWorker(connections, mode)?.option
      : preference === "unreadable"
        ? undefined
        : preference)
  );
}

export const unreadableWorkerPreference = "Could not read the default worker. Choose a worker.";
export const unavailableWorkerPreference = "Default worker unavailable. Choose a replacement.";
export const forgeWorkerPreference = "Default worker does not support Forge. Choose a replacement.";

export function forgeUnavailable(connections: readonly Connection[]) {
  return (
    connections.find((c) => c.workflowIssue)?.workflowIssue ?? "No connected worker supports Forge."
  );
}

export function questionTask(
  connections: readonly Connection[],
  selection: HomeAsk["selection"],
  proposal: Pick<NewTask, "repositoryId" | "brief">,
): NewTask {
  const workers = connections.flatMap((c) =>
    c.options.filter((o) => o.backend !== "antigravity" && o.roles.includes("worker")),
  );
  const choice = workers.find((o) => modelKey(o) === modelKey(selection)) ?? workers[0];
  if (!choice) throw new Error("No compatible reader. Connect a Pi or Claude worker.");
  const { backend, provider, account, model } = choice;
  return {
    backend,
    provider,
    account,
    model,
    repositoryId: proposal.repositoryId,
    brief: proposal.brief,
    readOnly: true,
  };
}

/** The chat line for a question task: status words only, never the crewmate's answer. */
export function questionLine(task: TaskSummary): {
  text: string;
  showCard: boolean;
  failed: boolean;
} {
  const name = CREW_NAMES[task.crew];
  const answered = `${name} answered (${task.key})`;
  const stored = !!(task.answer || task.answerHasAttachments);
  const open = !!openFor(task);
  if (task.state === "failed" && !stored)
    return {
      text: task.issue ?? "Could not finish the reader.",
      showCard: open,
      failed: true,
    };
  if (task.readOnly && (task.conversation ?? task.saved)?.stopped)
    return { text: `${task.key} was stopped`, showCard: true, failed: false };
  // Use findings promoted the answered question in place: the card is now the editing run.
  if (!task.readOnly)
    return {
      text: `${task.key} continues as an editing task`,
      showCard: open,
      failed: false,
    };
  if (task.state === "stopped")
    return { text: `${task.key} was dropped`, showCard: false, failed: false };
  if (task.state === "completed") return { text: answered, showCard: open, failed: false };
  if (task.conversation?.text.trim() || task.conversation?.attachments?.length)
    return { text: answered, showCard: true, failed: false };
  if (stored && (open || !isRunning(task.state)))
    return { text: answered, showCard: open, failed: false };
  if (task.state === "interrupted")
    return { text: `${task.key} was cut off`, showCard: open, failed: false };
  return {
    text: `${name} is reading ${task.repository} (${task.key})…`,
    showCard: false,
    failed: false,
  };
}

export interface ProposedRow {
  id: number;
  key: string;
  title: string;
  crew: Crew;
}

/** Tasks panel rows for pending proposals. A proposal whose repository left the registry is skipped. */
export function proposedRows(
  proposals: readonly Proposal[],
  repositories: readonly Repository[],
  taskCount: number,
): ProposedRow[] {
  return proposals.flatMap((p) => {
    const repository = repositories.find((r) => r.id === p.repositoryId);
    return repository
      ? [
          {
            id: p.id,
            key: nextKey(repository),
            title: briefTitle(p.brief),
            crew: nextCrew(taskCount),
          },
        ]
      : [];
  });
}

export function draftedLine(
  key: string,
  repository: string,
  id: number,
  now: number,
): ActivityLine {
  return {
    id: `${now}:draft:${id}`,
    key: "Xe",
    text: `drafted ${key}`,
    at: now,
    waiting: false,
    repository,
  };
}

export interface Counts {
  waiting: number;
  working: number;
  idle: number;
}

export function countTasks(tasks: readonly TaskSummary[]): Counts {
  const counts = { waiting: 0, working: 0, idle: 0 };
  for (const task of tasks) {
    const group = groupOf(task);
    counts[group === "waiting" || group === "working" ? group : "idle"] += 1;
  }
  return counts;
}

/** Stable partition for project focus: the focused repository's items first, the rest after. */
export function focusFirst<T>(
  items: readonly T[],
  focus: string | null,
  repositoryOf: (item: T) => string | undefined,
): T[] {
  if (focus === null) return [...items];
  const mine = items.filter((item) => repositoryOf(item) === focus);
  return [...mine, ...items.filter((item) => repositoryOf(item) !== focus)];
}

/** Opacity of anything that belongs to a repository other than the focused one. */
export const FOCUS_DIM = 0.35;
export const isDimmed = (focus: string | null, repository: string | undefined) =>
  focus !== null && repository !== focus;

// ---- Home turns ------------------------------------------------------------------------------

export interface Turn {
  id: number;
  ask: string;
  selection: HomeAsk["selection"];
  scope?: Pick<Repository, "id" | "name">;
  /** Only recoverable replies offer direct reading. An Any turn starts without a target. */
  recovery?: { repositoryId?: string };
  /** The reply, or null while Xenon is still reading. */
  reply: string | null;
  failed: boolean;
  /** Set when the turn started a question task: the line follows that task. */
  taskId?: string;
}

// ---- Cards -----------------------------------------------------------------------------------

export type CardWord = "decision" | "permission" | "check-in" | "result" | "failed" | "cut off";
type OfferKey = Pick<Offer, "id" | "revision">;
type OfferOf<K extends Offer["kind"]> = Extract<Offer, { kind: K }>;

interface CardBase {
  /** Stable while the card stays the same card (see `cardsFrom`). */
  id: string;
  word: CardWord;
  /** From the offer or fixed words, never the brief. */
  title: string;
  /** Task key, or "Xe" for Xenon's proposals. */
  key: string;
}
interface TaskCardBase extends CardBase {
  task: TaskSummary;
  /** Changes when the worker replaces the content (new plan text, new turn). */
  stamp: string;
  /** Names the stored card, to hide or answer it. */
  ref: string;
  hidden: boolean;
  /** No live session: the card comes from the store. */
  saved: boolean;
  /** When the card was stored; absent until it is. */
  at?: number;
}
export type Card =
  | (CardBase & { kind: "proposal"; proposal: Proposal })
  | (TaskCardBase & { kind: "plan"; offer: OfferOf<"plan"> })
  | (TaskCardBase & { kind: "question"; offer: OfferOf<"question"> })
  | (TaskCardBase & {
      kind: "permission";
      offer: OfferOf<"permission">;
      /** Antigravity has no slot for a deny reason, so the card hides the field. */
      messageable: boolean;
    })
  | (TaskCardBase & {
      kind: "check-in";
      /** Absent when the card shows no reply field or has no reply to name. */
      reply?: OfferKey;
      /** Why the turn after the stored answer failed or was cut off. */
      cause?: string;
    })
  | (TaskCardBase & {
      kind: "result";
      /** Absent when the task has no open conversation: no reply field. */
      reply?: OfferKey;
      /** deliveryLabel() text, or "result" for images only. Display only. */
      delivery: string;
      imagesOnly: boolean;
      diff?: TaskDiff;
    })
  | (TaskCardBase & { kind: "failure"; cause: string });
export type TaskCard = Exclude<Card, { kind: "proposal" }>;

// ---- Stack entries ---------------------------------------------------------------------------
// A new-task draft and a task's record sit on the card stack in front of the waiting cards.

/** New work, a proposal, or findings carried into the Home stack. */
export interface NewTaskDraft {
  repositoryId?: string;
  brief: string;
  mode: "ordinary" | "forge";
  base?: string;
  selection?: Selection;
  workerPreference?: WorkerPreference;
  origin?: { source: FindingsSource; key: string; crew: Crew; trimmed: boolean };
}

/** The last two answered turns, failed ones too: "start it in billing" needs the ticket before it. */
export function chatHistory(turns: readonly Turn[], answer: (turn: Turn) => string) {
  return turns
    .filter((turn) => turn.reply !== null)
    .slice(-2)
    .map((turn) => ({
      ask: turn.ask,
      answer: turn.failed ? "(no answer)" : answer(turn).slice(0, 1600),
    }));
}

/** Where a blank New task opens: the focused repository, the only one, or the newest task's. */
export function preferredRepository(
  repositories: readonly Repository[],
  focusId: string | undefined,
  /** Newest first. */
  tasks: readonly TaskSummary[],
) {
  if (focusId) return focusId;
  if (repositories.length === 1) return repositories[0]?.id;
  for (const task of tasks) {
    const found = repositories.find((r) => r.name === task.repository);
    if (found) return found.id;
  }
}

export const tooLong = (over: number) =>
  `The brief is ${over.toLocaleString("en-US")} characters too long.`;

/** Ends the user's own words in a findings draft. */
export const FINDINGS_MARK = "\n\nQuestion:\n";

export function findingsDraft(
  task: TaskSummary,
  displayedAnswer: string,
): NewTaskDraft | undefined {
  const { findings, id, generation, key, crew } = task;
  const answer = displayedAnswer.trim();
  if (!task.readOnly || !findings || !answer) return;
  // The question is capped so the findings and the user's instructions keep room.
  const full = task.brief.trim();
  const cap = taskBriefLimit / 2;
  const question = full.slice(0, cap).trimEnd();
  const intro = `${FINDINGS_MARK}${question}\n\nFindings (reference only):\n`;
  const limit = taskBriefLimit - intro.length - 1000;
  return {
    ...findings,
    mode: "ordinary",
    brief: intro + answer.slice(0, limit).trimEnd(),
    origin: {
      source: { taskId: id, generation },
      key,
      crew,
      trimmed: answer.length > limit || full.length > cap,
    },
  };
}

export type StackEntry =
  | {
      kind: "draft";
      id: string;
      word: "draft";
      key: string;
      title: string;
      draft?: NewTaskDraft;
      /** Hidden: pageable only while something else is on the stack. */
      parked?: boolean;
    }
  | {
      kind: "record";
      id: string;
      word: "task";
      key: string;
      title: string;
      taskId: string;
      /** The card whose key opened this record: Hide returns to it. */
      from?: string;
      /** A view asked for, and when. */
      asked?: { at: number; view: "Cards" | "Changes" };
    };
export type StackItem = Card | (StackEntry & { task?: TaskSummary });

/** One record per task: an open one is replaced and moves to the front; `from` names the card that opened it. */
export function openRecord(
  entries: StackEntry[],
  task: TaskSummary,
  from?: string,
  asked?: Extract<StackEntry, { kind: "record" }>["asked"],
): StackEntry[] {
  const id = `record:${task.id}`;
  const entry: StackEntry = {
    kind: "record",
    id,
    word: "task",
    key: task.key,
    title: firstLine(task.brief, task.key),
    taskId: task.id,
    ...(from ? { from } : {}),
    ...(asked ? { asked } : {}),
  };
  return [entry, ...entries.filter((e) => e.id !== id)];
}

type DraftEntry = Extract<StackEntry, { kind: "draft" }>;

/**
 * With a draft (More options, Use findings) a new entry goes first; findings of a task that already
 * has a draft update that one. Without, the newest draft of New task itself comes forward.
 */
export function openDraft(
  entries: StackEntry[],
  draft?: NewTaskDraft,
  id = `draft:${Date.now()}`,
): StackEntry[] {
  const base = { kind: "draft", word: "draft", key: "New", title: "New task" } as const;
  if (draft) {
    const source = draft.origin?.source.taskId;
    const old = entries.find(
      (e): e is DraftEntry =>
        e.kind === "draft" && !!source && e.draft?.origin?.source.taskId === source,
    );
    if (!old?.draft)
      return [{ ...base, id, title: firstLine(draft.brief, base.title), draft }, ...entries];
    // The new findings replace the old ones; the words above them stay.
    const at = old.draft.brief.indexOf(FINDINGS_MARK);
    const brief = at < 0 ? old.draft.brief : old.draft.brief.slice(0, at) + draft.brief;
    const next = { ...old.draft, origin: draft.origin, base: draft.base, brief };
    return [
      { ...old, parked: false, title: firstLine(brief, base.title), draft: next },
      ...entries.filter((e) => e !== old),
    ];
  }
  const found = entries.find((e): e is DraftEntry => e.kind === "draft" && !e.draft?.origin);
  if (!found) return [{ ...base, id }, ...entries];
  return [{ ...found, parked: false }, ...entries.filter((e) => e !== found)];
}

/** A draft keeps its brief at the back; a record has nothing to keep. */
export function hideEntry(entries: StackEntry[], id: string): StackEntry[] {
  const found = entries.find((e) => e.id === id);
  if (found?.kind !== "draft") return removeEntry(entries, id);
  return [...entries.filter((e) => e.id !== id), { ...found, parked: true }];
}

export function removeEntry(entries: StackEntry[], id: string): StackEntry[] {
  return entries.filter((e) => e.id !== id);
}

/** Entries first, then cards, then hidden drafts (shown only while something else is). A record whose task left `tasks` drops out. */
export function stackItems(
  entries: StackEntry[],
  cards: Card[],
  tasks: TaskSummary[] | undefined,
): StackItem[] {
  const front: StackItem[] = [];
  const parked: StackItem[] = [];
  for (const entry of entries) {
    if (entry.kind === "draft") (entry.parked ? parked : front).push(entry);
    else {
      const task = tasks?.find((t) => t.id === entry.taskId);
      if (task) front.push({ ...entry, task });
    }
  }
  const items = [...front, ...cards];
  return items.length > 0 ? [...items, ...parked] : [];
}

/** Display text from Git alone, never from the worker's report. Nothing may compare it. */
export function deliveryLabel(diff?: TaskDiff, merged?: string) {
  if (merged) return `merged into ${merged}${diff?.git.dirty ? " · uncommitted changes" : ""}`;
  if (!diff) return "result";
  const { branch, ahead, dirty, pushed } = diff.git;
  if (!ahead) return dirty ? "uncommitted" : "result";
  const word = pushed ? `pushed · ${branch}` : branch ? `branch ${branch}` : "commits on no branch";
  return dirty ? `${word} · uncommitted changes` : word;
}

/** `<task id or "xe">:<kind>[:<part>...]`; a part changes when the card is a new one, not a revision. */
export function cardId(owner: string, kind: Card["kind"], ...parts: (string | number)[]) {
  return [owner, kind, ...parts].join(":");
}

function firstLine(text: string, fallback: string) {
  const line = text
    .split("\n")
    .map((l) => l.trim().replace(/^[#>*\-\s]+/, ""))
    .find(Boolean);
  return line ?? fallback;
}

// A forge plan opens with a "Problem" heading: its first line names the plan better than the heading.
function planSummary(text: string) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^\s*(?:#{1,6}\s*|\*\*)?problem[*:\s]*$/i.test(l));
  return at < 0 ? text : lines.slice(at + 1).join("\n");
}

/** A saved card can be answered while its session can be continued. */
export const canReply = (task: TaskSummary) =>
  !!task.conversation || task.recovery === "try-resume" || task.state === "starting";

function cardBase(task: TaskSummary, ref: string) {
  const stored = task.cards?.find((card) => card.ref === ref);
  return {
    task,
    key: task.key,
    ref,
    hidden: !!stored?.hidden,
    saved: !task.conversation,
    ...(stored && { at: stored.at }),
  };
}

function offerCard(task: TaskSummary, offer: Offer): TaskCard {
  const base = cardBase(task, cardRef(offer));
  const stamp = base.ref;
  const id = cardId(task.id, offer.kind, offer.id, offer.revision);
  const name = CREW_NAMES[task.crew];
  switch (offer.kind) {
    case "plan":
      // The manager expires an older plan when a new one arrives, so one card per task.
      return {
        ...base,
        id: cardId(task.id, "plan"),
        stamp,
        kind: "plan",
        word: "decision",
        title: `Plan: ${firstLine(planSummary(offer.text), "ready for review")}`,
        offer,
      };
    case "question":
      return {
        ...base,
        id,
        stamp,
        kind: "question",
        word: "decision",
        title: firstLine(offer.text, `${name} has a question`),
        offer,
      };
    case "permission":
      return {
        ...base,
        id,
        stamp,
        kind: "permission",
        word: "permission",
        title: briefTitle(task.brief),
        offer,
        messageable: task.backend !== "antigravity",
      };
  }
}

function cardsOf(task: TaskSummary): TaskCard[] {
  const view = task.conversation ?? task.saved;
  const name = CREW_NAMES[task.crew];
  if (view?.offers.length) return view.offers.map((offer) => offerCard(task, offer));
  const end = endCard(task);
  if (end) {
    // The id comes from the stored ref: a refused Continue must not make a new card.
    if (hasStoredAnswer(task))
      return [
        {
          ...cardBase(task, end.ref),
          id: cardId(task.id, "check-in"),
          stamp: end.ref,
          kind: "check-in",
          word: "check-in",
          title: `${name} answered`,
          cause: task.issue,
        },
      ];
    const failed = task.state === "failed";
    return [
      {
        ...cardBase(task, end.ref),
        id: cardId(task.id, "failure", end.ref),
        stamp: end.ref,
        kind: "failure",
        word: failed ? "failed" : "cut off",
        title: failed ? firstLine(task.brief, `${name} could not finish`) : `${name} was cut off`,
        cause: task.issue ?? "",
      },
    ];
  }
  if (!view?.reply) return [];
  const base = cardBase(task, cardRef(view.reply));
  const reply = canReply(task) ? view.reply : undefined;
  const stamp = base.ref;
  const work = (task.diff?.files.length ?? 0) > 0;
  const status = task.workflow?.delivery?.status;
  const delivered = status === "reported" || status === "verified";
  const images = !!view.attachments?.length;
  const imagesOnly = images && !work && !delivered;
  // A stopped turn is never a result: the worker did not finish.
  if (view.stopped || task.readOnly || (!work && !delivered && !images)) {
    return [
      {
        ...base,
        // One card per read-only task: a follow-up revises it instead of minting a new one.
        id: task.readOnly
          ? cardId(task.id, "check-in")
          : cardId(task.id, "check-in", view.reply.id),
        stamp,
        kind: "check-in",
        word: "check-in",
        title: view.stopped
          ? "Stopped by you"
          : task.readOnly && (view.text.trim() || images)
            ? `${name} answered`
            : `${name} is waiting for you`,
        reply,
      },
    ];
  }
  return [
    {
      ...base,
      id: cardId(task.id, "result", view.reply.id),
      stamp,
      kind: "result",
      word: "result",
      title: imagesOnly
        ? `${name} attached images`
        : firstLine(task.brief, `${name} has work ready`),
      reply,
      delivery: imagesOnly ? "result" : deliveryLabel(task.diff, task.merged),
      imagesOnly,
      diff: task.diff,
    },
  ];
}

const order = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);

/**
 * Every card the user could act on: proposals (newest first), then waiting cards (offers,
 * check-ins and failures) oldest first, then results newest first. `seen` holds when each card id first
 * appeared; ids not in it yet count from when they were stored, else as newest, and ties keep task
 * age.
 */
export function cardsFrom(
  tasks: readonly TaskSummary[],
  proposals: readonly Proposal[],
  seen: ReadonlyMap<string, number>,
): Card[] {
  const at = (card: Card) => seen.get(card.id) ?? storedAt(card) ?? Number.POSITIVE_INFINITY;
  // `tasks` is newest first: walk it oldest first so ties read oldest first.
  const mine = [...tasks].reverse().flatMap(cardsOf);
  const waiting = mine.filter((c) => c.kind !== "result").sort((a, b) => order(at(a), at(b)));
  const results = mine
    .filter((c) => c.kind === "result")
    .reverse()
    .sort((a, b) => order(at(b), at(a)));
  const drafts = [...proposals].reverse().map(
    (proposal): Card => ({
      id: cardId("xe", "proposal", proposal.id),
      kind: "proposal",
      word: "decision",
      title: `Proposal: ${briefTitle(proposal.brief)}`,
      key: "Xe",
      proposal,
    }),
  );
  return [...drafts, ...waiting, ...results];
}

const storedAt = (card: Card) => (card.kind === "proposal" ? undefined : card.at);
export const isHidden = (card: Card) =>
  card.kind === "proposal" ? !!card.proposal.hidden : card.hidden;

/** Record the first time each card appeared. Returns the same map. */
export function markSeen(seen: Map<string, number>, cards: readonly Card[], now: number) {
  for (const card of cards) if (!seen.has(card.id)) seen.set(card.id, storedAt(card) ?? now);
  return seen;
}

/**
 * The card a closed stack reopens on: the first in `cards` order (aside already excluded) whose id
 * `before` has not seen. An open stack keeps the card it shows, so it gets none.
 */
export function pickArrival({
  before,
  cards,
  closed,
}: {
  before: ReadonlyMap<string, number>;
  cards: readonly { id: string }[];
  closed: boolean;
}): string | undefined {
  return closed ? cards.find((c) => !before.has(c.id))?.id : undefined;
}

/** "now", "5m", "3h", "2d": computed at render, never from a timer. */
export function ageLabel(ms: number) {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export const STOPPED_TEXT = "This turn was stopped. Tell the worker what to do next.";

/** The worker's words a check-in or result shows, live or saved. */
export const cardText = ({ task, ...card }: TaskCard) =>
  card.kind === "check-in" && card.cause !== undefined
    ? task.answer
    : (task.conversation ?? task.saved)?.text;

/** What the worker said when the card appeared, for the Chat thread; empty when it said nothing. */
export function snapshotText(card: TaskCard) {
  switch (card.kind) {
    case "plan":
    case "question":
      return card.offer.text.trim();
    case "permission":
      return `Allow ${card.offer.tool}? ${card.offer.detail}`.trim();
    case "failure":
      return card.cause;
    default:
      return (
        cardText(card)?.trim() ||
        ((card.task.conversation ?? card.task.saved)?.stopped ? STOPPED_TEXT : "")
      );
  }
}

export type ThreadEntry = { id: string; text: string } & (
  | { who: "worker"; answer: boolean }
  | { who: "me" }
);
