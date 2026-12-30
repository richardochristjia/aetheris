import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { git, gitFixture } from "../.harness/fixture";
import { offlineAdapter } from "../.harness/providers";
import { lavishResult } from "../src/main/lavish";
import type { SessionContext } from "../src/main/session/manager";
import { TaskRunner } from "../src/main/task-runner";
import { response, reviewRequest } from "../src/shared/contracts";
import { type Answer, answer as answerSchema } from "../src/shared/session";

const details = {
  provider: "offline",
  account: "fixture",
  model: "demo",
  backend: "claude",
  base: "main",
  brief: "Check the notes",
  mode: "forge",
} as const;
const plan = "## Problem\nLost notes\n## Solution\nKeep notes\n## Acceptance criteria\nNo loss";

test("chat-only questions and plan changes stay in the originating conversation and consume approval once", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const messages = [
    "Keep all notes?",
    plan,
    "What should change?",
    `${plan}\nAnd retain dates`,
    "Checking the work.",
  ];
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (_spec, context, text) => {
      prompts.push(text);
      context.emit({ type: "text", text: messages[prompts.length - 1] });
    }),
  ]);
  await runner.discover();
  await runner.start({ ...details, project });
  const view = () => {
    const current = runner.list()[0].conversation;
    assert.ok(current);
    return current;
  };
  const {
    session,
    offers: [question],
  } = view();
  assert.equal(question.kind, "question");
  const answer = {
    kind: "question",
    id: question.id,
    revision: question.revision,
    text: "Yes",
  } as const;
  for (const wrong of [
    { sessionId: crypto.randomUUID() },
    { generation: 2 },
    { taskId: crypto.randomUUID() },
    { backend: "pi" as const },
  ]) {
    assert.throws(
      () => runner.respond({ session: { ...session, ...wrong }, answer }),
      /no longer current/,
    );
  }
  assert.throws(
    () => runner.respond({ session, answer: { ...answer, text: "/fixture:ship-plan" } }),
    /plain text/,
  );
  runner.respond({ session, answer });
  assert.throws(() => runner.respond({ session, answer }), /expired/);
  await setImmediate();
  const old = view().offers[0];
  assert.equal(old.kind, "plan");
  const reject = { kind: "plan", id: old.id, revision: old.revision, approve: false } as const;
  runner.respond({ session, answer: reject });
  await setImmediate();
  const revision = view().offers[0];
  runner.respond({
    session,
    answer: { ...answer, id: revision.id, revision: revision.revision, text: "Retain dates" },
  });
  await setImmediate();
  const current = view().offers[0];
  assert.ok(current.kind === "plan" && current.text.includes("retain dates"));
  assert.throws(() => runner.respond({ session, answer: { ...reject, approve: true } }), /expired/);
  const approval = {
    kind: "plan",
    id: current.id,
    revision: current.revision,
    approve: true,
  } as const;
  runner.respond({ session, answer: approval });
  assert.throws(() => runner.respond({ session, answer: approval }), /expired/);
  await setImmediate();
  assert.deepEqual(prompts, [
    "/fixture:forge Check the notes",
    "Yes",
    "I do not approve this plan. Ask me what to revise.",
    "Retain dates",
    "/fixture:approve-plan",
  ]);
  assert.deepEqual(view().offers, []);
  assert.ok(view().checkSession && view().reply);
  await runner.shutdown();
});

test("plan answers pass the typed words to the worker", async (t) => {
  const key = { kind: "plan", id: "p", revision: 1, approve: true } as const;
  const parsed = answerSchema.parse({ ...key, message: "  keep  " });
  assert.equal(parsed.kind === "plan" && parsed.message, "keep");
  assert.equal("message" in answerSchema.parse(key), false);
  assert.throws(() => answerSchema.parse({ ...key, message: " " }));
  assert.throws(() => answerSchema.parse({ ...key, message: "x".repeat(8001) }));

  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (_spec, context, text) => {
      prompts.push(text);
      context.emit({ type: "text", text: plan });
    }),
  ]);
  await runner.discover();
  await runner.start({ ...details, project });
  const answerPlan = async (approve: boolean, message?: string) => {
    const view = runner.list()[0].conversation;
    assert.ok(view);
    const [{ id, revision }] = view.offers;
    runner.respond({
      session: view.session,
      answer: { kind: "plan", id, revision, approve, ...(message && { message }) },
    });
    await setImmediate();
  };
  await answerPlan(false, "keep the old API");
  await answerPlan(true, "keep the old API");
  assert.deepEqual(prompts.slice(1), [
    "I do not approve this plan yet. Revise it and show it again: keep the old API",
    "/fixture:approve-plan The user approved the plan and added: keep the old API",
  ]);
  await runner.shutdown();
});

