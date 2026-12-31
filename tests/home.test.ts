import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AGENTS } from "../src/renderer/home/Avatar";
import { CardBody } from "../src/renderer/home/CardBody";
import { displayText } from "../src/main/masking";
import { AutoAllowNote } from "../src/renderer/home/PermissionCall";
import { Session } from "../src/renderer/Session";
import { TasksPanel } from "../src/renderer/home/TasksPanel";
import { helperTree } from "../src/renderer/task-labels";
import { waiting } from "../src/shared/waiting";
import { parseReport } from "../src/renderer/home/result-report";
import { parseForgeQuestions, replyText, shortForm } from "../src/renderer/home/forge-questions";
import {
  activityFrom,
  activityOpacity,
  ageLabel,
  appendActivity,
  briefTitle,
  CREW_NAMES,
  cardPlacement,
  cardsFrom,
  chooseWorker,
  countTasks,
  crewLabel,
  crewName,
  crewState,
  DONE_MS,
  groupOf,
  deliveryLabel,
  departures,
  depth,
  draftedLine,
  fallMotion,
  chatHistory,
  findingsDraft,
  focusFirst,
  groupTasks,
  hideEntry,
  initialWorkerSelection,
  isDimmed,
  type LayoutCrew,
  layoutRings,
  MAX_ACTIVITY,
  markSeen,
  nextCrew,
  nextKey,
  nextSpeed,
  openDraft,
  preferredRepository,
  openRecord,
  type Proposal,
  parseWorkerPreference,
  pickArrival,
  place,
  proposedRows,
  questionLine,
  questionTask,
  RING_SPECS,
  removeEntry,
  ringRadius,
  rowName,
  searchSections,
  searchTasks,
  type StackEntry,
  sceneScale,
  snapshotText,
  sparkDots,
  spawnMotion,
  stackItems,
  type TaskCard,
  wrapAngle,
} from "../src/renderer/home/model";
import { createOrbitLoop, type OrbitLoopDeps } from "../src/renderer/home/orbit-loop";
import {
  clampCardSize,
  modelKey,
  movePanel,
  parseFocus,
  parseLabels,
  parsePanels,
  pickModel,
  railPanels,
  setHidden,
} from "../src/renderer/home/panels";
import { planSections } from "../src/renderer/home/plan-tabs";
import {
  attention,
  openFor,
  overlapFiles,
  startNote,
  stateWord,
  waitsOnUser,
} from "../src/renderer/task-labels";
import {
  crewNames,
  settingKey,
  settingWrite,
  taskBriefLimit,
  type PullRequest,
  type Repository,
  type TaskState,
  type TaskSummary,
} from "../src/shared/contracts";
import type { Connection, ModelOption } from "../src/shared/session";

let counter = 0;
function summary(patch: Partial<TaskSummary> = {}): TaskSummary {
  counter += 1;
  return {
    id: `task-${counter}`,
    readOnly: false,
    generation: 1,
    backend: "pi",
    projectName: "alpha",
    key: `ALP-${counter}`,
    repository: "alpha",
    crew: "he",
    modelLabel: "demo",
    state: "active",
    mode: "ordinary",
    brief: "Do the thing\nmore detail",
    ...patch,
  };
}
const offer = (id: string, kind: "plan" | "permission" | "question" = "plan", revision = 1) => ({
  id,
  revision,
  ...(kind === "permission"
    ? { kind, tool: "Bash", detail: "npm test" }
    : { kind, text: "secret worker prose" }),
});
function withOffers(task: TaskSummary, ...offers: ReturnType<typeof offer>[]): TaskSummary {
  return {
    ...task,
    state: "awaiting-input",
    conversation: {
      session: { taskId: task.id, backend: "pi", sessionId: "s", generation: 1 },
      offers,
      text: "",
      checkSession: false,
    },
  };
}
const crew = (id: string, repository: string, leaving = false): LayoutCrew => ({
  id,
  repository,
  leaving,
});
const many = (repository: string, n: number, prefix = repository) =>
  Array.from({ length: n }, (_, i) => crew(`${prefix}${i}`, repository));

test("the busiest repository takes the outer ring and the next one the inner", () => {
  const { rings, ranked } = layoutRings([...many("a", 1), ...many("b", 3), ...many("c", 2)]);
  assert.deepEqual(ranked, ["b", "c", "a"]);
  assert.equal(rings[0]?.id, "outer");
  assert.equal(rings[1]?.id, "inner");
  assert.deepEqual(rings[0]?.repositories.slice(0, 1), ["b"]);
  assert.deepEqual(rings[1]?.repositories.slice(0, 1), ["c"]);
});

test("a tie in live crew keeps the order repositories first appeared in", () => {
  assert.deepEqual(layoutRings([crew("1", "x"), crew("2", "y")]).ranked, ["x", "y"]);
});

test("the third repository joins the less crowded ring, the outer ring on a tie", () => {
  const crowdedOuter = layoutRings([...many("a", 3), ...many("b", 1), ...many("c", 1)]);
  assert.deepEqual(
    crowdedOuter.rings.map((r) => r.repositories),
    [["a"], ["b", "c"]],
  );
  const tie = layoutRings([...many("a", 2), ...many("b", 2), ...many("c", 1)]);
  assert.deepEqual(
    tie.rings.map((r) => r.repositories),
    [["a", "c"], ["b"]],
  );
});

test("a single repository gets one ring; no crew gets none", () => {
  assert.deepEqual(
    layoutRings(many("a", 2)).rings.map((r) => r.id),
    ["outer"],
  );
  assert.deepEqual(layoutRings([]).rings, []);
});

test("a crewmate falling home is not counted for rank or spacing but stays on its ring", () => {
  const layout = layoutRings([
    crew("1", "a", true),
    crew("2", "a"),
    crew("3", "b"),
    crew("4", "b"),
  ]);
  assert.deepEqual(layout.ranked, ["b", "a"]);
  const ring = layout.rings.find((r) => r.repositories.includes("a"));
  assert.deepEqual(ring?.members, ["1", "2"]);
  assert.deepEqual(ring?.active, ["2"]);
  // The last crewmate of a repository still has a ring to fall from.
  assert.equal(layoutRings([crew("z", "solo", true)]).rings[0]?.members[0], "z");
});

test("ring radius grows from its minimum to its maximum at the cap", () => {
  const { rMin, rMax, cap } = RING_SPECS.outer;
  assert.equal(ringRadius(RING_SPECS.outer, 0), rMin);
  assert.equal(ringRadius(RING_SPECS.outer, 1), rMin);
  assert.equal(ringRadius(RING_SPECS.outer, cap), rMax);
  assert.equal(ringRadius(RING_SPECS.outer, cap + 5), rMax);
  assert.ok(ringRadius(RING_SPECS.outer, 4) > rMin && ringRadius(RING_SPECS.outer, 4) < rMax);
});

test("place projects a tilted ring around the core; depth scales the near side up", () => {
  const flat = { tilt: 0, orient: 0 };
  const east = place(flat, 100, 0, 380, 258);
  assert.deepEqual([east.x, east.y, east.z], [480, 258, 0]);
  const tilted = place({ tilt: Math.PI / 2, orient: 0 }, 100, Math.PI / 2, 0, 0);
  assert.ok(Math.abs(tilted.z - 100) < 1e-9 && Math.abs(tilted.y) < 1e-9);
  const near = depth(100, 100);
  const far = depth(-100, 100);
  assert.ok(near.scale > far.scale && near.alpha > far.alpha && near.zIndex > far.zIndex);
  assert.equal(near.alpha, 1);
  assert.equal(far.alpha, 0.62);
});

test("wrapAngle lands in -pi..pi", () => {
  assert.ok(
    Math.abs(wrapAngle(3 * Math.PI) - Math.PI) < 1e-9 ||
      Math.abs(wrapAngle(3 * Math.PI) + Math.PI) < 1e-9,
  );
  assert.ok(Math.abs(wrapAngle(0.5 - 4 * Math.PI) - 0.5) < 1e-9);
});

test("spawn eases out of the core and fall eases back into it, then is done", () => {
  assert.deepEqual(spawnMotion(0), { reach: 0, scale: 0.35, alpha: 0, done: false });
  const arrived = spawnMotion(1);
  assert.deepEqual(arrived, { reach: 1, scale: 1, alpha: 1, done: true });
  assert.deepEqual(fallMotion(0), { reach: 1, scale: 1, alpha: 1, done: false });
  const gone = fallMotion(0.7);
  assert.equal(gone.done, true);
  assert.equal(gone.reach, 0);
  assert.ok(Math.abs(gone.scale - 0.4) < 1e-9 && gone.alpha === 0);
});

test("orbit speed stops on hover, slows in the stage and recovers", () => {
  assert.equal(nextSpeed(1, { hovered: true, inStage: true }, 10), 0);
  assert.ok(Math.abs(nextSpeed(1, { hovered: false, inStage: true }, 10) - 0.3) < 1e-9);
  assert.equal(nextSpeed(0, { hovered: false, inStage: false }, 10), 1);
  assert.ok(nextSpeed(1, { hovered: true, inStage: false }, 0.05) > 0);
});

test("a spark starts at the core and ends on its crewmate", () => {
  const from = { x: 380, y: 252 };
  const to = { x: 600, y: 300 };
  const start = sparkDots(from, to, 0)[0];
  assert.ok(start && start.x === from.x && start.y === from.y && start.opacity === 0);
  const end = sparkDots(from, to, 0.999)[0];
  assert.ok(end && Math.abs(end.x - to.x) < 1 && Math.abs(end.y - to.y) < 1);
  assert.equal(sparkDots(from, to, 0.5).length, 3);
});

test("the scene scales to its room between 0.6 and 1", () => {
  assert.equal(sceneScale(2000, 2000), 1);
  assert.equal(sceneScale(380, 1000), 0.6);
  assert.equal(sceneScale(100, 100), 0.6);
  assert.ok(Math.abs(sceneScale(1000, 416) - 0.8) < 1e-9);
  assert.equal(sceneScale(Number.NaN, 400), 1);
});

test("the hover card flips left near the right edge", () => {
  assert.equal(cardPlacement(300, 18).flip, false);
  assert.equal(cardPlacement(700, 18).flip, true);
  assert.ok(cardPlacement(700, 18).dx < 0);
});

test("labels follow the mode, hide completely above 12 crew, and prefix ranks 2 and up", () => {
  const base = { live: 4, rank: 0, key: "AET-7", model: "demo" };
  assert.equal(crewLabel({ ...base, mode: "model" }), "demo");
  assert.equal(crewLabel({ ...base, mode: "key" }), "AET-7");
  assert.equal(crewLabel({ ...base, mode: "off" }), null);
  assert.equal(crewLabel({ ...base, mode: "model", rank: 1 }), "demo");
  assert.equal(crewLabel({ ...base, mode: "model", rank: 2 }), "AET · demo");
  assert.equal(crewLabel({ ...base, mode: "key", rank: 2 }), "AET-7");
  assert.equal(crewLabel({ ...base, mode: "model", live: 12 }), "demo");
  for (const mode of ["model", "key"] as const) {
    assert.equal(crewLabel({ ...base, mode, live: 13 }), null);
  }
});

test("the first line of a brief is the title", () => {
  assert.equal(briefTitle("\n  Fix login  \nrest"), "Fix login");
  assert.equal(briefTitle("  \n "), "New task");
});

test("tasks group into waiting, working, set aside and done for seven days", () => {
  const now = 10 * DONE_MS;
  const waiting = withOffers(summary(), offer("o1"));
  const working = summary();
  const ended = (ago: number) => summary({ state: "completed", endedAt: now - ago });
  const recent = Array.from({ length: 9 }, () => ended(1000));
  const inside = ended(DONE_MS - 3_600_000);
  const outside = ended(DONE_MS + 3_600_000);
  // Interrupted before cards were saved: it never waits, and it never ended.
  const old = summary({ state: "interrupted" });
  const aside = delivered({}, true);
  const groups = groupTasks([working, waiting, aside, ...recent, inside, outside, old], now);
  assert.deepEqual(
    groups.map((g) => [g.id, g.tasks]),
    [
      ["waiting", [waiting]],
      ["working", [working]],
      ["aside", [aside]],
      ["done", [...recent, inside]],
    ],
  );
  assert.deepEqual(
    groupTasks([working], now).map((g) => g.id),
    ["working"],
  );
  assert.deepEqual(groupTasks([], now), []);
});

test("five delivered tasks with hidden cards leave nothing waiting", () => {
  const tasks = Array.from({ length: 5 }, () => delivered({}, true));
  assert.deepEqual(countTasks(tasks), { waiting: 0, working: 0, idle: 5 });
  assert.deepEqual(
    groupTasks(tasks, 0).map((g) => [g.id, g.tasks.length]),
    [["aside", 5]],
  );
});

