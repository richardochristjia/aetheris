import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  type SessionAdapter,
  type SessionContext,
  SessionError,
  SessionManager,
  type SessionResume,
  type SessionSpec,
} from "../src/main/session/manager";
import type { ActionPermissionMode } from "../src/shared/contracts";
import type {
  ModelOption,
  Offer,
  Selection,
  SessionEvent,
  SessionKey,
} from "../src/shared/session";

const chosen: Selection = { backend: "pi", provider: "example", account: "opaque", model: "small" };
const spec = {
  taskId: "task",
  generation: 1,
  role: "worker",
  worktree: "/disposable",
  selection: chosen,
} as const satisfies SessionSpec;
const permission = {
  id: "tool-request",
  revision: 1,
  kind: "permission",
  tool: "write",
  detail: "README",
} as const satisfies Offer;

function fixture(
  overrides: Partial<ModelOption> = {},
  actionPermissionMode?: (key: SessionKey) => ActionPermissionMode,
) {
  const events: SessionEvent[] = [];
  const references: SessionResume[] = [];
  const calls: string[] = [];
  const contexts: SessionContext[] = [];
  const option: ModelOption = {
    ...chosen,
    label: "Example",
    roles: ["worker", "first-mate"],
    interventions: ["steer"],
    resume: true,
    workflow: false,
    ...overrides,
  };
  const adapter: SessionAdapter = {
    backend: option.backend,
    async discover() {
      return { backend: option.backend, options: [option] };
    },
    async open(_spec, context, resume) {
      calls.push(resume ? "resume" : "open");
      contexts.push(context);
      return {
        async prompt(text) {
          calls.push(text);
        },
        async intervene(action, text) {
          calls.push(action, text);
        },
        async stop() {
          calls.push("stop");
        },
        async close() {
          calls.push("close");
        },
      };
    },
  };
  const manager = new SessionManager(
    [adapter],
    (e) => events.push(e),
    (_key, ref) => references.push(ref),
    undefined,
    actionPermissionMode,
  );
  return { manager, adapter, events, references, calls, contexts };
}

test("read-only refuses workflow and Antigravity on open and resume, and never offers", async () => {
  let lookups = 0;
  const { manager, calls, contexts, events } = fixture({}, () => {
    lookups++;
    return "auto-allow";
  });
  const worker = { ...spec, readOnly: true };
  const workflow = { ...worker, workflow: { skillRoots: ["/ignored"] } };
  const agy = { ...worker, selection: { ...chosen, backend: "antigravity" } } as const;
  await assert.rejects(manager.open(workflow), /Read-only/);
  await assert.rejects(
    manager.resume(workflow, { backend: "pi", sessionFile: "history" }),
    /Read-only/,
  );
  await assert.rejects(manager.open(agy), /Read-only/);
  await assert.rejects(
    manager.resume(agy, { backend: "antigravity", sessionId: "history" }),
    /Read-only/,
  );
  assert.deepEqual(calls, []);
  const key = await manager.open(worker);
  assert.equal(await contexts[0].request(permission), undefined);
  assert.ok(!events.some((e) => e.data.type === "offer"));
  assert.equal(lookups, 0);
  await manager.close(key);
});

test("a turn may finish without finishing the task; only advertised interventions run", async () => {
  const { manager, events, contexts, calls } = fixture();
  const opening = manager.open(spec);
  await assert.rejects(manager.open(spec), /Already running/);
  const key = await opening;
  const prompt = manager.prompt(key, "review");
  await Promise.all([
    manager.intervene(key, "steer", "only docs"),
    assert.rejects(manager.intervene(key, "follow-up", "skip"), /unavailable/),
    assert.rejects(manager.prompt(key, "duplicate"), /active turn/),
    prompt,
  ]);
  assert.equal(events.at(-1)?.data.type, "turn-end");
  await manager.prompt(key, "continue");
  contexts[0].emit({ type: "end", state: "completed" });
  await assert.rejects(manager.prompt(key, "again"), /no longer current/);
  await manager.close(key);
  assert.deepEqual(events.at(-1)?.data, { type: "state", state: "completed" });
  assert.deepEqual(calls, ["open", "review", "steer", "only docs", "continue", "close"]);
});