test("only an allowed permission may carry Allow all, and it survives the request schema", () => {
  const key = { id: "p", revision: 1, all: true } as const;
  assert.ok(!answerSchema.safeParse({ ...key, kind: "permission", allow: false }).success);
  assert.ok(!answerSchema.safeParse({ ...key, kind: "question", text: "Yes" }).success);
  assert.ok(!answerSchema.safeParse({ ...key, kind: "plan", approve: true }).success);
  const session = {
    taskId: "task",
    backend: "pi",
    sessionId: crypto.randomUUID(),
    generation: 1,
  } as const;
  const answer = { ...key, kind: "permission", allow: true } as const;
  assert.deepEqual(response.parse({ session, answer }).answer, answer);
});

test("Allow all for this task is stored on every permission card it answers", async (t) => {
  const { project, profile } = gitFixture(t);
  let answers: Promise<(Answer | undefined)[]> | undefined;
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (_, context) => {
      answers = Promise.all([
        ...["a", "b", "c"].map((id) =>
          context.request({ kind: "permission", id, revision: 1, tool: "Bash", detail: id }),
        ),
        context.request({ kind: "question", id: "q", revision: 1, text: "Keep?" }),
      ]);
      await answers;
    }),
  ]);
  await runner.discover();
  const task = await runner.start({ ...details, project });
  assert.ok(task.conversation);
  const { session } = task.conversation;
  runner.respond({
    session,
    answer: { kind: "permission", id: "b", revision: 1, allow: true, all: true },
  });
  assert.deepEqual(
    runner.list()[0].conversation?.offers.map((o) => o.id),
    ["q"],
  );
  assert.equal(runner.list()[0].state, "awaiting-input");
  const stored = runner.listCards(session.taskId).map((c) => [c.ref, c.answer, !!c.closedAt]);
  assert.deepEqual(stored.sort(), [
    ["a:1", "Allowed for this task", true],
    ["b:1", "Allowed for this task", true],
    ["c:1", "Allowed for this task", true],
    ["q:1", undefined, false],
  ]);
  runner.respond({ session, answer: { kind: "question", id: "q", revision: 1, text: "Yes" } });
  assert.equal((await answers)?.filter((a) => a?.kind === "permission" && a.allow).length, 3);
  await runner.shutdown();
});

test("permission answers carry an optional trimmed denial message", () => {
  const key = { kind: "permission", id: "p", revision: 1, allow: false } as const;
  assert.equal(answerSchema.parse({ ...key, message: "  no  " }).kind, "permission");
  assert.equal("message" in answerSchema.parse(key), false);
  assert.throws(() => answerSchema.parse({ ...key, message: "" }));
  assert.throws(() => answerSchema.parse({ ...key, message: "x".repeat(2001) }));
});

test("a text reply on a plan reaches the worker and the next plan can still be approved", async (t) => {
  const { project, profile } = gitFixture(t);
  const prompts: string[] = [];
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (_spec, context, text) => {
      prompts.push(text);
      context.emit({ type: "text", text: plan });
    }),
  ]);
  await runner.discover();
  await runner.start({ ...details, project });
  const view = () => {
    const current = runner.list()[0].conversation;
    assert.ok(current);
    return current;
  };
  const { session, offers } = view();
  const [first] = offers;
  assert.equal(first.kind, "plan");
  const reply = {
    kind: "question",
    id: first.id,
    revision: first.revision,
    text: "Cover dates",
  } as const;
  assert.throws(() => runner.respond({ session, answer: { ...reply, text: "/x" } }), /plain text/);
  runner.respond({ session, answer: reply });
  assert.throws(() => runner.respond({ session, answer: reply }), /expired/);
  await setImmediate();
  const [next] = view().offers;
  assert.ok(next.kind === "plan" && next.id !== first.id);
  runner.respond({
    session,
    answer: { kind: "plan", id: next.id, revision: next.revision, approve: true },
  });
  await setImmediate();
  assert.deepEqual(prompts.slice(1), ["Cover dates", "/fixture:approve-plan"]);
  await runner.shutdown();
});

