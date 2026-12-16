import assert from "node:assert/strict";
import test from "node:test";
import {
  type SessionAdapter,
  type SessionContext,
  SessionManager,
  type SessionResume,
  type SessionSpec,
} from "../src/main/session/manager";
import type { ModelOption, Offer, Selection, SessionEvent } from "../src/shared/session";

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

function fixture(overrides: Partial<ModelOption> = {}) {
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
  );
  return { manager, adapter, events, references, calls, contexts };
}

test("read-only refuses workflow and Antigravity on open and resume, and never offers", async () => {
  const { manager, calls, contexts, events } = fixture();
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

test("resume passes only the original handle; duplicate and prior-generation updates are ignored", async () => {
  const { manager, contexts, references, calls, events } = fixture();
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
  assert.equal(await contexts[1].request(permission), undefined);
  assert.deepEqual(calls, ["open", "close", "resume"]);
  await manager.prompt(resumed, "fresh reply");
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
  const manager = new SessionManager([broken, adapter], (e) => events.push(e));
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
  await manager.close(key);
});