test("requests bind to a single session, kind and revision; stop revokes requests and late events", async () => {
  const { manager, contexts, events, calls } = fixture();
  const key = await manager.open(spec);
  const [ctx] = contexts;
  const original = ctx.request(permission);
  const current = ctx.request({ ...permission, revision: 2 });
  assert.equal(await original, undefined);
  assert.equal(await ctx.request(permission), undefined);
  const reply = { kind: "permission", id: permission.id, revision: 2, allow: false } as const;
  for (const wrong of [
    { generation: 2 },
    { sessionId: "wrong" },
    { taskId: "other" },
    { backend: "claude" as const },
  ])
    assert.throws(() => manager.answer({ ...key, ...wrong }, reply), /no longer current/);
  assert.throws(() => manager.answer(key, { ...reply, revision: 1 }), /expired/);
  assert.throws(
    () => manager.answer(key, { kind: "plan", id: reply.id, revision: 2, approve: true }),
    /expired/,
  );
  manager.answer(key, reply);
  assert.deepEqual(await current, reply);
  assert.throws(() => manager.answer(key, reply), /expired/);
  const next = ctx.request({ ...permission, revision: 3 });
  await manager.stop(key);
  assert.equal(await next, undefined);
  assert.equal(ctx.signal.aborted, true);
  ctx.emit({ type: "end", state: "failed" });
  await manager.close(key);
  assert.deepEqual(events.at(-1)?.data, { type: "state", state: "stopped" });
  assert.deepEqual(calls, ["open", "stop", "close"]);
});

test("auto-allow answers only a new permission, retaining revisions and unrelated decisions", async () => {
  let mode: ActionPermissionMode = "ask";
  const lookedUp: SessionKey[] = [];
  const { manager, contexts, events } = fixture({}, (key) => {
    lookedUp.push(key);
    return mode;
  });
  const key = await manager.open(spec);
  const [ctx] = contexts;
  const original = ctx.request(permission);
  const question = { kind: "question", id: "question", revision: 1, text: "Which notes?" } as const;
  const plan = { kind: "plan", id: "plan", revision: 1, text: "Update notes" } as const;
  const asked = ctx.request(question);
  const proposed = ctx.request(plan);

  mode = "auto-allow";
  const fresh = { ...permission, id: "other-action" };
  const grant = { kind: "permission", id: fresh.id, revision: 1, allow: true } as const;
  const before = events.length;
  assert.deepEqual(await ctx.request(fresh), grant);
  assert.equal(events.length, before);
  assert.equal(await ctx.request(fresh), undefined);
  assert.equal(await ctx.request({ ...fresh, revision: Infinity }), undefined);
  assert.throws(() => manager.answer(key, grant), /expired/);
  assert.deepEqual(lookedUp, [key, key]);

  const upgraded = ctx.request({ ...permission, revision: 2 });
  assert.equal(await original, undefined);
  assert.deepEqual(await upgraded, { ...grant, id: permission.id, revision: 2 });
  assert.deepEqual(
    events.slice(before).map(({ data }) => data),
    [{ type: "expired", id: permission.id, revision: 1 }],
  );
  const questionAnswer = {
    id: question.id,
    revision: 1,
    kind: "question",
    text: "Latest",
  } as const;
  const planAnswer = { id: plan.id, revision: 1, kind: "plan", approve: false } as const;
  manager.answer(key, questionAnswer);
  manager.answer(key, planAnswer);
  assert.deepEqual(await asked, questionAnswer);
  assert.deepEqual(await proposed, planAnswer);

  await manager.stop(key);
  assert.equal(await ctx.request({ ...fresh, revision: 2 }), undefined);
  assert.deepEqual(lookedUp, [key, key, key]);
  await manager.close(key);
});