test("permissions cannot approve plans, and superseded or withdrawn provider requests expire", async (t) => {
  const { project, profile } = gitFixture(t);
  const answers: (Answer | undefined)[] = [];
  let ctx!: SessionContext;
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (_, context) => {
      ctx = context;
      answers.push(
        await context.request({
          kind: "permission",
          id: "tool",
          revision: 1,
          tool: "Read",
          detail: JSON.stringify({
            command:
              '/Users/alice/.ssh/key password=sensitive Authorization: Bearer credentialvalue token="nested words"',
            password: 'demo "private phrase" here',
            api_key: "fixturevalue",
          }),
        }),
      );
      answers.push(
        await context.request({
          kind: "question",
          id: "q",
          revision: 1,
          text: "Keep?",
          options: [
            { label: "Keep", description: "password=sensitive", preview: "api_key: fixturevalue" },
          ],
        }),
      );
    }),
  ]);
  await runner.discover();
  const task = await runner.start({ ...details, project });
  assert.equal(task.state, "awaiting-input");
  assert.doesNotMatch(
    JSON.stringify(task),
    /sensitive|alice|\.ssh|private phrase|fixturevalue|credentialvalue|nested words/,
  );
  assert.ok(task.conversation);
  const { session } = task.conversation;
  const permission = { id: "tool", revision: 1, kind: "permission", allow: false } as const;
  assert.ok(!response.safeParse({ session, answer: { ...permission, approve: true } }).success);
  assert.throws(
    () =>
      runner.respond({ session, answer: { kind: "plan", id: "tool", revision: 1, approve: true } }),
    /expired/,
  );
  runner.respond({ session, answer: permission });
  await setImmediate();
  const later = ctx.request({ kind: "question", id: "q", revision: 2, text: "Replace?" });
  const answer = { kind: "question", id: "q", revision: 1, text: "No" } as const;
  assert.throws(() => runner.respond({ session, answer }), /expired/);
  runner.respond({ session, answer: { ...answer, revision: 2 } });
  assert.deepEqual(await later, { ...answer, revision: 2 });
  assert.deepEqual(answers, [permission, undefined]);
  const pending = ctx.request({ kind: "plan", id: "first", revision: 1, text: "First" });
  const next = ctx.request({ kind: "plan", id: "next", revision: 1, text: "Second" });
  assert.equal(await pending, undefined);
  assert.deepEqual(
    runner.list()[0].conversation?.offers.map((o) => o.id),
    ["next"],
  );
  ctx.withdraw("next", 1);
  assert.equal(await next, undefined);
  ctx.emit({ type: "end", state: "interrupted" });
  assert.equal(runner.list()[0].conversation, undefined);
  assert.throws(() => runner.respond({ session, answer: permission }), /no longer current/);
  await runner.shutdown();
});

function url(file: string) {
  const hash = createHash("sha256").update(file).digest("hex").slice(0, 16);
  return ["http://127.0.0.1:", process.env.LAVISH_AXI_PORT || "4387", "/session/", hash].join("");
}