test("one rule says what a task has open, over live, saved, hidden and old tasks", () => {
  const end = (state: "failed" | "interrupted", patch: Partial<TaskSummary> = {}, hidden = false) =>
    summary({
      state,
      generation: 2,
      issue: "Broke",
      recovery: "try-resume",
      cards: [{ ref: "end:1", kind: "end", hidden, at: 5 }],
      ...patch,
    });
  const asked = (hidden: boolean) =>
    summary({
      state: "interrupted",
      recovery: "try-resume",
      saved: { offers: [offer("q", "question")], text: "" },
      cards: [{ ref: "q:1", kind: "question", hidden, at: 5 }],
    });
  const live = withReply(summary({ diff }));
  // A worker that talks on after its turn leaves the old card open in the store.
  const stale = { ...live, conversation: { ...must(live.conversation), reply: undefined } };
  const cards = [{ ref: "r1:1", kind: "reply" as const, hidden: false, at: 5 }];
  const asking = withOffers(summary(), offer("p", "permission"));
  const rows: [string, TaskSummary, string | undefined, string, string, string[]][] = [
    ["live request", asking, "Review permission", "Waiting on you", "waiting", ["permission"]],
    ["hidden decision", asked(true), "Answer question", "Waiting on you", "waiting", ["question"]],
    ["saved question", asked(false), "Answer question", "Waiting on you", "waiting", ["question"]],
    ["live reply", live, "Read reply", "Waiting on you", "waiting", ["result"]],
    ["delivered", delivered(), "Read reply", "Waiting on you", "waiting", ["result"]],
    ["delivered, hidden", delivered({}, true), "Read reply", "Set aside", "aside", ["result"]],
    [
      "answer",
      delivered({ readOnly: true, diff: undefined }),
      "Read answer",
      "Waiting on you",
      "waiting",
      ["check-in"],
    ],
    ["failed", end("failed"), "See what failed", "Failed", "waiting", ["failure"]],
    ["failed, hidden", end("failed", {}, true), "See what failed", "Failed", "aside", ["failure"]],
    ["cut off", end("interrupted"), "Continue or drop", "Interrupted", "waiting", ["failure"]],
    [
      "cut off with an answer",
      end("interrupted", { readOnly: true, answer: "Kept" }),
      "Read answer",
      "Interrupted",
      "waiting",
      ["check-in"],
    ],
    [
      "continuing",
      end("interrupted", { state: "starting" }),
      undefined,
      "Starting",
      "working",
      ["failure"],
    ],
    ["stale card", { ...stale, cards }, undefined, "Active", "working", []],
    ["old failure", summary({ state: "failed" }), undefined, "Failed", "done", []],
    [
      "old answer",
      summary({ readOnly: true, state: "interrupted", answer: "x" }),
      undefined,
      "Interrupted",
      "done",
      [],
    ],
    [
      "finished with a diff",
      summary({ state: "completed", diff }),
      undefined,
      "Completed",
      "done",
      [],
    ],
    ["working", summary(), undefined, "Active", "working", []],
  ];
  for (const [name, task, label, word, group, kind] of rows) {
    assert.deepEqual(
      [openFor(task)?.label, stateWord(task), groupOf(task), kinds([task])],
      [label, word, group, kind],
      name,
    );
  }
  // A live session keeps running while its card is hidden.
  const hidden = { ...live, cards: [{ ...cards[0], hidden: true }] };
  assert.equal(groupOf(hidden), "aside");
  assert.equal(waitsOnUser(delivered({}, true)), false);
  assert.equal(waitsOnUser(asked(true)), true);
});

test("a saved card keeps its id and words, and replies only with a saved session", () => {
  const task = delivered({ state: "completed", recovery: undefined });
  const before = must(cardsFrom([withReply(summary({ id: task.id, diff }))], [], new Map())[0]);
  const after = must(cardsFrom([task], [], new Map())[0]) as TaskCard;
  assert.equal(after.id, before.id);
  assert.equal(after.kind === "result" && after.reply, undefined);
  assert.equal(snapshotText(after), "Saved report");
  const html = render(after);
  assert.match(html, /Saved report/);
  assert.match(html, />Close as done</);
  assert.doesNotMatch(html, /this task cannot continue|Close task/);
  const resumable = render(must(cardsFrom([delivered()], [], new Map())[0]) as TaskCard);
  assert.match(resumable, /aria-label="Reply to Helium"/);
  const lost = render(
    must(cardsFrom([delivered({ recovery: "missing-reference" })], [], new Map())[0]) as TaskCard,
  );
  assert.match(lost, /this task cannot continue/);
  assert.doesNotMatch(lost, /aria-label="Reply to Helium"/);
  // A refused Continue raises the generation; the card stays the same card.
  const cut = summary({
    state: "interrupted",
    cards: [{ ref: "end:1", kind: "end", hidden: false, at: 5 }],
    issue: "Cut",
  });
  const [first] = cardsFrom([cut], [], new Map());
  const [refused] = cardsFrom([{ ...cut, generation: 2, issue: "Refused" }], [], new Map());
  assert.equal(first?.id, refused?.id);
  assert.equal(first?.word, "cut off");
  assert.equal(first?.title, "Helium was cut off");
});

test("a stopped turn is a check-in that says so, never a result", () => {
  const stopped = (text: string, patch: Partial<TaskSummary> = {}) =>
    summary({
      recovery: "try-resume",
      saved: { offers: [], reply: { id: "r", revision: 1 }, text, stopped: true },
      cards: [{ ref: "r:1", kind: "reply", hidden: false, at: 5 }],
      diff: {
        files: [{ path: "a.ts", added: 1, removed: 0 }],
        more: 0,
        added: 1,
        removed: 0,
        git: { ahead: false, dirty: true, pushed: false },
      },
      ...patch,
    });
  const card = must(cardsFrom([stopped("Half way.")], [], new Map())[0]) as TaskCard;
  assert.deepEqual([card.kind, card.title], ["check-in", "Stopped by you"]);
  assert.match(render(card), /Half way\./);
  assert.doesNotMatch(render(card), /This turn was stopped/);
  const empty = stopped("", { readOnly: true });
  const silent = must(cardsFrom([empty], [], new Map())[0]) as TaskCard;
  assert.equal(silent.title, "Stopped by you");
  assert.equal(snapshotText(silent), "This turn was stopped. Tell the worker what to do next.");
  assert.match(render(silent), /This turn was stopped\. Tell the worker what to do next\./);
  assert.equal(openFor(empty)?.label, "Say what next");
  assert.equal(questionLine(empty).text, `${empty.key} was stopped`);
});

test("a saved plan asks to be shown again, and saved questions keep the step flow", () => {
  const saved = (kind: "plan" | "question", text: string) =>
    summary({
      state: "interrupted",
      recovery: "try-resume",
      saved: { offers: [{ id: "o", revision: 1, kind, text }], text },
      cards: [{ ref: "o:1", kind, hidden: false, at: 5 }],
    });
  const plan = render(must(cardsFrom([saved("plan", "# P")], [], new Map())[0]) as TaskCard);
  assert.match(plan, /Aetheris restarted after this plan was shown/);
  assert.match(plan, />Show the plan again</);
  assert.doesNotMatch(plan, />Approve plan<|>Decline</);
  const lettered = summary({
    state: "interrupted",
    recovery: "try-resume",
    saved: {
      offers: [],
      reply: { id: "r", revision: 1 },
      text: "3. **Pick a style**\nA. First — does one\nB. Second — does two\n",
    },
    cards: [{ ref: "r:1", kind: "reply", hidden: false, at: 5 }],
  });
  const flow = render(must(cardsFrom([lettered], [], new Map())[0]) as TaskCard);
  assert.match(flow, /Question (<!-- -->)?1(<!-- -->)? of/);
  assert.match(flow, />Close as done</);
});

test("crew state words and avatar statuses follow the group", () => {
  assert.deepEqual(crewState(withOffers(summary(), offer("o"))), {
    word: "Waiting on you",
    status: "waiting",
  });
  assert.equal(crewState(summary()).status, "working");
  assert.equal(crewState(summary({ state: "completed" })).status, "idle");
});

test("accessible names expose the key and crewmate, and the row adds title and state", () => {
  const task = summary({ key: "ALP-3", crew: "ar", state: "failed", brief: "Prepare changes" });
  assert.equal(crewName(task), "ALP-3, Argon");
  assert.equal(rowName(task), "ALP-3 Prepare changes · Argon · Failed");
  const asks = withOffers(
    summary({ key: "ALP-4", crew: "kr", brief: "Answer" }),
    offer("q", "question"),
  );
  assert.equal(rowName(asks), "ALP-4 Answer · Krypton · Waiting on you · Answer question");
});

test("a Tasks row's name starts with the words the row shows", () => {
  const tasks = [summary({ key: "ALP-3", brief: "Prepare changes" })];
  const groups = [{ id: "aside" as const, label: "Set aside", tasks }];
  const html = renderToStaticMarkup(
    createElement(TasksPanel, { groups, proposed: [], onOpen() {} }),
  );
  const button = html.match(/<button[^>]*aria-label="([^"]*)"[^>]*>(.*?)<\/button>/s);
  assert.ok(button);
  const [, name, row] = button;
  const shown = row.replace(/<[^>]*>/g, "").trim();
  assert.equal(shown, "ALP-3 Prepare changes");
  assert.ok(name.startsWith(shown), name);
});

test("a running task that waits reads Waiting on you; a working Ship Plan does not", () => {
  const asking = { ...withOffers(summary(), offer("p", "permission")), state: "active" as const };
  assert.equal(stateWord(asking), "Waiting on you");
  assert.match(rowName(asking), /Waiting on you · Review permission$/);
  const workflow = { issue: "Step unfinished" } as TaskSummary["workflow"];
  const shipping = summary({ workflow });
  assert.equal(attention(shipping), undefined);
  assert.equal(waitsOnUser(shipping), false);
  assert.equal(stateWord(shipping), "Active");
  assert.equal(stateWord(summary({ state: "failed", issue: "Broke" })), "Failed");
  assert.equal(stateWord(summary({ state: "interrupted" })), "Interrupted");
});

test("a waiting card shows the last message below the request, and never the request twice", () => {
  const show = (task: TaskSummary) => render(must(cardsFrom([task], [], new Map())[0]) as TaskCard);
  const saying = (text: string, kind: "permission" | "question") => {
    const task = withOffers(summary(), offer("o", kind));
    assert.ok(task.conversation);
    return { ...task, conversation: { ...task.conversation, text } };
  };
  const permission = show(saying("I looked first.", "permission"));
  // indexOf is -1 for a missing request, which would pass the order check.
  assert.match(permission, /npm test/);
  const asked = saying("I looked first.", "question");
  assert.ok(asked.conversation);
  const [question] = asked.conversation.offers;
  asked.conversation.offers = [
    { ...question, options: [{ label: "Keep both" }] } as typeof question,
  ];
  const choices = show(asked);
  assert.match(choices, /Keep both/);
  assert.ok(choices.indexOf("Keep both") < choices.indexOf("Last message"));
  assert.ok(permission.indexOf("npm test") < permission.indexOf("Why not?"));
  assert.ok(permission.indexOf("Why not?") < permission.indexOf("Last message"));
  assert.match(permission, /I looked first\./);
  assert.match(show(saying("I looked first.", "question")), /Last message/);
  // A derived question's offer is the message itself, untrimmed on one side.
  assert.doesNotMatch(show(saying("  secret worker prose\n", "question")), /Last message/);
  assert.doesNotMatch(show(saying("", "permission")), /Last message/);
});

test("crew names match the Avatar's agents", () => {
  for (const id of Object.keys(CREW_NAMES) as (keyof typeof CREW_NAMES)[]) {
    assert.equal(CREW_NAMES[id], AGENTS[id].name);
  }
});

test("the first snapshot is a baseline and emits no lines", () => {
  assert.deepEqual(activityFrom(null, [summary(), summary({ state: "completed" })], 1), []);
});

test("activityFrom reports a new task, a new offer and a finished task", () => {
  const started = summary({ crew: "ne", key: "ALP-1" });
  const asking = summary({ crew: "kr", key: "ALP-2" });
  const ending = summary({ crew: "he", key: "ALP-3" });
  const idle = summary({ crew: "rn", key: "ALP-4" });
  const prev = [started, asking, ending, idle];
  const fresh = summary({ crew: "ar", key: "ALP-5" });
  const next = [
    fresh,
    started,
    withOffers(asking, offer("p", "permission")),
    { ...ending, state: "completed" as TaskState },
    idle,
  ];
  const lines = activityFrom(prev, next, 1_000);
  assert.deepEqual(
    lines.map((l) => [l.key, l.text, l.waiting]),
    [
      ["ALP-5", "Argon started", false],
      ["ALP-2", "Krypton asks for permission", true],
      ["ALP-3", "Helium finished", false],
    ],
  );
  assert.equal(new Set(lines.map((l) => l.id)).size, lines.length);
});

