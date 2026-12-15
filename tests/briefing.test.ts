import assert from "node:assert/strict";
import test from "node:test";
import { gitFixture } from "../.harness/fixture";
import { offlineAdapter, type Scenario } from "../.harness/providers";
import { askFirstMate, factsFor } from "../src/main/briefing";
import { TaskRunner } from "../src/main/task-runner";
import type { SessionContext } from "../src/main/session/manager";
import { briefingRequest, type BriefingRequest, type TaskSummary } from "../src/shared/contracts";

const selection = {
  backend: "pi",
  provider: "offline",
  account: "fixture",
  model: "demo",
} as const;
const task: TaskSummary = {
  id: crypto.randomUUID(),
  generation: 3,
  backend: "claude",
  projectName: "confidential",
  key: "CON-1",
  repository: "confidential",
  crew: "he",
  modelLabel: "demo",
  state: "active",
  mode: "forge",
  brief: "confidential brief",
  issue: "confidential provider error",
  workflow: {
    phase: "ship-plan",
    steps: [
      { name: "Verify", status: "skipped" },
      { name: "confidential outcome", status: "done" },
    ],
    helpers: [{ id: 1, name: "confidential helper", state: "running" }],
    delivery: { status: "reported", mode: "pr" },
    issue: "confidential workflow issue",
  },
};
const request: BriefingRequest = {
  taskId: task.id,
  generation: task.generation,
  question: "What was skipped?",
  selection,
};
const response = JSON.stringify({ answer: "Verification was skipped.", citations: ["checks"] });

test("First Mate accepts bounded questions and no task facts or commands from IPC", () => {
  assert.ok(briefingRequest.safeParse(request).success);
  for (const field of [
    { taskId: "?" },
    { question: " " },
    { question: "x".repeat(1001) },
    { generation: 0 },
    { selection: { ...selection, backend: "antigravity" } },
    { facts: { session: "completed" } },
    { approve: true },
    { worktree: "/secret" },
  ])
    assert.ok(!briefingRequest.safeParse({ ...request, ...field }).success);
});

test("only structured, masked evidence reaches a tool-free session, with local citations", async () => {
  const facts = factsFor(task);
  assert.equal(facts.checks, "Verify: skipped");
  assert.equal(facts.delivery, "Delivery: pr, reported.");
  assert.doesNotMatch(JSON.stringify(facts), /confidential/);
  const adapter = offlineAdapter("pi", async (spec, context, prompt) => {
    assert.equal(spec.role, "first-mate");
    assert.equal(spec.worktree, undefined);
    assert.equal(spec.workflow, undefined);
    assert.ok(prompt.length < 2400);
    assert.doesNotMatch(prompt, /confidential|sensitive|hidden|ghp_|user@test|sk-abc/);
    assert.match(prompt, /\[masked\]/);
    assert.equal(
      await context.request({ kind: "plan", id: "yes", revision: 1, text: "approve?" }),
      undefined,
    );
    assert.equal(
      await context.request({
        kind: "permission",
        id: "p",
        revision: 1,
        tool: "bash",
        detail: "noop",
      }),
      undefined,
    );
    context.emit({ type: "text", text: response.slice(0, 9) });
    context.emit({ type: "text", text: response.slice(9) });
  });
  const result = await askFirstMate(
    task,
    { ...request, question: "sk-abc /Users/hidden ghp_sensitive user@test.test token=sensitive" },
    [adapter],
    new AbortController().signal,
  );
  assert.deepEqual(result, {
    answer: "Verification was skipped.",
    citations: [{ id: "checks", fact: "Verify: skipped" }],
  });
});

test("malformed, stale, oversized and fabricated citations never reach the renderer", async () => {
  for (const text of [
    "not JSON",
    "x".repeat(5000),
    '{"answer":"wrong","citations":["decisions"]}',
    '{"answer":"wrong","citations":["__proto__"]}',
    '{"answer":"wrong","citations":[]}',
    '{"answer":"wrong","citations":["session","helpers","delivery","workflow","checks"]}',
    '{"answer":"wrong","citations":["session"],"url":"file:///secret"}',
    '{"answer":"<a href=...>open</a>","citations":["session"]}',
  ]) {
    const adapter = offlineAdapter("pi", async (_spec, context) => {
      context.emit({ type: "text", text });
    });
    await assert.rejects(
      askFirstMate(task, request, [adapter], new AbortController().signal),
      /could not verify/,
    );
  }
});