test("Allow all for this task answers that run's permissions until it ends, and no other", async () => {
  const { manager, contexts, events } = fixture();
  const key = await manager.open(spec);
  const other = await manager.open({ ...spec, taskId: "other" });
  const [ctx, otherCtx] = contexts;
  const tool = (id: string) => ({ ...permission, id });
  const allowed = (id: string) => ({ kind: "permission", id, revision: 1, allow: true }) as const;
  const offered = (from: number, sessionId: string) =>
    events
      .slice(from)
      .flatMap((e) => (e.sessionId === sessionId && e.data.type === "offer" ? [e.data.offer] : []));
  const question = { kind: "question", id: "question", revision: 1, text: "Which notes?" } as const;
  const plan = { kind: "plan", id: "plan", revision: 1, text: "Update notes" } as const;
  const open = ["a", "b", "c"].map((id) => ctx.request(tool(id)));
  const asked = ctx.request(question);
  const proposed = ctx.request(plan);
  const elsewhere = otherCtx.request(permission);

  // A stale answer must not turn it on.
  const all = { kind: "permission", id: "b", revision: 1, allow: true, all: true } as const;
  assert.throws(() => manager.answer(key, { ...all, revision: 2 }), /expired/);
  let before = events.length;
  const still = ctx.request(tool("still"));
  assert.deepEqual(offered(before, key.sessionId), [tool("still")]);

  before = events.length;
  assert.deepEqual(manager.answer(key, all), [tool("a"), tool("c"), tool("still")]);
  // In the same tick as the answer, before any event is handled.
  const next = ctx.request(tool("next"));
  assert.deepEqual(await next, allowed("next"));
  assert.deepEqual(await Promise.all([...open, still]), [
    allowed("a"),
    all,
    allowed("c"),
    allowed("still"),
  ]);
  // Only the four permissions closed, and the question and plan keep the task waiting.
  assert.deepEqual(
    events.slice(before).map((e) => [e.taskId, e.data.type, "id" in e.data && e.data.id]),
    ["b", "a", "c", "still"].map((id) => [key.taskId, "expired", id]),
  );
  const reply = { kind: "question", id: question.id, revision: 1, text: "Latest" } as const;
  const verdict = { kind: "plan", id: plan.id, revision: 1, approve: false } as const;
  assert.deepEqual(manager.answer(key, reply), []);
  manager.answer(key, verdict);
  assert.deepEqual(await asked, reply);
  assert.deepEqual(await proposed, verdict);

  before = events.length;
  const otherNext = otherCtx.request(tool("other-next"));
  assert.deepEqual(offered(before, other.sessionId), [tool("other-next")]);

  const ref = { backend: "pi", sessionFile: "history" } as const;
  await manager.close(key);
  const resumed = await manager.resume({ ...spec, generation: 2 }, ref);
  await manager.prompt(resumed, "fresh reply");
  before = events.length;
  const again = contexts[2].request(permission);
  assert.deepEqual(offered(before, resumed.sessionId), [permission]);
  await manager.close(resumed);
  await manager.close(other);
  assert.deepEqual(await Promise.all([again, elsewhere, otherNext]), [
    undefined,
    undefined,
    undefined,
  ]);
});

test("an unavailable action permission lookup still publishes a permission card", async () => {
  const { manager, contexts, events } = fixture({}, () => {
    throw new Error("Storage unavailable");
  });
  const key = await manager.open(spec);
  const pending = contexts[0].request(permission);
  assert.deepEqual(events.at(-1)?.data, { type: "offer", offer: permission });
  contexts[0].withdraw(permission.id, permission.revision);
  assert.equal(await pending, undefined);
  await manager.close(key);
});