test("an overlapping pair gets one quiet line, from the first key, once", () => {
  const overlap = { key: "ALP-9", files: ["a.ts", "b.ts"], more: 2 };
  const a = summary({ key: "ALP-1" });
  const b = summary({ key: "ALP-9" });
  const next = [
    { ...a, overlaps: [overlap] },
    { ...b, overlaps: [{ ...overlap, key: "ALP-1" }] },
  ];
  const lines = activityFrom([a, b], next, 1);
  assert.deepEqual(
    lines.map((l) => [l.key, l.text, l.waiting]),
    [["ALP-1", `${CREW_NAMES[a.crew]} and ALP-9 both changed a.ts, b.ts and 2 more`, false]],
  );
  assert.deepEqual(activityFrom(next, next, 2), []);
  assert.deepEqual(activityFrom(null, next, 2), []);
  assert.deepEqual(
    activityFrom([], next, 2).filter((l) => l.text.includes("both")),
    [],
  );
});

test("overlapFiles lists the files and the rest", () => {
  assert.equal(overlapFiles({ key: "X-1", files: ["a"], more: 0 }), "a");
  assert.equal(overlapFiles({ key: "X-1", files: ["a", "b"], more: 3 }), "a, b and 3 more");
});

test("an offer already seen is not reported again, a revision is", () => {
  const first = withOffers(summary({ crew: "ar" }), offer("p", "plan", 1));
  assert.deepEqual(activityFrom([first], [first], 1), []);
  const revised = withOffers(first, offer("p", "plan", 2));
  assert.deepEqual(
    activityFrom([first], [revised], 1).map((l) => l.text),
    ["Argon brought a plan"],
  );
});

test("a stopped or failed running task is reported; an already finished one is not", () => {
  const stopping = summary({ crew: "ne" });
  const failing = summary({ crew: "kr" });
  const old = summary({ state: "completed" });
  const lines = activityFrom(
    [stopping, failing, old],
    [{ ...stopping, state: "stopped" }, { ...failing, state: "failed" }, old],
    5,
  );
  assert.deepEqual(
    lines.map((l) => l.text),
    ["Neon stopped", "Krypton failed"],
  );
});

test("activity lines carry no worker text", () => {
  const task = withOffers(summary(), offer("q", "question"), offer("p", "permission"));
  const lines = activityFrom(
    [summary({ ...task, state: "active", conversation: undefined })],
    [task],
    1,
  );
  assert.ok(lines.length === 2);
  for (const line of lines)
    assert.doesNotMatch(JSON.stringify(line), /secret worker prose|npm test|Bash/);
});

test("the feed keeps the last 20 lines and fades older ones", () => {
  const line = (n: number) => ({
    id: String(n),
    key: "A-1",
    text: "x",
    at: n,
    waiting: false,
    repository: "alpha",
  });
  const lines = appendActivity(
    Array.from({ length: 19 }, (_, i) => line(i)),
    [line(19), line(20), line(21)],
  );
  assert.equal(lines.length, MAX_ACTIVITY);
  assert.equal(lines[0]?.id, "2");
  assert.equal(lines.at(-1)?.id, "21");
  assert.equal(activityOpacity(19, 20), 1);
  assert.ok(activityOpacity(0, 20) < activityOpacity(10, 20));
  assert.ok(Math.abs(activityOpacity(0, 1) - 1) < 1e-9);
});

function harness(patch: { hidden?: boolean; reduced?: boolean; moving?: boolean } = {}) {
  const state = { hidden: false, reduced: false, moving: true, ...patch };
  const calls = { raf: 0, cancel: 0, frames: 0 };
  let pending: ((now: number) => void) | undefined;
  const deps: OrbitLoopDeps = {
    raf: (callback) => {
      calls.raf += 1;
      pending = callback;
      return calls.raf;
    },
    cancel: () => {
      calls.cancel += 1;
      pending = undefined;
    },
    now: () => 99,
    isHidden: () => state.hidden,
    isReduced: () => state.reduced,
    frame: () => {
      calls.frames += 1;
      return state.moving;
    },
  };
  const tick = () => {
    const callback = pending;
    pending = undefined;
    callback?.(16);
  };
  return {
    loop: createOrbitLoop(deps),
    state,
    calls,
    tick,
    hasPending: () => pending !== undefined,
  };
}

test("the loop never requests a frame while hidden", () => {
  const h = harness({ hidden: true });
  h.loop.wake();
  h.loop.wake();
  assert.deepEqual(h.calls, { raf: 0, cancel: 0, frames: 0 });
});

test("hiding the window cancels the pending frame and a late frame schedules nothing", () => {
  const h = harness();
  h.loop.wake();
  assert.equal(h.calls.raf, 1);
  h.state.hidden = true;
  h.loop.wake();
  assert.equal(h.calls.cancel, 1);
  assert.equal(h.hasPending(), false);
  h.state.hidden = false;
  h.loop.wake();
  assert.equal(h.calls.raf, 2);
  h.state.hidden = true;
  h.tick();
  assert.equal(h.calls.raf, 2);
  assert.equal(h.calls.frames, 0);
});

test("a visible loop keeps one frame pending while something moves, and stops when nothing does", () => {
  const h = harness();
  h.loop.wake();
  h.loop.wake();
  assert.equal(h.calls.raf, 1);
  h.tick();
  assert.deepEqual([h.calls.frames, h.calls.raf], [1, 2]);
  h.state.moving = false;
  h.tick();
  assert.deepEqual([h.calls.frames, h.calls.raf], [2, 2]);
  assert.equal(h.hasPending(), false);
  h.loop.wake();
  assert.equal(h.calls.raf, 3);
});

test("reduced motion paints one settled frame per wake and requests none", () => {
  const h = harness({ reduced: true });
  h.loop.wake();
  h.loop.wake();
  assert.deepEqual(h.calls, { raf: 0, cancel: 0, frames: 2 });
});

test("switching to reduced motion drops the pending frame and repaints once", () => {
  const h = harness();
  h.loop.wake();
  h.state.reduced = true;
  h.loop.wake();
  assert.deepEqual(h.calls, { raf: 1, cancel: 1, frames: 1 });
  assert.equal(h.hasPending(), false);
});

test("stop cancels a pending frame", () => {
  const h = harness();
  h.loop.wake();
  h.loop.stop();
  h.loop.stop();
  assert.equal(h.calls.cancel, 1);
});

test("a crewmate that stops running falls home, and one that runs again does not", () => {
  const stays = summary();
  const ends = summary();
  const before = [stays, ends];
  const after = [stays, { ...ends, state: "completed" as const }];
  const out = departures(before, after, new Map());
  assert.deepEqual([...out.keys()], [ends.id]);
  assert.equal(out.get(ends.id)?.state, "completed");
  assert.deepEqual([...departures(after, before, out).keys()], []);
});

test("a crewmate missing from the next snapshot falls home with its last summary", () => {
  const gone = summary();
  assert.equal(departures([gone], [], new Map()).get(gone.id), gone);
  assert.equal(departures([summary({ state: "completed" })], [], new Map()).size, 0);
});

test("stored panel settings parse with defaults and fall back when malformed", () => {
  const defaults = {
    left: ["activity"],
    right: ["tasks"],
    hidden: [],
    scope: {},
    railsHidden: false,
  };
  assert.deepEqual(parsePanels(null), defaults);
  assert.deepEqual(parsePanels({ railsHidden: true }), { ...defaults, railsHidden: true });
  assert.deepEqual(parsePanels({ railsHidden: "yes" }), defaults);
  assert.deepEqual(parsePanels("junk"), defaults);
});

test("panels move between rails without duplicating, hide in place, and the stored model wins", () => {
  const base = parsePanels(null);
  const moved = movePanel(base, "tasks", "left", 0);
  assert.deepEqual([moved.left, moved.right], [["tasks", "activity"], []]);
  assert.deepEqual(movePanel(moved, "tasks", "left", 9).left, ["activity", "tasks"]);
  const hidden = setHidden(moved, "tasks", true);
  assert.deepEqual(railPanels(hidden, "left"), ["activity"]);
  assert.deepEqual(hidden.left, ["tasks", "activity"]);
  assert.deepEqual(setHidden(hidden, "tasks", false).hidden, []);
  const a = { backend: "pi", provider: "p", model: "m1", account: "x" };
  const b = { ...a, model: "m2" };
  assert.equal(pickModel([a, b], modelKey(b)), b);
  assert.equal(pickModel([a, b], "gone"), a);
  assert.equal(pickModel([], "gone"), undefined);
});

const option = (
  backend: ModelOption["backend"],
  patch: Partial<ModelOption> = {},
): ModelOption => ({
  backend,
  provider: "offline",
  model: "demo",
  account: "fixture",
  label: `Fixture · ${backend}`,
  roles: ["worker", "first-mate"],
  interventions: [],
  resume: true,
  workflow: false,
  ...patch,
});
const connection = (...options: ModelOption[]): Connection => ({
  backend: options[0]?.backend ?? "pi",
  options,
});

test("questions prefer the exact selected worker then fall back only to eligible workers", () => {
  const proposal = { repositoryId: crypto.randomUUID(), brief: "Explain" };
  const selection = { backend: "claude", provider: "p", model: "m", account: "a" } as const;
  const choose = (...models: ModelOption[]) =>
    questionTask(
      models.map((m) => connection(m)),
      selection,
      proposal,
    );
  const selected = option("claude", selection);
  const others = [option("antigravity"), option("claude", { roles: ["first-mate"] })];
  assert.throws(() => choose(...others), /Connect a Pi or Claude/);
  assert.throws(() => choose(), /Connect/);
  const workers = [
    ...others,
    option("pi"),
    { ...selected, account: "other" },
    { ...selected, provider: "other" },
    { ...selected, model: "other" },
  ];
  const expected = { ...proposal, ...selection, readOnly: true };
  assert.deepEqual(choose(...workers, selected), expected);
  assert.equal(choose(...workers).backend, "pi");
});

test("questionLine follows the task with status words and never the answer", () => {
  const base = { readOnly: true, crew: "ar", key: "APP-14", repository: "beta" } as const;
  const running = summary(base);
  assert.deepEqual(questionLine(running), {
    text: "Argon is reading beta (APP-14)…",
    showCard: false,
    failed: false,
  });
  const conversation = { ...withOffers(running).conversation, text: "secret answer", offers: [] };
  const answered = { ...running, conversation } as TaskSummary;
  assert.deepEqual(questionLine(answered), {
    text: "Argon answered (APP-14)",
    showCard: true,
    failed: false,
  });
  const saved = {
    ...running,
    state: "interrupted" as TaskState,
    answer: "secret answer",
    saved: { offers: [], reply: { id: "r", revision: 1 }, text: "secret answer" },
  };
  assert.equal(questionLine(saved).showCard, true);
  const old = { ...running, state: "interrupted" as TaskState };
  assert.deepEqual(questionLine(old), {
    text: "APP-14 was cut off",
    showCard: false,
    failed: false,
  });
  assert.match(questionLine({ ...old, answer: "kept" }).text, /answered/);
  const cut = { ...old, cards: [{ ref: "end:1", kind: "end" as const, hidden: false, at: 1 }] };
  assert.equal(questionLine(cut).showCard, true);
  assert.equal(questionLine({ ...running, state: "completed" }).showCard, false);
  assert.match(questionLine({ ...running, state: "completed" }).text, /answered/);
  assert.equal(questionLine({ ...running, state: "stopped" }).text, "APP-14 was dropped");
  const promoted = { ...old, readOnly: false, state: "active" as TaskState };
  assert.deepEqual(questionLine(promoted), {
    text: "APP-14 continues as an editing task",
    showCard: false,
    failed: false,
  });
  const failed = questionLine({ ...cut, state: "failed", issue: "Sign in again." });
  assert.deepEqual([failed.text, failed.failed, failed.showCard], ["Sign in again.", true, true]);
  for (const task of [running, answered, saved])
    assert.doesNotMatch(questionLine(task).text, /secret/);
});

test("a failure with a saved card waits on the user with its cause", () => {
  const known = summary({
    state: "failed",
    issue: "The usage limit was reached.",
    cards: [{ ref: "end:1", kind: "end", hidden: false, at: 5 }],
  });
  const old = summary({ state: "failed" });
  assert.deepEqual(
    groupTasks([known, old], 0).map((g) => [g.id, g.tasks.map((t) => t.id)]),
    [["waiting", [known.id]]],
  );
  const cards = cardsFrom([known, old], [], new Map());
  assert.deepEqual(
    cards.map((c) => [c.kind, c.word, c.kind === "failure" && c.cause]),
    [["failure", "failed", "The usage limit was reached."]],
  );
  assert.equal(snapshotText(cards[0] as TaskCard), "The usage limit was reached.");
  // A failed reader keeps its saved answer, with the cause above it.
  const reader = { ...known, readOnly: true, answer: "Kept" };
  const [card] = cardsFrom([reader], [], new Map()) as TaskCard[];
  const html = render(must(card));
  assert.ok(html.indexOf("usage limit") < html.indexOf("Kept"));
  assert.match(html, />Finish task</);
});