test("First Mate times out during either launch or prompt and closes the private session", async () => {
  for (const stage of ["launch", "prompt"]) {
    let context: SessionContext | undefined;
    const adapter = offlineAdapter("pi", async () => {});
    adapter.open = async (_spec, ctx) => {
      context = ctx;
      const wait = () =>
        new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
      if (stage === "launch") await wait();
      return { prompt: wait, async stop() {}, async close() {} };
    };
    await assert.rejects(
      askFirstMate(task, request, [adapter], new AbortController().signal, 25),
      /could not verify/,
    );
    assert.ok(context?.signal.aborted);
    context.emit({ type: "text", text: response });
  }
});

test("Pi and Claude answer without changing pending approvals, session state or references", async (t) => {
  const { project, profile } = gitFixture(t);
  let prompts = 0;
  const scenario: Scenario = async (spec, context, text) => {
    if (spec.role === "worker") {
      context.emit({ type: "text", text: "confidential agent prose" });
      await context.request({
        kind: "permission",
        id: "worker",
        revision: 1,
        tool: "bash",
        detail: "confidential",
      });
      return;
    }
    prompts++;
    assert.doesNotMatch(text, /confidential/);
    context.emit({ type: "approve-plan" });
    context.emit({
      type: "text",
      text: JSON.stringify({
        answer: "A permission request is pending.",
        citations: ["decisions"],
      }),
    });
  };
  const runner = new TaskRunner(profile, [
    offlineAdapter("pi", scenario),
    offlineAdapter("claude", scenario),
    offlineAdapter("antigravity"),
  ]);
  await runner.discover();
  await runner.start({ project, base: "main", brief: "confidential", ...selection });
  const before = runner.list();
  const { id: taskId, generation } = before[0];
  const input = { ...request, taskId, generation };
  await assert.rejects(runner.ask({ ...input, taskId: crypto.randomUUID() }), /no longer current/);
  await assert.rejects(runner.ask({ ...input, generation: generation + 1 }), /no longer current/);
  await assert.rejects(
    runner.ask({ ...input, selection: { ...selection, account: "invalid" } }),
    /could not verify/,
  );
  const models = await runner.briefingModels();
  assert.deepEqual(
    models.map((model) => model.backend),
    ["pi", "claude"],
  );
  for (const backend of ["pi", "claude"] as const) {
    const result = await runner.ask({ ...input, selection: { ...selection, backend } });
    assert.equal(result.citations[0].fact, "Pending: permission.");
    assert.deepEqual(runner.list(), before);
  }
  assert.equal(prompts, 2);
  await runner.shutdown();
});

test("offline failure, duplicate requests and shutdown leave task cards usable", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi", async (spec, context) => {
    if (spec.role !== "first-mate") return;
    await new Promise((resolve) => context.signal.addEventListener("abort", resolve));
  });
  const runner = new TaskRunner(profile, [adapter]);
  await runner.discover();
  await runner.start({ project, base: "main", brief: "Test", ...selection });
  const before = runner.list();
  const { id: taskId, generation } = before[0];
  const input = { ...request, taskId, generation };
  const answer = runner.ask(input);
  await assert.rejects(runner.ask(input), /is answering/);
  adapter.discover = async () => {
    throw new Error("private credentials");
  };
  assert.deepEqual(await runner.briefingModels(), []);
  assert.deepEqual(runner.list(), before);
  const cancelled = assert.rejects(answer, /could not verify/);
  await runner.shutdown();
  await cancelled;
});

test("First Mate masks quoted credentials in both directions", async () => {
  const sample = JSON.stringify({ password: "demo private phrase", api_key: "fixturevalue" });
  let question = "";
  const adapter = offlineAdapter("pi", async (_spec, context, prompt) => {
    question = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).question;
    context.emit({
      type: "text",
      text: JSON.stringify({ answer: sample, citations: ["session"] }),
    });
  });
  const result = await askFirstMate(
    task,
    { ...request, question: sample },
    [adapter],
    new AbortController().signal,
  );
  for (const text of [question, result.answer]) {
    assert.doesNotMatch(text, /private phrase|fixturevalue/);
    assert.match(text, /\[masked\]/);
  }
});