test("resume passes only the original handle; duplicate and prior-generation updates are ignored", async () => {
  const lookups: SessionKey[] = [];
  const { manager, contexts, references, calls, events } = fixture({}, (key) => {
    lookups.push(key);
    return "auto-allow";
  });
  const key = await manager.open(spec);
  const ref = { backend: "pi", sessionFile: "/private/transcript" } as const;
  contexts[0].reference(ref);
  contexts[0].emit({ type: "text", text: "progress" }, "event");
  contexts[0].emit({ type: "text", text: "duplicate" }, "event");
  contexts[0].emit({ type: "end", state: "interrupted" });
  await manager.close(key);
  await assert.rejects(manager.resume(spec, ref), /stale/);
  const resumed = await manager.resume({ ...spec, generation: 2 }, ref);
  contexts[0].emit({ type: "text", text: "late" });
  contexts[0].reference({ ...ref, sessionFile: "late" });
  contexts[1].emit({ type: "text", text: "replayed" }, "event");
  assert.equal(await contexts[0].request(permission), undefined);
  assert.equal(await contexts[1].request(permission), undefined);
  assert.deepEqual(lookups, []);
  assert.deepEqual(calls, ["open", "close", "resume"]);
  await manager.prompt(resumed, "fresh reply");
  assert.deepEqual(await contexts[1].request(permission), {
    kind: "permission",
    id: permission.id,
    revision: 1,
    allow: true,
  });
  assert.deepEqual(lookups, [resumed]);
  contexts[1].emit({ type: "text", text: "current" }, "event");
  assert.deepEqual(
    events.filter((e) => e.data.type === "text").map((e) => e.sessionId),
    [key.sessionId, resumed.sessionId],
  );
  assert.deepEqual(references, [ref]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
  assert.deepEqual(calls, ["open", "close", "resume", "fresh reply"]);
  await manager.close(resumed);
});

test("unsupported accounts, roles, workflows and invalid resume handles never open transports", async () => {
  const { manager, calls } = fixture({ resume: false });
  await assert.rejects(manager.resume(spec, { backend: "claude", sessionId: "x" }), /original/);
  await assert.rejects(manager.resume(spec, { backend: "pi", sessionFile: " " }), /original/);
  await assert.rejects(manager.resume(spec, { backend: "pi", sessionFile: "real" }), /unavailable/);
  await assert.rejects(
    manager.open({ ...spec, taskId: "other", selection: { ...chosen, account: "wrong" } }),
    /unavailable/,
  );
  await assert.rejects(
    manager.open({ ...spec, taskId: "workflow", workflow: { skillRoots: ["/skills"] } }),
    /skills/,
  );
  assert.deepEqual(calls, []);
  const agy = fixture({ backend: "antigravity" });
  assert.deepEqual((await agy.manager.discover())[0].options[0].roles, ["worker"]);
  await assert.rejects(
    agy.manager.open({
      taskId: "question",
      generation: 1,
      role: "first-mate",
      selection: { ...chosen, backend: "antigravity" },
    }),
    /First Mate/,
  );
  assert.deepEqual(agy.calls, []);
});

test("First Mate cannot receive or approve requests; unavailable clients are isolated", async () => {
  const { adapter, contexts } = fixture();
  const broken: SessionAdapter = {
    ...adapter,
    backend: "claude",
    async discover() {
      throw new Error("secret");
    },
  };
  const events: SessionEvent[] = [];
  let lookups = 0;
  const manager = new SessionManager(
    [broken, adapter],
    (e) => events.push(e),
    undefined,
    undefined,
    () => {
      lookups++;
      return "auto-allow";
    },
  );
  const connections = await manager.discover();
  assert.deepEqual(connections[0].options, []);
  assert.doesNotMatch(JSON.stringify(connections), /secret/);
  assert.equal(connections[1].options.length, 1);
  const key = await manager.open({
    taskId: "question",
    generation: 1,
    role: "first-mate",
    selection: chosen,
  });
  assert.equal(await contexts[0].request(permission), undefined);
  assert.equal(
    events.some((e) => e.data.type === "offer"),
    false,
  );
  assert.throws(
    () => manager.answer(key, { kind: "permission", id: permission.id, revision: 1, allow: true }),
    /expired/,
  );
  assert.equal(lookups, 0);
  await manager.close(key);
});

test("a turn nobody prompted is one like any other, unless the run cannot take it", async () => {
  const { manager, contexts, events, calls } = fixture();
  const key = await manager.open(spec);
  const [ctx] = contexts;
  const data = () => events.map((e) => e.data);
  let finish = () => {};
  const work = () => new Promise<void>((resolve) => (finish = resolve));
  let from = events.length;
  ctx.turn(work);
  ctx.turn(() => assert.fail("busy"));
  await assert.rejects(manager.prompt(key, "early"), /active turn/);
  assert.deepEqual(manager.controls(key), { interventions: ["steer"], stop: "session" });
  finish();
  await setImmediate();
  assert.deepEqual(data().slice(from), [{ type: "turn-start" }, { type: "turn-end" }]);

  // An unknown failure has no words for the card.
  from = events.length;
  ctx.turn(() => Promise.reject(new Error("private")));
  await setImmediate();
  assert.deepEqual(data().slice(from), [
    { type: "turn-start" },
    { type: "state", state: "failed" },
  ]);
  ctx.turn(() => assert.fail("ended"));
  await manager.close(key);

  const resumed = await manager.resume(
    { ...spec, generation: 2 },
    { backend: "pi", sessionFile: "history" },
  );
  contexts[1].turn(() => assert.fail("waits for its first prompt"));
  from = events.length;
  await manager.prompt(resumed, "go on");
  contexts[1].turn(() => Promise.reject(new SessionError("The limit was reached.")));
  await setImmediate();
  assert.deepEqual(data().slice(from), [
    { type: "turn-end" },
    { type: "turn-start" },
    { type: "end", state: "failed", reason: "The limit was reached." },
    { type: "state", state: "failed" },
  ]);
  assert.deepEqual(calls, ["open", "close", "resume", "go on"]);
  await manager.close(resumed);
});

test("a typed line waits until the worker takes it, or is cancelled when it is refused", async () => {
  const { manager, adapter, contexts, events } = fixture();
  const taken: string[] = [];
  let finish = () => {};
  const open = adapter.open;
  adapter.open = async (...args) => ({
    ...(await open(...args)),
    prompt: () => new Promise<void>((resolve) => (finish = resolve)),
    async intervene(_action, text, id) {
      if (text === "refused") throw new SessionError("Too late.");
      taken.push(id);
    },
  });
  const key = await manager.open(spec);
  const prompt = manager.prompt(key, "review");
  const from = events.length;
  await manager.intervene(key, "steer", "only docs");
  contexts[0].emit({ type: "line", id: taken[0], state: "taken" });
  await assert.rejects(manager.intervene(key, "steer", "refused"), /Too late/);
  const lines = events.slice(from).flatMap(({ data }) => (data.type === "line" ? [data] : []));
  assert.deepEqual(lines, [
    { type: "line", id: taken[0], state: "waiting", text: "only docs" },
    { type: "line", id: taken[0], state: "taken" },
    { type: "line", id: lines[2]?.id, state: "waiting", text: "refused" },
    { type: "line", id: lines[2]?.id, state: "cancelled" },
  ]);
  finish();
  await prompt;
  await manager.close(key);
});

test("an approved plan's turn takes typed lines again once it has answered", async () => {
  const { manager, adapter, contexts } = fixture({ workflow: true });
  adapter.preflightWorkflow = async () => ({
    skillRoots: ["/skills/forge"],
    commands: { forge: "forge", approvePlan: "approve-plan", shipPlan: "ship-plan" },
  });
  let finish = () => {};
  const open = adapter.open;
  adapter.open = async (...args) => ({
    ...(await open(...args)),
    prompt: (text) =>
      text.startsWith("/approve-plan")
        ? new Promise<void>((resolve) => (finish = resolve))
        : Promise.resolve(),
  });
  const key = await manager.open({ ...spec, workflow: await manager.preflightWorkflow("pi") });
  await manager.invokeWorkflow(key, { kind: "forge", brief: "Notes" });
  const approved = manager.invokeWorkflow(key, { kind: "approvePlan" });
  assert.deepEqual(manager.controls(key), { interventions: [], stop: "session" });
  contexts[0].emit({ type: "answered" });
  assert.deepEqual(manager.controls(key), { interventions: ["steer"], stop: "session" });
  finish();
  await approved;
  await manager.close(key);
});

// An adapter whose turns stay open until the test or its Stop ends them.
function held(interrupt?: (finish: () => void) => Promise<string[]>) {
  const f = fixture();
  let finish = () => {};
  const lines: string[] = [];
  const open = f.adapter.open;
  f.adapter.open = async (...args) => ({
    ...(await open(...args)),
    prompt: () => new Promise<void>((resolve) => (finish = resolve)),
    async intervene(_action, _text, id) {
      lines.push(id);
    },
    ...(interrupt && { interrupt: () => interrupt(() => finish()) }),
  });
  const data = () => f.events.map((e) => e.data);
  return { ...f, lines, data, finish: () => finish() };
}

test("Stop ends the turn, expires its request and leaves the next one able to ask", async () => {
  let cancelled: string[] = [];
  let stop = () => {};
  const x = held((finish) => {
    stop = finish;
    return Promise.resolve(cancelled);
  });
  const key = await x.manager.open(spec);
  const [ctx] = x.contexts;
  const prompt = x.manager.prompt(key, "review");
  assert.equal(x.manager.busy(key), true);
  await x.manager.intervene(key, "steer", "only docs");
  cancelled = [...x.lines, "unknown"];
  const asked = ctx.request(permission);
  assert.deepEqual(x.manager.controls(key), { interventions: [], stop: "turn" });
  const stopped = x.manager.interrupt(key);
  assert.deepEqual(await x.manager.interrupt(key), []);
  assert.equal(await ctx.request({ ...permission, id: "late" }), undefined);
  await setImmediate();
  stop();
  assert.deepEqual(await stopped, ["only docs"]);
  await prompt;
  assert.equal(await asked, undefined);
  assert.equal(x.manager.busy(key), false);
  assert.deepEqual(x.data().slice(-4), [
    { type: "line", id: x.lines[0], state: "cancelled" },
    { type: "expired", id: permission.id, revision: 1 },
    { type: "state", state: "active" },
    { type: "turn-end", stopped: true },
  ]);
  // Nothing is running, so there is nothing to stop.
  assert.deepEqual(await x.manager.interrupt(key), []);

  const next = x.manager.prompt(key, "go on");
  const again = ctx.request({ ...permission, id: "next" });
  x.manager.answer(key, { kind: "permission", id: "next", revision: 1, allow: true });
  assert.partialDeepStrictEqual(await again, { allow: true });
  x.finish();
  await next;
  assert.deepEqual(x.data().at(-1), { type: "turn-end" });
  await x.manager.close(key);
});

test("a call that ends during a Stop says so", async () => {
  let stop = () => {};
  const x = held((finish) => {
    stop = finish;
    return Promise.resolve([]);
  });
  const key = await x.manager.open(spec);
  const [ctx] = x.contexts;
  const prompt = x.manager.prompt(key, "review");
  ctx.emit({ type: "action-end", id: "before", failed: true });
  const stopped = x.manager.interrupt(key);
  ctx.emit({ type: "action-end", id: "during", failed: true });
  stop();
  await stopped;
  await prompt;
  assert.deepEqual(
    x.data().flatMap((data) => (data.type === "action-end" ? [data] : [])),
    [
      { type: "action-end", id: "before", failed: true },
      { type: "action-end", id: "during", failed: true, stopped: true },
    ],
  );
  await x.manager.close(key);
});

test("a worker that does not stop in 10 seconds loses its session, not the typed words", async (t) => {
  const x = held(() => new Promise(() => {}));
  const key = await x.manager.open(spec);
  void x.manager.prompt(key, "review");
  await x.manager.intervene(key, "steer", "only docs");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const from = x.events.length;
  const stopped = x.manager.interrupt(key);
  t.mock.timers.tick(9999);
  await setImmediate();
  assert.equal(x.events.length, from);
  t.mock.timers.tick(1);
  assert.deepEqual(await stopped, ["only docs"]);
  assert.deepEqual(x.data().slice(from), [
    { type: "line", id: x.lines[0], state: "cancelled" },
    {
      type: "end",
      state: "interrupted",
      reason:
        "The worker did not stop in time, so its session was ended. Continue picks it up again.",
    },
    { type: "state", state: "interrupted" },
  ]);
  assert.equal(x.calls.at(-1), "stop");
  await x.manager.close(key);
});

test("Stop ends the session of a worker that cannot stop one turn", async () => {
  const x = held();
  const key = await x.manager.open(spec);
  void x.manager.prompt(key, "review");
  const from = x.events.length;
  assert.deepEqual(await x.manager.interrupt(key), []);
  assert.deepEqual(x.data().slice(from), [
    { type: "end", state: "interrupted", reason: "Stopped by you." },
    { type: "state", state: "interrupted" },
  ]);
  assert.equal(x.calls.at(-1), "stop");
  await x.manager.close(key);
});

test("a Stop that is answered while the turn goes on still ends in 10 seconds", async (t) => {
  const x = held(() => Promise.resolve([]));
  const key = await x.manager.open(spec);
  void x.manager.prompt(key, "review");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = x.manager.interrupt(key);
  await setImmediate();
  t.mock.timers.tick(10_000);
  await stopped;
  assert.equal(x.calls.at(-1), "stop");
  await x.manager.close(key);
});