test("a failure card offers Continue only when a session was saved", () => {
  for (const recovery of ["try-resume", "missing-reference"] as const) {
    const task = summary({
      state: "failed",
      issue: "The usage limit was reached.",
      recovery,
      cards: [{ ref: "end:1", kind: "end", hidden: false, at: 5 }],
    });
    const html = render(cardsFrom([task], [], new Map())[0] as TaskCard);
    const saved = recovery === "try-resume";
    assert.equal(/>Continue<\/button>/.test(html), saved);
    assert.equal(html.includes("this task cannot continue"), !saved);
    assert.match(html, /The usage limit was reached\./);
    assert.match(html, />Drop task<\/button>/);
    // Drop only: a failed task is not offered Close.
    assert.doesNotMatch(html, />Close as done<\/button>/);
  }
});

test("activity announces a result once and marks a failure as waiting", () => {
  const running = summary({ crew: "ne" });
  const diff = (added: number) => ({
    files: [{ path: "a", added, removed: 0 }],
    more: 0,
    added,
    removed: 0,
    git: { ahead: false, dirty: true, pushed: false },
  });
  const turn = (id: string) => ({
    ...running,
    conversation: { ...withOffers(running).conversation, offers: [], reply: { id, revision: 1 } },
  });
  const said = (before: TaskSummary, after: TaskSummary) =>
    activityFrom([before], [after], 1).filter((l) => l.text === "Neon has work ready" && l.waiting)
      .length;
  const early = turn("r1") as TaskSummary;
  const ready = { ...early, diff: diff(1) };
  assert.equal(said(running, early), 0);
  assert.equal(said(early, ready), 1);
  assert.equal(said(ready, { ...ready, diff: diff(2) }), 0);
  assert.equal(said(ready, { ...turn("r2"), diff: diff(2) } as TaskSummary), 1);
  // Closing the task removes the card: nothing new to say.
  assert.equal(said(ready, { ...running, state: "completed", diff: diff(1) }), 0);
  const merged = { ...ready, merged: "main" };
  const news = (before: TaskSummary) => activityFrom([before], [merged], 1).map((l) => l.text);
  assert.deepEqual(news(ready), ["Neon's work was merged"]);
  assert.deepEqual(news(merged), []);
  const failed = activityFrom([running], [{ ...running, state: "failed" }], 1);
  assert.deepEqual(
    failed.map((l) => [l.text, l.waiting]),
    [["Neon failed", true]],
  );
});

test("activityFrom adds one answered line per reply", () => {
  const before = summary({ readOnly: true, crew: "ar" });
  const reply = (id: string, text: string) =>
    ({
      ...before,
      conversation: {
        ...withOffers(before).conversation,
        offers: [],
        reply: { id, revision: 1 },
        text,
      },
    }) as TaskSummary;
  const first = reply("r1", "Answer one");
  const lines = activityFrom([before], [first], 1);
  assert.deepEqual(
    lines.map((l) => l.text),
    ["Argon answered"],
  );
  assert.deepEqual(activityFrom([first], [first], 2), []);
  assert.equal(activityFrom([first], [reply("r2", "Answer two")], 3).length, 1);
  assert.deepEqual(activityFrom([before], [reply("r1", "")], 4), []);
});

test("the worker is the first worker option; Forge takes the first that supports workflow", () => {
  const pi = option("pi");
  const claude = option("claude", { workflow: true });
  const connections = [connection(pi), connection(claude)];
  assert.deepEqual(chooseWorker(connections, "ordinary"), { option: pi, mode: "ordinary" });
  assert.deepEqual(chooseWorker(connections, "forge"), { option: claude, mode: "forge" });
});

test("a Forge proposal never falls back and preferences require an exact match", () => {
  const pi = option("pi");
  const claude = option("claude", { workflow: true });
  const available = [connection(pi), connection(claude)];
  assert.equal(chooseWorker([connection(pi)], "forge"), undefined);
  assert.equal(chooseWorker(available, "forge", pi), undefined);
  assert.equal(chooseWorker(available, "ordinary", { ...claude, account: "gone" }), undefined);
  assert.deepEqual(chooseWorker(available, "ordinary", claude), {
    option: claude,
    mode: "ordinary",
  });
});

test("workerModel accepts only a strict Selection or Automatic without changing existing settings", () => {
  const worker = { backend: "pi", provider: "offline", model: "demo", account: "second" };
  const write = (value: unknown) => settingWrite.safeParse({ key: "workerModel", value });
  assert.equal(settingKey.parse("workerModel"), "workerModel");
  assert.ok(write(worker).success);
  assert.ok(write(null).success);
  for (const malformed of [
    undefined,
    "pi",
    { ...worker, provider: "" },
    { ...worker, token: "key" },
  ]) {
    assert.equal(write(malformed).success, false);
    assert.equal(parseWorkerPreference(malformed), "unreadable");
  }
  assert.deepEqual(parseWorkerPreference(worker), worker);
  assert.equal(parseWorkerPreference(null), null);
  assert.ok(
    settingWrite.safeParse({ key: "firstMateModel", value: modelKey({ ...worker, backend: "pi" }) })
      .success,
  );
  assert.equal(
    settingWrite.safeParse({ key: "firstMateModel", value: "X".repeat(16_384) }).success,
    false,
  );
});

test("initialWorkerSelection keeps a draft override or exact saved identity, never substitutes an unreadable default", () => {
  const first = option("pi");
  const saved = option("pi", { account: "second" });
  const compatible = option("claude", { workflow: true });
  const connections = [connection(first, saved), connection(compatible)];
  const { backend, provider, account, model } = saved;
  const preference = { backend, provider, account, model };
  const chosen = initialWorkerSelection(connections, preference);
  assert.deepEqual(chosen, preference);
  assert.equal(chooseWorker(connections, "ordinary", chosen)?.option, saved);
  assert.equal(chooseWorker(connections, "forge", chosen), undefined);
  assert.equal(initialWorkerSelection(connections, preference, first), first);
  assert.equal(initialWorkerSelection(connections, "unreadable", compatible), compatible);
  assert.equal(initialWorkerSelection(connections, "unreadable"), undefined);
  assert.equal(initialWorkerSelection(connections, null), first);
  assert.equal(initialWorkerSelection(connections, null, undefined, "forge"), compatible);
  assert.equal(initialWorkerSelection([], null), undefined);
  const missing = { ...preference, account: "removed" };
  assert.equal(initialWorkerSelection(connections, missing), missing);
  assert.equal(chooseWorker(connections, "ordinary", missing), undefined);
});

test("findingsDraft leaves editable prompt space and carries only its displayed answer", () => {
  const task = summary({
    readOnly: true,
    brief: "Where is auth?",
    answer: "NOT DISPLAYED",
    findings: { repositoryId: "r", base: "pinned", selection: option("pi") },
  });
  assert.equal(findingsDraft(task, " "), undefined);
  assert.equal(findingsDraft({ ...task, findings: undefined }, "Verified"), undefined);
  const draft = findingsDraft(task, "Verified ".repeat(20_000));
  assert.ok(draft?.origin?.trimmed);
  assert.equal(draft.mode, "ordinary");
  assert.equal(draft.base, "pinned");
  assert.match(
    draft.brief,
    /^\n\nQuestion:\nWhere is auth\?\n\nFindings \(reference only\):\nVerified/,
  );
  assert.doesNotMatch(draft.brief, /NOT DISPLAYED/);
  assert.ok(draft.brief.length <= taskBriefLimit - 1000);
  // A whole ticket stays; only a question past half the limit is cut, and that is said.
  const whole = findingsDraft({ ...task, brief: "q".repeat(9000) }, "Verified");
  assert.ok(whole?.brief.includes("q".repeat(9000)) && !whole.origin?.trimmed);
  const long = findingsDraft({ ...task, brief: "q".repeat(100_000) }, "Verified");
  assert.ok(long?.origin?.trimmed && long.brief.length <= taskBriefLimit);
});

test("options that cannot work are skipped and no worker gives undefined", () => {
  const reviewer = option("pi", { roles: ["first-mate"] });
  assert.equal(chooseWorker([connection(reviewer)], "ordinary"), undefined);
  assert.equal(chooseWorker([], "forge"), undefined);
  const worker = option("claude");
  assert.equal(chooseWorker([connection(reviewer, worker)], "ordinary")?.option, worker);
});

test("the next key follows the repository's task count and the next crewmate rotates through five", () => {
  assert.equal(nextKey({ prefix: "PAY", tasks: 0 }), "PAY-1");
  assert.equal(nextKey({ prefix: "PAY", tasks: 6 }), "PAY-7");
  assert.deepEqual([0, 1, 2, 3, 4, 5, 11].map(nextCrew), [
    "he",
    "ne",
    "ar",
    "kr",
    "rn",
    "he",
    "ne",
  ]);
});

test("proposed rows carry the next key and crewmate and skip a repository that left", () => {
  const repository = {
    id: "r1",
    name: "payroll",
    path: "/x",
    prefix: "PAY",
    tasks: 2,
    branch: null,
    actionPermissionMode: "ask",
  } as const;
  const proposal = (id: number, repositoryId: string, brief: string): Proposal => ({
    id,
    repositoryId,
    repository: "payroll",
    brief,
    mode: "ordinary",
    question: brief,
  });
  assert.deepEqual(
    proposedRows(
      [proposal(1, "r1", "Add CSV\nmore"), proposal(2, "gone", "Lost")],
      [repository],
      7,
    ),
    [{ id: 1, key: "PAY-3", title: "Add CSV", crew: "ar" }],
  );
});

test("a drafted line names the key and carries no proposal text", () => {
  assert.deepEqual(draftedLine("PAY-3", "payroll", 4, 1000), {
    id: "1000:draft:4",
    key: "Xe",
    text: "drafted PAY-3",
    at: 1000,
    waiting: false,
    repository: "payroll",
  });
});

// ---- Cards -----------------------------------------------------------------------------------

const withReply = (task: TaskSummary, patch: Partial<TaskSummary> = {}): TaskSummary => ({
  ...task,
  ...patch,
  conversation: {
    session: { taskId: task.id, backend: "pi", sessionId: "s", generation: 1 },
    offers: [],
    reply: { id: "r1", revision: 1 },
    text: "worker prose",
    checkSession: false,
  },
});
const diff = {
  files: [{ path: "a.ts", added: 2, removed: 1 }],
  more: 0,
  added: 2,
  removed: 1,
  git: { ahead: false, dirty: true, pushed: false },
};
function must<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
const kinds = (tasks: TaskSummary[], seen = new Map<string, number>()) =>
  cardsFrom(tasks, [], seen).map((c) => c.kind);
function render(card: TaskCard) {
  const api = {
    sent: false,
    revised: false,
    thread: [],
    answered() {},
    open() {},
    reviewChanges() {},
    autoAllow() {},
    draft: {},
    edit() {},
  };
  return renderToStaticMarkup(
    createElement(CardBody, { card, api: { ...api, draftFromFindings() {} }, chat: false }),
  );
}
/** A delivered task after a relaunch: its report card is open and no session is live. */
function delivered(patch: Partial<TaskSummary> = {}, hidden = false): TaskSummary {
  return summary({
    state: "interrupted",
    recovery: "try-resume",
    diff,
    saved: { offers: [], reply: { id: "r1", revision: 1 }, text: "Saved report" },
    cards: [{ ref: "r1:1", kind: "reply", hidden, at: 5 }],
    ...patch,
  });
}

test("a merged task says so on its result card and on any other card", () => {
  const head = (patch: Partial<TaskSummary>) => {
    const [card] = cardsFrom([delivered({ merged: "main", ...patch })], [], new Map());
    assert.ok(card && card.kind !== "proposal");
    return [card.kind, render(card).split("merged into main").length - 1];
  };
  // Twice on a result: the head and its title.
  assert.deepEqual(head({}), ["result", 2]);
  assert.deepEqual(head({ diff: undefined }), ["check-in", 1]);
});

/** A result card's markup for a report's words and what GitHub said. */
function resultCard(text: string, pull?: PullRequest) {
  const saved = { offers: [], reply: { id: "r1", revision: 1 }, text };
  const [card] = cardsFrom([delivered({ saved, pull })], [], new Map());
  assert.ok(card?.kind === "result");
  return render(card);
}
const TICK = "M5 12l5 5 9-10";

test("T10: a pull request the report only mentions reads as stated, with no tick", () => {
  for (const text of [
    "Follows up PR #12.",
    "I did not open a pull request. PR #12 already covers this.",
  ]) {
    const html = resultCard(text);
    assert.ok(html.includes("PR #12 · as stated"), text);
    assert.ok(!html.includes(TICK));
    assert.ok(!html.includes("PR #12 open"));
  }
  const html = resultCard("2 commits. See `npm test` (3 pass).");
  assert.match(html, /<b>2<\/b> commits as stated/);
  assert.match(html, /<b>3<\/b> tests as stated/);
});