test("only the current nested Lavish page can be opened, and a new revision revokes the old action", async (t) => {
  const { project, profile } = gitFixture(t);
  const name = "nested/reviews/plan.html";
  mkdirSync(join(project, "nested/reviews"), { recursive: true });
  writeFileSync(join(project, name), "before");
  git(project, "add", name);
  git(project, "commit", "-qm", "Baseline", "--", name);
  let file = "";
  let ctx!: SessionContext;
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (spec, context) => {
      assert.ok(spec.worktree);
      file = join(spec.worktree, name);
      ctx = context;
      context.emit({ type: "text", text: url(file) });
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }),
  ]);
  await runner.discover();
  await runner.start({ ...details, project });
  const live = () => {
    const view = runner.list()[0].conversation;
    assert.ok(view);
    return view;
  };
  const { session } = live();
  assert.equal(live().review, undefined);
  async function waitFor(predicate: () => boolean) {
    for (let i = 0; i < 200 && !predicate(); i++) await setTimeout(5);
    assert.ok(predicate());
  }
  const offer = { type: "review", file, url: url(file) } as const;
  ctx.emit(offer);
  await waitFor(() => live().checkSession);
  assert.equal(live().review, undefined);
  writeFileSync(file, "first revision");
  for (const bad of [
    url(join(project, name)),
    url(file).replace("127.0.0.1", "example.org"),
    url(file).concat("?redirect=other"),
  ]) {
    ctx.emit({ ...offer, url: bad });
    assert.equal(live().review, undefined);
  }
  ctx.emit(offer, "first");
  await waitFor(() => !!live().review);
  const review = live().review;
  assert.ok(review);
  const request = { session, review };
  assert.ok(!reviewRequest.safeParse({ ...request, url: url(file) }).success);
  assert.equal(await runner.openReview(request), url(file));
  assert.doesNotMatch(JSON.stringify(review), /http|\.html/);
  await assert.rejects(
    runner.openReview({ ...request, session: { ...session, generation: 2 } }),
    /no longer current/,
  );
  writeFileSync(file, "second revision");
  await assert.rejects(runner.openReview(request), /expired/);
  assert.equal(live().reply, undefined, "a running turn cannot yet receive a reply");
  ctx.emit(offer, "first");
  assert.equal(live().review, undefined);
  ctx.emit(offer, "second");
  await waitFor(() => !!live().review);
  const updated = live().review;
  assert.ok(updated);
  assert.notDeepEqual(updated, review);
  await assert.rejects(runner.openReview(request), /expired/);
  const update = lavishResult(JSON.stringify({ session: { file, status: "feedback" } }));
  assert.ok(update);
  ctx.emit(update);
  assert.equal(live().review, undefined);
  await assert.rejects(runner.openReview({ session, review: updated }), /expired/);
  assert.equal(lavishResult("not a receipt"), undefined);
  await runner.shutdown();
});

test("a review takes the words of a running turn but leaves its Stop", async (t) => {
  const { project, profile } = gitFixture(t);
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (spec, context) => {
      assert.ok(spec.worktree);
      const file = join(spec.worktree, "approval.html");
      writeFileSync(file, "review");
      context.emit({ type: "review", file, url: url(file) });
      await new Promise<void>((resolve) =>
        context.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }),
  ]);
  try {
    await runner.discover();
    await runner.start({ ...details, project });
    const view = () => runner.list()[0].conversation;
    for (let i = 0; i < 200 && !view()?.review; i++) await setTimeout(5);
    assert.ok(view()?.review);
    assert.deepEqual(view()?.controls, { interventions: [], stop: "session" });
  } finally {
    await runner.shutdown();
  }
});

test("a finished turn permits a plain reply after its Lavish review expires", async (t) => {
  const { project, profile } = gitFixture(t);
  let file = "";
  const prompts: string[] = [];
  const runner = new TaskRunner(profile, [
    offlineAdapter("claude", async (spec, context, prompt) => {
      prompts.push(prompt);
      if (prompts.length > 1) return;
      assert.ok(spec.worktree);
      file = join(spec.worktree, "approval.html");
      writeFileSync(file, "review");
      context.emit({ type: "review", file, url: url(file) });
      context.emit({ type: "text", text: plan });
    }),
  ]);
  try {
    await runner.discover();
    await runner.start({ ...details, project });
    const view = () => runner.list()[0].conversation;
    for (let i = 0; i < 200 && !view()?.review; i++) await setTimeout(5);
    const pending = view();
    assert.ok(pending?.review);
    assert.equal(pending.reply, undefined);
    assert.deepEqual(pending.offers, []);
    const { session, review } = pending;
    writeFileSync(file, "new review");
    await assert.rejects(runner.openReview({ session, review }), /expired/);
    const expired = view();
    assert.ok(expired?.checkSession);
    assert.deepEqual(expired.offers, []);
    const { reply } = expired;
    assert.ok(reply);
    assert.throws(
      () => runner.respond({ session, answer: { ...reply, kind: "plan", approve: true } }),
      /expired/,
    );
    runner.respond({ session, answer: { ...reply, kind: "question", text: "Please refresh." } });
    assert.equal(prompts.at(-1), "Please refresh.");
    // The reply appeared without an event, and still has its card with the answer.
    const [card] = runner.listCards(session.taskId);
    assert.deepEqual([card.kind, card.text, card.answer], ["reply", plan, "Please refresh."]);
  } finally {
    await runner.shutdown();
  }
});