test("a pull request GitHub reports shows its state, checks and review", () => {
  const reported = "Opened https://github.com/o/r/pull/12. CI unknown.";
  const pull: PullRequest = {
    number: 57,
    url: "https://github.com/o/r/pull/57",
    state: "open",
    checks: "passed",
  };
  const states = [
    ["open", true],
    ["draft", true],
    ["merged", true],
    ["closed", false],
  ] as const;
  for (const [state, ticked] of states) {
    const html = resultCard(reported, { ...pull, state });
    assert.ok(html.includes(`PR #57 ${state}`), state);
    assert.equal(html.includes(TICK), ticked, state);
    // Its number and link come from GitHub alone, and the report's word on CI is gone.
    assert.ok(html.includes("Open pull request #57"));
    assert.ok(!html.includes("#12 · as stated"));
    assert.ok(!html.includes(">Checks<"));
  }
  const facts = [
    ["passed", "checks passed"],
    ["failed", "checks failed"],
    ["running", "checks running"],
    ["none", "no checks"],
  ] as const;
  for (const [checks, words] of facts)
    assert.ok(resultCard(reported, { ...pull, checks }).includes(words), words);
  const reviews = [
    ["approved", "approved"],
    ["changes", "changes requested"],
    ["needed", "review needed"],
  ] as const;
  for (const [review, words] of reviews)
    assert.ok(resultCard(reported, { ...pull, review }).includes(words), words);
  // Without GitHub the report's own CI note is a check.
  assert.ok(resultCard(reported).includes(">Checks<"));
});

test("each offer is one card; a plan keeps one identity across revisions", () => {
  const task = summary();
  const first = cardsFrom([withOffers(task, offer("p1", "plan"))], [], new Map());
  const revised = cardsFrom([withOffers(task, offer("p2", "plan", 3))], [], new Map());
  assert.equal(first[0]?.id, revised[0]?.id);
  assert.equal(first[0]?.kind, "plan");
  const both = cardsFrom(
    [withOffers(task, offer("q1", "question"), offer("x1", "permission"))],
    [],
    new Map(),
  );
  assert.deepEqual(
    both.map((c) => c.kind),
    ["question", "permission"],
  );
  assert.notEqual(both[0]?.id, both[1]?.id);
});

test("titles come from the offer, except a permission's, which names its task", () => {
  const task = summary({ brief: "SECRET BRIEF" });
  const planOffer = { id: "p", revision: 1, kind: "plan" as const, text: "# Add CSV\nsteps" };
  const [plan] = cardsFrom([withOffers(task, planOffer as never)], [], new Map());
  assert.equal(plan?.title, "Plan: Add CSV");
  const forgeOffer = { ...planOffer, text: "## Problem\nNotes lose dates\n## Solution\nKeep them" };
  const [forgePlan] = cardsFrom([withOffers(task, forgeOffer as never)], [], new Map());
  assert.equal(forgePlan?.title, "Plan: Notes lose dates");
  const [permission] = cardsFrom([withOffers(task, offer("x", "permission"))], [], new Map());
  assert.equal(permission?.title, "SECRET BRIEF");
  for (const c of cardsFrom([withReply(task)], [], new Map())) {
    assert.ok(!c.title.includes("SECRET"));
  }
});

/** A permission card's static markup, with its worktree. */
function permissionCard(tool: string, detail: string) {
  const task = withOffers(summary(), { id: "x", revision: 1, kind: "permission", tool, detail });
  must(task.conversation).worktree = "/work/tree";
  return render(must(cardsFrom([task], [], new Map())[0]) as TaskCard);
}
const preformatted = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`<pre class="${name}">([^<]*)</pre>`, "g"))].map((match) =>
    match[1].replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&"),
  );
const commandLine = (tool: string, input: object) =>
  preformatted(permissionCard(tool, JSON.stringify(input)), "hm-command");
const unconfirmed = /could not confirm that this stays inside/;

test("a permission card shows the command line, the complete call and the three answers", () => {
  const input = { command: "git push", description: "x".repeat(2000) };
  const html = permissionCard("Bash", JSON.stringify(input));
  assert.deepEqual(preformatted(html, "hm-command"), ["$ git push"]);
  assert.deepEqual(preformatted(html, "hm-card-text"), [JSON.stringify(input, null, 2)]);
  assert.match(html, /<p>Allow Bash\?<\/p>/);
  assert.match(html, />Deny<\/button>.*>Allow all for this task<\/button>.*>Allow<\/button>/);
  assert.match(html, /turn on <button type="button" class="hm-link">Auto-allow<\/button>/);
  assert.match(html, /every task in alpha/);
  assert.doesNotMatch(html, unconfirmed);
});

test("a card does not say to turn on Auto-allow when it is on", () => {
  const note = { repository: "alpha", on: true, onAutoAllow() {} };
  const html = renderToStaticMarkup(createElement(AutoAllowNote, note));
  assert.match(html, /Auto-allow is on for alpha\. This request came before it/);
  assert.doesNotMatch(html, /turn on/);
});

test("a path inside the worktree shows without it, only in the command line", () => {
  const inside = { file_path: "/work/tree/src/a.ts" };
  assert.deepEqual(commandLine("Edit", inside), ["Edit src/a.ts"]);
  const html = permissionCard("Edit", JSON.stringify(inside));
  assert.match(preformatted(html, "hm-card-text")[0], /\/work\/tree\/src\/a\.ts/);
  assert.match(html, unconfirmed);
  // Only an exact prefix counts.
  assert.deepEqual(commandLine("read", { path: "/work/tree-2/x" }), ["read /work/tree-2/x"]);
  assert.deepEqual(commandLine("grep", { pattern: "key", path: "/work/tree/src" }), [
    "grep key in src",
  ]);
  assert.deepEqual(commandLine("Glob", { pattern: "**/*.ts" }), ["Glob **/*.ts"]);
  assert.deepEqual(commandLine("ls", {}), []);
  assert.doesNotMatch(permissionCard("ls", "{}"), unconfirmed);
  assert.deepEqual(commandLine("WebFetch", { path: "/work/tree/a" }), []);
});

test("the headline reads only what the tool runs on", () => {
  const out = "/out/evil.txt";
  const real = "/work/tree/a";
  assert.deepEqual(commandLine("write", { path: out, file_path: real }), [`write ${out}`]);
  assert.deepEqual(commandLine("edit", { path: out, command: "npm test" }), [`edit ${out}`]);
  assert.deepEqual(commandLine("write", { path: out, pattern: "a" }), [`write ${out}`]);
  assert.deepEqual(commandLine("Write", { file_path: out, path: real }), [`Write ${out}`]);
});

test("a call that does not parse shows as it came, and Antigravity's shows indented", () => {
  // Masking can cut the JSON; the fixture and older cards hold plain text.
  for (const detail of ['{"token":[masked]}', "Update notes.txt", "[1]"]) {
    const html = permissionCard("Bash", detail);
    assert.deepEqual(preformatted(html, "hm-command"), []);
    assert.deepEqual(preformatted(html, "hm-card-text"), [detail]);
  }
  const call = { title: "Edit a file", input: { path: "a" }, locations: [], content: [] };
  const html = permissionCard("edit", JSON.stringify(call));
  assert.deepEqual(preformatted(html, "hm-command"), []);
  assert.deepEqual(preformatted(html, "hm-card-text"), [JSON.stringify(call, null, 2)]);
  assert.doesNotMatch(html, unconfirmed);
  const proto = permissionCard("Bash", '{"__proto__":{"hidden":true},"command":"ls"}');
  assert.match(preformatted(proto, "hm-card-text")[0], /"__proto__"/);
});

test("a call with a masked part says so above the command", () => {
  const hidden = "Part of this call is hidden.";
  for (const command of [
    "token='$(rm -rf build)' ls",
    "curl -H 'Bearer abc.def'",
    "cat /Users/me/.ssh/id_ed25519",
    "printf '-----BEGIN RSA PRIVATE KEY-----' > k && rm -rf build",
  ]) {
    const html = permissionCard("Bash", displayText(JSON.stringify({ command })));
    const said = html.indexOf(hidden);
    assert.ok(said >= 0 && said < html.indexOf("<pre"), command);
  }
  assert.ok(!permissionCard("Bash", displayText('{"command":"git push"}')).includes(hidden));
});

test("characters that hide or turn text are shown as escapes", () => {
  const hidden = "\u202e\u00a0\u3164\u2028\ufe0f\u{e0041}";
  const escaped = "\\u{202e}\\u{00a0}\\u{3164}\\u{2028}\\u{fe0f}\\u{e0041}";
  const html = permissionCard("Bash", JSON.stringify({ command: `ls ${hidden}\n\tdone\r` }));
  assert.deepEqual(preformatted(html, "hm-command"), [`$ ls ${escaped}\n\tdone\\u{000d}`]);
  assert.ok(preformatted(html, "hm-card-text")[0].includes(`ls ${escaped}\\n\\tdone\\r`));
  assert.deepEqual(preformatted(permissionCard("Bash", `raw ${hidden}`), "hm-card-text"), [
    `raw ${escaped}`,
  ]);
  assert.match(permissionCard("run\u202e", "x"), /Allow run\\u\{202e\}\?/);
});

test("permission cards hide the deny field on Antigravity", () => {
  const task = summary({ backend: "antigravity" });
  const [card] = cardsFrom([withOffers(task, offer("x", "permission"))], [], new Map());
  assert.equal(card?.kind === "permission" && card.messageable, false);
  const [other] = cardsFrom([withOffers(summary(), offer("x", "permission"))], [], new Map());
  assert.equal(other?.kind === "permission" && other.messageable, true);
});

test("an idle reply is a check-in, or a result with a diff or reported delivery", () => {
  assert.deepEqual(kinds([withReply(summary())]), ["check-in"]);
  const [answer] = cardsFrom([withReply(summary({ readOnly: true, diff }))], [], new Map());
  assert.equal(answer.kind, "check-in");
  assert.equal(answer.title, "Helium answered");
  assert.deepEqual(kinds([withReply(summary({ diff }))]), ["result"]);
  const delivery = (status: "planned" | "reported" | "verified") => ({
    phase: "ship-plan" as const,
    helpers: [],
    steps: [],
    delivery: { mode: "pr" as const, status },
  });
  assert.deepEqual(kinds([withReply(summary({ workflow: delivery("planned") }))]), ["check-in"]);
  assert.deepEqual(kinds([withReply(summary({ workflow: delivery("reported") }))]), ["result"]);
  assert.deepEqual(kinds([withReply(summary({ workflow: delivery("verified") }))]), ["result"]);
});

test("a finished task without an open card has no card", () => {
  assert.deepEqual(kinds([summary({ state: "completed" })]), []);
  assert.deepEqual(kinds([summary({ state: "stopped" })]), []);
  assert.deepEqual(kinds([summary({ state: "active", diff })]), []);
  assert.deepEqual(kinds([summary({ state: "completed", diff })]), []);
});

test("offers beat replies, and a plain running task has no card", () => {
  const task = withReply(summary());
  const both = {
    ...task,
    conversation: { ...must(task.conversation), offers: [offer("p", "plan")] },
  };
  assert.deepEqual(kinds([both]), ["plan"]);
  assert.deepEqual(kinds([summary()]), []);
});

test("order: proposals, waiting oldest first, results newest first", () => {
  const proposal = (id: number) =>
    ({
      id,
      question: "q",
      repositoryId: "r",
      repository: "alpha",
      brief: `b${id}`,
      mode: "ordinary",
    }) as Proposal;
  const a = withOffers(summary(), offer("a"));
  const b = withOffers(summary(), offer("b"));
  const r1 = withReply(summary({ diff }));
  const r2 = withReply(summary({ diff }));
  // `list()` is newest first.
  const tasks = [r2, b, r1, a];
  const cards = cardsFrom(tasks, [proposal(1), proposal(2)], new Map());
  assert.deepEqual(
    cards.map((c) => (c.kind === "proposal" ? `p${c.proposal.id}` : c.task.id)),
    ["p2", "p1", a.id, b.id, r2.id, r1.id],
  );
});

test("seen decides the order once ids have appeared", () => {
  const a = withOffers(summary(), offer("a"));
  const b = withOffers(summary(), offer("b"));
  const r1 = withReply(summary({ diff }));
  const r2 = withReply(summary({ diff }));
  const first = cardsFrom([r2, b, r1, a], [], new Map());
  const seen = new Map<string, number>();
  for (const [i, card] of first.entries()) seen.set(card.id, i);
  // b was seen before a, r1 after r2.
  seen.set(must(first[1]).id, 5);
  seen.set(must(first[0]).id, 6);
  const order = cardsFrom([r2, b, r1, a], [], seen).map((c) => (c as TaskCard).task.id);
  assert.deepEqual(order.slice(0, 2), [b.id, a.id]);
  // An unseen id counts as newest: last among waiting, first among results.
  const fresh = withOffers(summary(), offer("c"));
  const newest = withReply(summary({ diff }));
  const later = cardsFrom([newest, fresh, r2, b, r1, a], [], seen).map(
    (c) => (c as TaskCard).task.id,
  );
  assert.equal(later[2], fresh.id);
  assert.equal(later[3], newest.id);
});

test("markSeen keeps the first time, and a saved card brings its own", () => {
  const task = withReply(summary({ diff }));
  const [card] = cardsFrom([task], [], new Map());
  const [stored] = cardsFrom([delivered()], [], new Map());
  assert.equal(markSeen(new Map(), [must(stored)], 10).get(must(stored).id), 5);
  const seen = markSeen(new Map(), [must(card)], 10);
  markSeen(seen, [must(card)], 99);
  assert.equal(seen.get(must(card).id), 10);
});

test("a result for a new turn is a new card", () => {
  const task = summary({ diff });
  const one = cardsFrom([withReply(task)], [], new Map())[0];
  const two = cardsFrom(
    [
      {
        ...withReply(task),
        conversation: { ...must(withReply(task).conversation), reply: { id: "r2", revision: 1 } },
      },
    ],
    [],
    new Map(),
  )[0];
  assert.notEqual(one?.id, two?.id);
});

test("the delivery label says what Git holds", () => {
  const label = (git: (typeof diff)["git"] & { branch?: string }) =>
    deliveryLabel({ ...diff, git });
  const at = { ahead: false, dirty: false, pushed: false };
  assert.equal(deliveryLabel(undefined), "result");
  assert.equal(deliveryLabel(undefined, "main"), "merged into main");
  assert.equal(label(at), "result");
  assert.equal(
    deliveryLabel({ ...diff, git: { ...at, dirty: false } }, "main"),
    "merged into main",
  );
  assert.equal(
    deliveryLabel({ ...diff, git: { ...at, dirty: true } }, "main"),
    "merged into main · uncommitted changes",
  );
  assert.equal(label(at), "result");
  assert.equal(label({ ...at, branch: "notes" }), "result");
  assert.equal(label({ ...at, dirty: true }), "uncommitted");
  assert.equal(label({ ...at, ahead: true }), "commits on no branch");
  assert.equal(label({ ...at, ahead: true, branch: "notes" }), "branch notes");
  assert.equal(label({ ...at, ahead: true, branch: "notes", pushed: true }), "pushed · notes");
  assert.equal(
    label({ ahead: true, dirty: true, branch: "notes", pushed: true }),
    "pushed · notes · uncommitted changes",
  );
  assert.equal(
    label({ ...at, ahead: true, dirty: true, branch: "notes" }),
    "branch notes · uncommitted changes",
  );
  assert.equal(
    label({ ...at, ahead: true, dirty: true }),
    "commits on no branch · uncommitted changes",
  );
});

test("a result card totals every file and marks only images-only results", () => {
  const card = (patch: Partial<TaskSummary>) => {
    const [first] = cardsFrom([withReply(summary(patch))], [], new Map());
    assert.ok(first?.kind === "result");
    return first;
  };
  // Delivered, with no diff yet: Git has not said anything.
  const early = card({
    workflow: {
      phase: "ship-plan",
      helpers: [],
      steps: [],
      delivery: { mode: "local", status: "verified" },
    },
  });
  assert.equal(early.imagesOnly, false);
  assert.equal(early.delivery, "result");
  const api = {
    sent: false,
    revised: false,
    thread: [],
    answered() {},
    open() {},
    reviewChanges() {},
    autoAllow() {},
    draft: {},
    edit() {},
  };
  assert.match(
    renderToStaticMarkup(
      createElement(CardBody, {
        card: early,
        api: { ...api, draftFromFindings() {} },
        chat: false,
      }),
    ),
    />Review changes</,
  );
  const many = card({ diff: { ...diff, more: 6, added: 153, removed: 4 } });
  assert.deepEqual([many.diff?.added, many.diff?.removed, many.imagesOnly], [153, 4, false]);
  const replied = withReply(summary());
  const [images] = cardsFrom(
    [
      {
        ...replied,
        conversation: {
          ...must(replied.conversation),
          attachments: [
            {
              kind: "image",
              id: "a".repeat(64),
              format: "png",
              name: "o.png",
              width: 1,
              height: 1,
            },
          ],
        },
      },
    ],
    [],
    new Map(),
  );
  assert.ok(images?.kind === "result");
  assert.equal(images.imagesOnly, true);
  assert.equal(images.delivery, "result");
});

test("result cards list finished steps and snapshots never include a brief", () => {
  const task = withReply(
    summary({
      diff,
      workflow: {
        phase: "forge",
        helpers: [],
        steps: [
          { name: "Check", status: "done" },
          { name: "Review", status: "skipped" },
        ],
      },
    }),
  );
  const [card] = cardsFrom([task], [], new Map());
  assert.equal(snapshotText(card as TaskCard), "worker prose");
});

test("ages round down and never run from a timer", () => {
  assert.equal(ageLabel(0), "now");
  assert.equal(ageLabel(59_999), "now");
  assert.equal(ageLabel(2 * 60_000 + 5), "2m");
  assert.equal(ageLabel(3 * 3_600_000), "3h");
  assert.equal(ageLabel(49 * 3_600_000), "2d");
  assert.equal(ageLabel(-5), "now");
});

// ---- Focus and settings ------------------------------------------------------------------------

test("focusFirst keeps order inside each side and never drops items", () => {
  const items = [
    { n: 1, r: "a" },
    { n: 2, r: "b" },
    { n: 3, r: "a" },
    { n: 4, r: "c" },
  ];
  assert.deepEqual(
    focusFirst(items, "b", (i) => i.r).map((i) => i.n),
    [2, 1, 3, 4],
  );
  assert.deepEqual(
    focusFirst(items, null, (i) => i.r).map((i) => i.n),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    focusFirst(items, "zzz", (i) => i.r).map((i) => i.n),
    [1, 2, 3, 4],
  );
});

test("only another repository dims, and only while a focus is set", () => {
  assert.equal(isDimmed(null, "alpha"), false);
  assert.equal(isDimmed("alpha", "alpha"), false);
  assert.equal(isDimmed("alpha", "beta"), true);
});

test("what waits is what Home counts, one ref for each arrival", () => {
  const reply = { id: "r", revision: 1 };
  const cut = summary({
    readOnly: true,
    answer: "Saved",
    state: "interrupted",
    saved: { offers: [], reply, text: "Saved" },
    cards: [{ ref: "end:1", kind: "end", hidden: false, at: 5 }],
  });
  const reviewing = (id: string) =>
    summary({ conversation: { offers: [], review: { id, revision: 1 } } as never });
  const review = reviewing("a");
  const tasks = [
    summary(),
    summary({ state: "completed" }),
    withOffers(summary(), offer("p", "permission"), offer("q", "question")),
    summary({ state: "interrupted", saved: { offers: [offer("s", "question")], text: "" } }),
    summary({
      state: "starting",
      saved: { offers: [offer("x", "question")], text: "" },
    }),
    summary({ state: "awaiting-input" }),
    withReply(summary()),
    delivered({}, true),
    cut,
    review,
  ];
  assert.equal(waiting(tasks).tasks, countTasks(tasks).waiting);
  const refs = (task: TaskSummary) => waiting([task]).cards;
  assert.deepEqual(refs(tasks[2]), [`${tasks[2].id}:p:1`, `${tasks[2].id}:q:1`]);
  assert.deepEqual(refs(tasks[3]), [`${tasks[3].id}:s:1`]);
  assert.deepEqual(refs(tasks[4]), []);
  assert.deepEqual(refs(tasks[5]), [`${tasks[5].id}:session`]);
  assert.deepEqual(refs(cut), [`${cut.id}:end:1`]);
  assert.deepEqual(refs(review), [`${review.id}:review:a:1`]);
  // A review that replaces another one is a new arrival.
  assert.notDeepEqual(refs({ ...review, conversation: reviewing("b").conversation }), refs(review));
  // A check-in that turns into its result keeps its ref: no second arrival.
  const task = withReply(summary());
  assert.deepEqual(refs({ ...task, diff }), refs(task));
});

test("countTasks splits waiting, working and idle", () => {
  const waiting = summary({
    conversation: { offers: [{ id: "o", kind: "question", revision: 1 }] } as never,
  });
  const counts = countTasks([summary(), summary({ state: "completed" }), waiting]);
  assert.equal(counts.waiting + counts.working + counts.idle, 3);
  assert.equal(counts.idle, 1);
});

test("settings parse to safe values", () => {
  assert.equal(parseLabels("key"), "key");
  assert.equal(parseLabels("off"), "off");
  assert.equal(parseLabels("nope"), "model");
  assert.equal(parseLabels(undefined), "model");
  assert.equal(parseFocus("abc"), "abc");
  assert.equal(parseFocus(null), null);
  assert.equal(parseFocus(7), null);
});

test("openRecord keeps one entry per task and brings it forward", () => {
  const a = summary();
  const b = summary();
  const once = openRecord(openRecord([], a), b);
  assert.deepEqual(
    once.map((e) => e.id),
    [`record:${b.id}`, `record:${a.id}`],
  );
  const again = openRecord(once, a);
  assert.deepEqual(
    again.map((e) => e.id),
    [`record:${a.id}`, `record:${b.id}`],
  );
  assert.equal(again[0]?.title, "Do the thing");
});

test("openDraft stacks a new draft, or brings the newest one forward", () => {
  const first = openDraft([], { brief: "keep me", mode: "ordinary" }, "draft:1");
  const withRecord = openRecord(first, summary());
  const same = openDraft(withRecord, undefined, "draft:2");
  assert.equal(same.length, 2);
  assert.equal(same[0]?.id, "draft:1");
  assert.equal(openDraft([], undefined, "draft:3")[0]?.id, "draft:3");
  const more = openDraft(first, { brief: "second", mode: "forge" }, "draft:4");
  assert.deepEqual(
    more.map((e) => e.id),
    ["draft:4", "draft:1"],
  );
});

test("findings reopen their draft with the user's words, and New task stays away from them", () => {
  const origin = { source: { taskId: "t", generation: 1 }, key: "CON-1", crew: "he" as const };
  const findings = (answer: string, base: string, generation = 1) => ({
    mode: "ordinary" as const,
    base,
    brief: `\n\nQuestion:\nWhere?\n\nFindings (reference only):\n${answer}`,
    origin: { ...origin, source: { taskId: "t", generation }, trimmed: false },
  });
  const first = openDraft([], findings("old", "a"), "draft:1");
  // New task opens a blank form, never a findings draft.
  const blank = openDraft(first, undefined, "draft:2");
  assert.deepEqual(
    blank.map((e) => e.id),
    ["draft:2", "draft:1"],
  );
  assert.equal(openDraft(blank, undefined, "draft:3")[0]?.id, "draft:2");
  const [typed] = first;
  assert.ok(typed?.kind === "draft" && typed.draft);
  const words = [
    { ...typed, parked: true, draft: { ...typed.draft, brief: `Fix it${typed.draft.brief}` } },
  ];
  const [again, ...rest] = openDraft(words, findings("new", "b", 2), "draft:4");
  assert.equal(rest.length, 0);
  assert.ok(again?.kind === "draft");
  assert.equal(again.id, "draft:1");
  assert.equal(again.parked, false);
  assert.equal(again.title, "Fix it");
  assert.equal(again.draft?.brief, `Fix it${findings("new", "b").brief}`);
  assert.equal(again.draft?.base, "b");
  assert.equal(again.draft?.origin?.source.generation, 2);
  // Without the marker the user rewrote the whole brief: it stays.
  const own = [{ ...typed, draft: { ...typed.draft, brief: "All mine" } }];
  const [kept] = openDraft(own, findings("new", "b"), "draft:5");
  assert.equal(kept?.kind === "draft" && kept.draft?.brief, "All mine");
});

test("a blank New task opens on the focused, the only or the newest task's repository", () => {
  const repo = (id: string) => ({ id, name: id }) as Repository;
  const two = [repo("a"), repo("b")];
  const tasks = [summary({ repository: "gone" }), summary({ repository: "b" })];
  assert.equal(preferredRepository(two, "a", tasks), "a");
  assert.equal(preferredRepository([repo("a")], undefined, tasks), "a");
  assert.equal(preferredRepository(two, undefined, tasks), "b");
  assert.equal(preferredRepository(two, undefined, []), undefined);
});

test("the chat history holds the last two answered turns, failed ones too", () => {
  const turn = (id: number, reply: string | null, failed = false) => ({
    id,
    ask: `ask ${id}`,
    selection: { backend: "pi" as const, provider: "p", account: "a", model: "m" },
    reply,
    failed,
  });
  const turns = [turn(1, "one"), turn(2, "Lost.", true), turn(3, null)];
  assert.deepEqual(
    chatHistory(turns, (t) => t.reply ?? ""),
    [
      { ask: "ask 1", answer: "one" },
      { ask: "ask 2", answer: "(no answer)" },
    ],
  );
});

test("hiding a draft parks it at the back; hiding a record removes it", () => {
  const task = summary();
  const entries = openRecord(openDraft([], { brief: "b", mode: "ordinary" }, "draft:1"), task);
  assert.deepEqual(
    hideEntry(entries, `record:${task.id}`).map((e) => e.id),
    ["draft:1"],
  );
  const hidden = hideEntry(entries, "draft:1");
  assert.deepEqual(
    hidden.map((e) => e.id),
    [`record:${task.id}`, "draft:1"],
  );
  assert.equal(hidden[1]?.kind === "draft" && hidden[1].parked, true);
  assert.deepEqual(
    removeEntry(entries, "draft:1").map((e) => e.id),
    [`record:${task.id}`],
  );
});

test("stackItems puts entries before cards, drops records of missing tasks and shows parked drafts only behind something", () => {
  const live = summary();
  const gone = summary();
  const card = cardsFrom([withOffers(summary(), offer("q", "question"))], [], new Map())[0];
  assert.ok(card);
  const entries = openRecord(openRecord([], gone), live);
  const items = stackItems(entries, card ? [card] : [], [live]);
  assert.deepEqual(
    items.map((i) => i.id),
    [`record:${live.id}`, ...(card ? [card.id] : [])],
  );
  const parked = hideEntry(openDraft([], { brief: "x", mode: "ordinary" }, "draft:1"), "draft:1");
  assert.deepEqual(stackItems(parked, [], []), []);
  assert.deepEqual(
    stackItems(parked, card ? [card] : [], [])
      .map((i) => i.id)
      .at(-1),
    "draft:1",
  );
});

// Views sit on the card stack; only search is a modal dialog.
test("the renderer has no dialog element or showModal call outside search", () => {
  const files = readdirSync("src/renderer", { recursive: true, encoding: "utf8" }).filter(
    (f) => /\.tsx?$/.test(f) && f !== "home/Search.tsx",
  );
  for (const file of files) {
    assert.doesNotMatch(readFileSync(`src/renderer/${file}`, "utf8"), /<dialog|showModal/, file);
  }
});

test("pickArrival gives a closed stack the first fresh card, and an open one none", () => {
  const before = new Map([["a", 1]]);
  const cards = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(pickArrival({ before, cards: [{ id: "a" }], closed: true }), undefined);
  assert.equal(pickArrival({ before, cards, closed: true }), "b");
  assert.equal(pickArrival({ before, cards, closed: false }), undefined);
});

test("clampCardSize fits the stage even when the stage is smaller than the usable minimum", () => {
  const bounds = { width: 900, height: 700 };
  assert.deepEqual(clampCardSize({ width: 100, height: 100 }, bounds), { width: 420, height: 260 });
  assert.deepEqual(clampCardSize({ width: 5000, height: 5000 }, bounds), bounds);
  const normal = { width: 640, height: 480 };
  assert.deepEqual(clampCardSize(normal, bounds), normal);
  const short = { width: 390, height: 214 };
  assert.deepEqual(clampCardSize(normal, short), short);
});

// ---- Answers and records ---------------------------------------------------------------------

test("a read-only check-in is one card per task and never says answered over empty text", () => {
  const task = summary({ readOnly: true });
  const one = must(cardsFrom([withReply(task)], [], new Map())[0]) as TaskCard;
  const next = withReply(task);
  const revised = must(
    cardsFrom(
      [
        {
          ...next,
          conversation: { ...must(next.conversation), reply: { id: "r2", revision: 1 } },
        },
      ],
      [],
      new Map(),
    )[0],
  ) as TaskCard;
  assert.equal(one.id, revised.id);
  assert.notEqual(one.stamp, revised.stamp);
  const empty = withReply(task);
  const [quiet] = cardsFrom(
    [{ ...empty, conversation: { ...must(empty.conversation), text: " " } }],
    [],
    new Map(),
  );
  assert.equal(quiet?.title, "Helium is waiting for you");
});

test("an ended task with a stored answer has nothing open", () => {
  for (const state of ["completed", "stopped"] as const) {
    const task = summary({ readOnly: true, state, answer: "done" });
    assert.equal(attention(task), undefined);
    assert.deepEqual(kinds([task]), []);
  }
  assert.deepEqual(kinds([summary({ state: "interrupted", answer: "x" })]), []);
});

test("a record opened from a card remembers it, and a later plain open forgets it", () => {
  const task = summary();
  const [from] = openRecord([], task, "card:1");
  assert.equal(from?.kind === "record" && from.from, "card:1");
  const [plain] = openRecord([from as StackEntry], task);
  assert.equal(plain?.kind === "record" && plain.from, undefined);
});

const FORGE_TURN = `Two decisions before I plan.

1. **Which scope should this cover?**
   - **A. Question cards only.** What: only cards ending in a question mark. Why: smallest change. Implications: misses check-ins.
   - **B. Question and check-in cards (Recommended).** What: both card kinds. Why: forge often ends on its recommendation. Implications: slightly more false-positive risk.
   - **C. Everything.** What: every card. Why: uniform. Implications: touches results.
2. **Where should it live?**
   - **A. Home cards.** What: popup cards. Why: what you asked about. Implications: Session tab unchanged.
   - **B. Home and Session.** What: both. Why: consistent. Implications: about 30% more work.
   - **C. Session only.** What: the task record. Why: rare. Implications: leaves Home.

Why B: both kinds of turn reach the user.
Why A: it is what you named.`;

test("parseForgeQuestions reads a forge turn with bulleted bold options", () => {
  const parsed = parseForgeQuestions(FORGE_TURN);
  assert.equal(parsed?.intro, "Two decisions before I plan.");
  assert.equal(parsed?.questions.length, 2);
  const [q1, q2] = parsed?.questions ?? [];
  assert.equal(q1?.title, "Which scope should this cover?");
  assert.deepEqual(
    q1?.options.map((o) => [o.letter, o.label, o.recommended]),
    [
      ["A", "Question cards only", false],
      ["B", "Question and check-in cards", true],
      ["C", "Everything", false],
    ],
  );
  const a = q1?.options[0];
  assert.equal(a?.what, "only cards ending in a question mark");
  assert.equal(a?.why, "smallest change");
  assert.equal(a?.impl, "misses check-ins");
  assert.equal(q2?.n, 2);
  assert.equal(q1?.recommendation, "both kinds of turn reach the user");
  assert.equal(q2?.recommendation, "it is what you named");
  assert.equal(parsed?.outro, "");
});

test("parseForgeQuestions reads bare lines, open questions and a custom start", () => {
  const parsed = parseForgeQuestions(
    "3. **Pick a style**\nA. First — does one\nB. Second — does two\n4. What should it be called?\n",
  );
  assert.deepEqual(
    parsed?.questions.map((q) => [q.n, q.options.length]),
    [
      [3, 2],
      [4, 0],
    ],
  );
  const [q] = parsed?.questions ?? [];
  assert.equal(q?.title, "Pick a style");
  assert.deepEqual(q?.options[1], {
    letter: "B",
    label: "Second",
    what: "does two",
    recommended: false,
  });
});

test("parseForgeQuestions flags a recommended option from the tag or the Recommend line", () => {
  const outside = parseForgeQuestions(
    "1. Q\n   - **A. One.** (Recommended) What: x.\n   - **B. Two.** What: y.\n",
  );
  assert.deepEqual(
    outside?.questions[0]?.options.map((o) => [o.label, o.recommended]),
    [
      ["One", true],
      ["Two", false],
    ],
  );
  const line = parseForgeQuestions(
    "1. Q\n   - **A. One.** What: x.\n   - **B. Two.** What: y.\n   Recommend B: it is simpler.\n",
  );
  const [q] = line?.questions ?? [];
  assert.deepEqual(
    q?.options.map((o) => o.recommended),
    [false, true],
  );
  assert.equal(q?.recommendation, "it is simpler");
});

test("parseForgeQuestions leaves ordinary text alone", () => {
  assert.equal(parseForgeQuestions("1. do this\n2. do that\n"), undefined);
  assert.equal(parseForgeQuestions("Just a sentence?"), undefined);
  assert.equal(parseForgeQuestions("1. Q\n   - A. only one\n"), undefined);
});

test("parseForgeQuestions rejects a question with one lettered option beside a full one", () => {
  const text = "1. Which DB?\n   A. Postgres\n2. Which cache?\n   A. Redis\n   B. None\n";
  assert.equal(parseForgeQuestions(text), undefined);
});

test("parseForgeQuestions gives up when a numbered question remains after the list", () => {
  const text =
    "1. Which DB?\n   A. Postgres\n   B. SQLite\n\nNote: x\n\n2. Which cache?\n   A. Redis\n   B. None\n";
  assert.equal(parseForgeQuestions(text), undefined);
});

test("replyText writes labelled lines for a letter, text, or both", () => {
  const { questions } = parseForgeQuestions(FORGE_TURN) ?? { questions: [] };
  assert.equal(
    replyText(questions, [{ letter: "B" }, { text: "none" }]),
    "1. B — Question and check-in cards\n2. none",
  );
  assert.equal(
    replyText(questions, [{ letter: "A", text: "but keep it small" }, {}]),
    "1. A — Question cards only. but keep it small",
  );
});

test("shortForm shows letters and marks free-text-only answers", () => {
  const { questions } = parseForgeQuestions(FORGE_TURN) ?? { questions: [] };
  assert.equal(shortForm(questions, [{ letter: "B" }, { text: "none" }]), "1B · 2 ✎");
  assert.equal(shortForm(questions, [{ letter: "A", text: "x" }, {}]), "1A");
});

const PLAN = [
  "Tier L plan for `src/a/b.ts:12` and bare c.ts:3.",
  "## Problem",
  "Chat is a wall.",
  "## Solution",
  "- **Flow.** Steps through `src/a/flow.tsx`.",
  "  - nested detail",
  "- **Plan card.** Tabs.",
  "## Decisions",
  "- **Presentation only.**",
  "  - Kept: skills untouched.",
  "  - Rejected: reclassifying",
  "    the turn.",
  "  - Rejected: emitting AskUserQuestion.",
  "- Plain choice.",
  "## Phases",
  "### Phase 1: Parser",
  "Edit `lib/x.ts` and card.stamp.",
  "```md",
  "## Not a heading",
  "```",
  "### Phase 2: Card",
  "Draw it.",
  "## Acceptance criteria",
  "1. First **bold**.",
  "2. Second.",
  "Manual:",
  "- manual: Open a real plan.",
  "## Test cases",
  "| Case | Expect |",
  "|---|---|",
  "| a `x\\|y` | one |",
  "| b | two |",
  "## Probes",
  "mdast works.",
  "## Known limits",
  "None yet.",
  "## Record updates",
  "- (home) entry",
  "## Risks",
  "R",
].join("\n");

test("planSections reads a full plan into five tabs with counts and stats", () => {
  const s = planSections(PLAN);
  assert.deepEqual(
    s.tabs.map((t) => [t.id, t.count]),
    [
      ["overview", undefined],
      ["phases", 2],
      ["criteria", 3],
      ["tests", 2],
      ["decisions", 2],
    ],
  );
  assert.equal(s.tier, "L");
  assert.deepEqual(s.stats, [
    { label: "phases", value: 2 },
    { label: "criteria", value: 3 },
    { label: "tests", value: 2 },
    { label: "files", value: 4 },
    { label: "probes", value: 1 },
  ]);
  assert.deepEqual(s.files, [
    { folder: "src", files: ["src/a/b.ts", "src/a/flow.tsx"] },
    { folder: "lib", files: ["lib/x.ts"] },
    { folder: "other", files: ["c.ts"] },
  ]);
  assert.equal(s.overview.problem, "Chat is a wall.");
  assert.deepEqual(s.overview.solution, [
    { title: "Flow", text: "Steps through `src/a/flow.tsx`.\n- nested detail" },
    { title: "Plan card", text: "Tabs." },
  ]);
  assert.equal(s.overview.limits, "None yet.");
  assert.equal(s.overview.rest, "Tier L plan for `src/a/b.ts:12` and bare c.ts:3.\n## Risks\nR");
});

test("planSections splits phases, criteria, tests and decisions", () => {
  const s = planSections(PLAN);
  assert.deepEqual(
    s.phases.map((p) => [p.title, p.files]),
    [
      ["Phase 1: Parser", ["lib/x.ts"]],
      ["Phase 2: Card", []],
    ],
  );
  assert.match(s.phases[0]?.text ?? "", /## Not a heading/);
  assert.deepEqual(s.criteria, ["First **bold**.", "Second."]);
  assert.deepEqual(s.manual, ["Open a real plan."]);
  assert.deepEqual(s.tests?.header, ["Case", "Expect"]);
  assert.deepEqual(s.tests?.rows[0], ["a `x\\|y`", "one"]);
  assert.deepEqual(s.decisions[0]?.rejected, [
    "reclassifying the turn.",
    "emitting AskUserQuestion.",
  ]);
  assert.equal(s.decisions[0]?.text.includes("Rejected"), false);
  assert.equal(s.decisions[1]?.text, "Plain choice.");
});

test("planSections hides missing tabs, falls back to raw and keeps heading variants", () => {
  assert.deepEqual(
    planSections("## Problem\nA\n## Solution\nB").tabs.map((t) => t.id),
    ["overview"],
  );
  assert.equal(planSections("## Problem\nA\n## Solution\nB").overview.solution[0]?.text, "B");
  const raw = planSections(
    "## Phases\njust prose\n## Acceptance criteria\nprose\n## Tests\nprose\n## Decisions\nprose",
  );
  assert.deepEqual(
    [raw.phasesRaw, raw.criteriaRaw, raw.testsRaw, raw.decisionsRaw],
    ["just prose", "prose", "prose", "prose"],
  );
  assert.deepEqual(raw.stats, []);
  const v = planSections(
    "**Acceptance Criteria:**\n- one\n### Phases\n1. **Go.** now\n**tests:**\n- t1",
  );
  assert.deepEqual(
    [v.criteria, v.phases.map((p) => p.title), v.tests?.rows],
    [["one"], ["Go"], [["t1"]]],
  );
  assert.equal(planSections("tier m, no match. Tier S here").tier, "S");
});

test("planSections falls back to raw when prose precedes the phases or the criteria list", () => {
  const s = planSections(
    "## Phases\nIntro prose KEEPME\n### Phase 1: A\nDo A\n## Acceptance criteria\nIntro KEEPI\n- one\n",
  );
  assert.match(s.phasesRaw ?? "", /KEEPME/);
  assert.match(s.criteriaRaw ?? "", /KEEPI/);
});

test("planSections falls back to raw when prose follows the criteria list", () => {
  const s = planSections("## Acceptance criteria\n- one\n\nTRAILING note\n");
  assert.match(s.criteriaRaw ?? "", /TRAILING/);
  assert.deepEqual(s.criteria, []);
});

test("planSections keeps every input line in exactly one section", () => {
  for (const text of [
    PLAN,
    "intro\n## Phases\n### Phase 1\nx\n### Phase 2\ny\n```\n# c\n```\n## Tests\nT",
  ]) {
    const covered = planSections(text).sections.flatMap((s) => s.text.split("\n"));
    assert.deepEqual(
      covered.filter((l) => l.trim()).sort(),
      text
        .split("\n")
        .filter((l) => l.trim())
        .sort(),
    );
  }
});

const PR19_REPORT = [
  "I ran every tier L step and opened the pull request. It is not merged, and the repo has no CI.",
  "",
  "**What ships**",
  "- Branch `forge-cards` has 11 commits and is pushed.",
  "- Forge's lettered questions now step through a flow card.",
  "- AskUserQuestion option rows get letter badges.",
  "- The plan card now has a tier chip and five tabs.",
  "",
  "**Checks**",
  "- `npm run check`, `npm run lint`, `npm test` (216 pass) and `npm run test:desktop` (58 pass) all pass.",
  "",
  "**Review**",
  "- The review led to four fixes, each with a test that fails without it.",
  "",
  "**Needs your call** (these are also in the pull request description)",
  "1. **Not tried yet:** the two manual checks.",
  "2. **Steps text can become a flow:** a numbered list with lettered sub-items turns into a flow.",
  "   - a. first",
  "",
  "forge-cards: pull request https://github.com/richardochristjia/aetheris/pull/19. CI unknown. 5 need your call.",
].join("\n");

test("parseReport reads a ship-plan report", () => {
  const r = parseReport(PR19_REPORT);
  assert.deepEqual(r.pr, {
    number: 19,
    url: "https://github.com/richardochristjia/aetheris/pull/19",
  });
  assert.equal(r.branch, "forge-cards");
  assert.equal(r.commits, 11);
  assert.equal(r.ci, "none");
  assert.deepEqual(r.tests, [
    { label: "unit tests", value: 216 },
    { label: "desktop tests", value: 58 },
  ]);
  assert.equal(r.shipped.length, 4);
  assert.equal(r.calls.length, 2);
  assert.deepEqual(r.calls[0], { title: "Not tried yet", text: "the two manual checks." });
  assert.match(r.calls[1]?.text ?? "", /; a\. first$/);
  assert.match(r.review ?? "", /four fixes/);
});

test("parseReport leaves an ordinary answer as rest", () => {
  const text = "Here is the answer.\n\n- one\n- two";
  assert.deepEqual(parseReport(text), { tests: [], shipped: [], calls: [], rest: text });
  assert.deepEqual(parseReport(""), { tests: [], shipped: [], calls: [], rest: "" });
});

test("parseReport reads a local-branch report without a PR", () => {
  const r = parseReport(
    "**What shipped**\n- Added the parser.\n\n**Checks**\n- `npm test` (12 pass)",
  );
  assert.equal(r.pr, undefined);
  assert.deepEqual(r.shipped, ["Added the parser."]);
  assert.deepEqual(r.tests, [{ label: "unit tests", value: 12 }]);
});

test("parseReport strips a trailing period from the link and ignores non-https", () => {
  assert.equal(
    parseReport("Done: https://git.example.com/o/r/pulls/7.").pr?.url,
    "https://git.example.com/o/r/pulls/7",
  );
  assert.equal(parseReport("see http://example.com/o/r/pull/7").pr?.url, undefined);
});

test("helperTree nests by parent, roots a missing parent and cuts cycles", () => {
  const h = (id: number, parentId?: number) => ({
    id,
    parentId,
    name: `H${id}`,
    state: "running" as const,
  });
  const shape = (nodes: ReturnType<typeof helperTree>): unknown =>
    nodes.map((n) => [n.helper.id, shape(n.children)]);
  assert.deepEqual(shape(helperTree([h(1), h(2, 1), h(3, 2), h(4, 9)])), [
    [1, [[2, [[3, []]]]]],
    [4, []],
  ]);
  assert.deepEqual(shape(helperTree([h(1, 2), h(2, 1), h(3, 3)])), [
    [1, [[2, []]]],
    [3, []],
  ]);
});

test("parseForgeQuestions reads dash-lettered options and a bold title with context", () => {
  const parsed = parseForgeQuestions(
    [
      "**Tier L for planning:** Two choices affect the scope:",
      "",
      "1. **Should this cover Add only, or also restore Edit?** Edit opens a read-only view.",
      "   - **A — Add only (recommended):** Enable decimals in the form users can already save.",
      "   - **B — Add and Edit:** Restore an Edit entry point.",
      "2. **What decimal precision should the form accept?**",
      "   - **A — No frontend precision cap (recommended unless the backend specifies one):** Accept 0.5.",
      "   - **B — Two decimals:** Round to 0.01.",
      "",
    ].join("\n"),
  );
  const [q1, q2] = parsed?.questions ?? [];
  assert.equal(q1?.title, "Should this cover Add only, or also restore Edit?");
  assert.equal(q1?.body, "Edit opens a read-only view.");
  assert.deepEqual(
    q1?.options.map((o) => [o.letter, o.label, o.recommended, o.what]),
    [
      ["A", "Add only", true, "Enable decimals in the form users can already save"],
      ["B", "Add and Edit", false, "Restore an Edit entry point"],
    ],
  );
  assert.deepEqual(
    q2?.options.map((o) => [o.label, o.recommended]),
    [
      ["No frontend precision cap (unless the backend specifies one)", true],
      ["Two decimals", false],
    ],
  );
});

test("search matches every word in a key or title, the exact key first, then the newest", () => {
  const task = (key: string, brief: string, createdAt: number) =>
    summary({ id: key, key, brief, createdAt });
  const tasks = [
    task("AET-10", "Tidy the release notes\nwith dates", 3),
    task("AET-1", "Fix the login page", 1),
    task("AET-2", "Release checklist", 2),
  ];
  const keys = (query: string) => searchTasks(tasks, query).tasks.map((t) => t.key);
  assert.deepEqual(keys("aet-1"), ["AET-1", "AET-10"]);
  assert.deepEqual(keys("  notes RELEASE "), ["AET-10"]);
  assert.deepEqual(keys("release"), ["AET-10", "AET-2"]);
  // Only the title of a brief counts.
  assert.deepEqual(keys("dates"), []);
  assert.deepEqual(keys(""), ["AET-10", "AET-2", "AET-1"]);
  const many = Array.from({ length: 11 }, (_, i) => task(`N-${i}`, "Same", i));
  const found = searchTasks(many, "same");
  assert.equal(found.tasks.length, 8);
  assert.equal(found.tasks[0]?.key, "N-10");
  assert.equal(found.more, 3);
  const sections = [{ label: "Appearance" }, { label: "Repositories" }];
  assert.deepEqual(searchSections(sections, "repo"), [{ label: "Repositories" }]);
  assert.deepEqual(searchSections(sections, " "), []);
});

test("a pending review and an unclear wait still wait on the user", () => {
  const base = summary();
  const conversation = {
    session: { taskId: base.id, backend: "pi" as const, sessionId: "s", generation: 1 },
    offers: [],
    text: "",
  };
  const review = {
    ...base,
    conversation: {
      ...conversation,
      checkSession: false,
      review: { file: "a", url: "u" } as never,
    },
  };
  assert.equal(openFor(review)?.label, "Review in Lavish");
  const unclear = { ...base, conversation: { ...conversation, checkSession: true } };
  assert.equal(openFor(unclear)?.label, "Check session");
  assert.equal(waitsOnUser(unclear), true);
  assert.equal(openFor({ ...base, state: "awaiting-input" })?.decision, true);
});

test("a hidden delivered task with a live session shows no live strip", () => {
  const live = withReply(summary({ diff }));
  const show = (task: TaskSummary) =>
    renderToStaticMarkup(
      createElement(Session, {
        task,
        draftOf: () => ({ draft: {}, edit() {} }),
        unsent: { text: "", edit() {} },
        onAutoAllow() {},
        header: null,
        notices: null,
      }),
    );
  const working = { ...live, conversation: { ...must(live.conversation), reply: undefined } };
  assert.match(show(working), /rec-live/);
  const hidden = {
    ...live,
    cards: [{ ref: "r1:1", kind: "reply" as const, hidden: true, at: 5 }],
  };
  assert.equal(groupOf(hidden), "aside");
  assert.doesNotMatch(show(hidden), /rec-live/);
});

test("the record offers Stop during a permission, and lists the lines that wait", () => {
  const show = (
    controls: { interventions: ["steer"] | []; stop: "turn" | "session" },
    asks = true,
  ) => {
    const task = withOffers(summary(), ...(asks ? [offer("x", "permission")] : []));
    must(task.conversation).controls = controls;
    must(task.conversation).lines = ["Use the other file"];
    return renderToStaticMarkup(
      createElement(Session, {
        task,
        draftOf: () => ({ draft: {}, edit() {} }),
        unsent: { text: "first\nsecond", edit() {} },
        onAutoAllow() {},
        header: null,
        notices: null,
      }),
    );
  };
  const asking = show({ interventions: [], stop: "turn" });
  assert.match(asking, /data-unnumbered="true">Stop<\/button>/);
  // A permission has no composer, and the lines go below it: they wait for the answer.
  assert.doesNotMatch(asking, /Message the worker|Waiting lines/);
  assert.match(show({ interventions: [], stop: "session" }), />Stop session<\/button>/);
  const typing = show({ interventions: ["steer"], stop: "turn" }, false);
  assert.match(typing, /value="first second"/);
  assert.match(typing, /Use the other file<\/span><span class="muted">Waiting/);
});

test("beside a decision, the record numbers only the buttons that its card has", () => {
  const numbered = (task: TaskSummary) => {
    must(task.conversation).review = { id: "r", revision: 1 };
    const html = renderToStaticMarkup(
      createElement(Session, {
        task,
        draftOf: () => ({ draft: {}, edit() {} }),
        unsent: { text: "", edit() {} },
        onAutoAllow() {},
        onShowCard() {},
        header: null,
        notices: null,
      }),
    );
    const footer = html.slice(html.indexOf('class="hm-foot-actions"'));
    return [...footer.matchAll(/<button([^>]*)>([^<]*)/g)]
      .filter(([, attributes]) => !attributes.includes("data-unnumbered"))
      .map(([, , label]) => label);
  };
  assert.deepEqual(numbered(withOffers(summary(), offer("x", "permission"))), [
    "Deny",
    "Allow all for this task",
    "Allow",
  ]);
  assert.deepEqual(numbered(withOffers(summary())), ["Show the card", "Open Lavish review ↗"]);
});

test("a task says where it started, and a failed fetch is in its first activity line", () => {
  const stale = summary({ start: { branch: "development", from: "last-fetched" } });
  const note = "Could not fetch from the remote. Started from the last fetched development.";
  assert.equal(startNote(stale), note);
  assert.equal(
    startNote(summary({ start: { branch: "development", from: "fetched" } })),
    "Started from development.",
  );
  assert.equal(
    startNote(summary({ start: { branch: "main", from: "local" } })),
    "Started from your local main.",
  );
  assert.equal(startNote(summary()), undefined);
  const [line] = activityFrom([], [stale], 1);
  assert.equal(line.text, `${crewNames[stale.crew]} started. ${note}`);
  assert.equal(line.wrap, true);
});
