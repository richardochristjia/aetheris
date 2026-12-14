import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AgentApp, type ClientConnection, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AntigravityAdapter } from "../src/main/session/antigravity";
import { ClaudeAdapter } from "../src/main/session/claude";
import {
  type SessionAdapter,
  SessionError,
  SessionManager,
  type SessionResume,
} from "../src/main/session/manager";
import type { SessionEvent } from "../src/shared/session";

function mockClaude(profile = "/fixture") {
  const calls: Options[] = [];
  const prompts: string[] = [];
  const decisions: string[] = [];
  let interrupts = 0;
  let installed = true;
  let history = true;
  let signedIn = true;
  const adapter = new ClaudeAdapter(profile, {
    executable: async () => (installed ? "/installed/claude" : undefined),
    history: async (sessionId, { dir }) => (history ? { sessionId, cwd: dir } : undefined),
    launch({ prompt, options }) {
      calls.push(options);
      const session_id = options.sessionId ?? options.resume;
      return {
        async initializationResult() {
          return {
            account: signedIn ? { email: "private@example.test" } : { tokenSource: "none" },
            models: [{ value: "sonnet", displayName: "Sonnet", description: "test" }],
            agents: [{ name: "general-purpose", description: "test" }],
            commands: [
              "workflow:forge",
              "workflow:approve-plan",
              "workflow:ship-plan",
              "unrelated",
            ].map((name) => ({ name, description: "test", argumentHint: "" })),
          };
        },
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt) {
            const text = String(message.message.content);
            prompts.push(text);
            if (text === "disconnect") throw new Error("private error");
            if (text === "hold") continue;
            const asking = text === "question";
            const reply = await options.canUseTool?.(
              asking ? "AskUserQuestion" : "Bash",
              asking
                ? {
                    questions: [
                      { question: "Pick", options: [{ label: "One" }, { label: "Two" }] },
                    ],
                  }
                : { command: "pwd" },
              { signal: new AbortController().signal, toolUseID: text, requestId: text },
            );
            if (reply?.behavior === "allow" && asking)
              assert.deepEqual(reply.updatedInput?.answers, { Pick: "Two" });
            decisions.push(reply?.behavior ?? "none");
            yield {
              type: "assistant",
              session_id,
              uuid: text,
              message: { content: [{ type: "text", text }] },
            } as SDKMessage;
            yield {
              type: "system",
              session_id,
              uuid: `${text}-start`,
              subtype: "task_started",
              task_id: "child",
              description: "review",
            } as SDKMessage;
            yield {
              type: "system",
              session_id,
              uuid: `${text}-end`,
              subtype: "task_notification",
              task_id: "child",
              summary: "review",
              status: "completed",
            } as SDKMessage;
            yield { type: "result", session_id, subtype: "success", is_error: false } as SDKMessage;
          }
        },
        async interrupt() {
          interrupts++;
        },
        close() {},
      };
    },
  });
  return {
    adapter,
    calls,
    prompts,
    decisions,
    interrupts: () => interrupts,
    remove: () => {
      installed = false;
    },
    forget: () => {
      history = false;
    },
    logout: () => {
      signedIn = false;
    },
  };
}

function mockAgy(loadSession = true) {
  const prompts: string[] = [];
  const decisions: string[] = [];
  let loads = 0;
  let interrupts = 0;
  let signedIn = true;
  const adapter = new AntigravityAdapter(async (app, cwd) => {
    let connection: ClientConnection;
    const agent = new AgentApp()
      .onRequest("initialize", ({ params }) => {
        assert.equal(params.protocolVersion, PROTOCOL_VERSION);
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession, auth: { status: {} } },
        };
      })
      .onRequest("auth/status", () => ({ state: signedIn ? "authenticated" : "unauthenticated" }))
      .onRequest("session/new", ({ params }) => {
        assert.equal(cwd, params.cwd);
        return { sessionId: "private-native" };
      })
      .onRequest("session/load", ({ params }) => {
        assert.equal(params.sessionId, "private-native");
        loads++;
        return {};
      })
      .onNotification("session/cancel", () => {
        interrupts++;
      })
      .onRequest("session/prompt", async ({ client, params }) => {
        const sessionId = params.sessionId;
        assert.equal(sessionId, "private-native");
        const part = params.prompt[0];
        assert.equal(part.type, "text");
        const text = part.text;
        prompts.push(text);
        if (text === "disconnect") {
          connection.close();
          return { stopReason: "cancelled" };
        }
        if (text === "hold") return new Promise<never>(() => {});
        await client.notify("session/update", {
          sessionId: "other",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "unrelated" },
          },
        });
        await client.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
        const { outcome } = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: text, title: "Run pwd", rawInput: { command: "pwd" } },
          options: [
            { kind: "allow_always", optionId: "permanent", name: "always" },
            { kind: "reject_once", optionId: "deny", name: "deny" },
            ...(text === "persistent"
              ? []
              : [{ kind: "allow_once" as const, optionId: "allow", name: "once" }]),
          ],
        });
        decisions.push(outcome.outcome === "selected" ? outcome.optionId : outcome.outcome);
        return { stopReason: "end_turn" };
      });
    connection = app.connect(agent);
    return connection;
  });
  return {
    adapter,
    prompts,
    decisions,
    loads: () => loads,
    interrupts: () => interrupts,
    logout: () => {
      signedIn = false;
    },
  };
}

async function setup(adapter: SessionAdapter) {
  const events: SessionEvent[] = [];
  const refs: SessionResume[] = [];
  const manager = new SessionManager(
    [adapter],
    (e) => {
      events.push(e);
      if (e.data.type !== "offer") return;
      const { offer } = e.data;
      queueMicrotask(() => {
        const key = { id: offer.id, revision: offer.revision };
        manager.answer(
          e,
          offer.kind === "question"
            ? { ...key, kind: "question", text: "Two" }
            : { ...key, kind: "permission", allow: offer.id === "allow" },
        );
      });
    },
    (_key, ref) => refs.push(ref),
  );
  const [connection] = await manager.discover();
  assert.doesNotMatch(JSON.stringify(connection), /private/);
  const { account, provider, model, backend } = connection.options[0];
  const selection = { account, provider, model, backend };
  const spec = {
    role: "worker",
    taskId: "a",
    generation: 1,
    worktree: "/fixture",
    selection,
  } as const;
  return { manager, events, refs, spec };
}

for (const mock of [mockClaude, mockAgy]) {
  test(`${mock.name} gates each request, routes messages and resumes without replay`, async () => {
    const f = mock();
    const { manager, events, refs, spec } = await setup(f.adapter);
    const key = await manager.open(spec);
    await manager.prompt(key, "deny");
    await manager.prompt(key, "allow");
    assert.deepEqual(f.decisions, ["deny", "allow"]);
    assert.deepEqual(
      events.flatMap(({ data }) => (data.type === "text" ? [data.text] : [])),
      ["deny", "allow"],
    );
    assert.equal(events.at(-1)?.data.type, "turn-end");
    await manager.close(key);
    const resumed = await manager.resume({ ...spec, generation: 2 }, refs[0]);
    assert.deepEqual(refs, [refs[0], refs[0]]);
    assert.deepEqual(f.prompts, ["deny", "allow"]);
    const pending = manager.prompt(resumed, "hold");
    await setImmediate();
    await manager.stop(resumed);
    await pending;
    await setImmediate();
    assert.equal(f.interrupts(), 1);
    await manager.close(resumed);
    assert.deepEqual(events.at(-1)?.data, { type: "state", state: "stopped" });
  });

  test(`${mock.name} reports sign-out and interrupted streams without exposing transport errors`, async () => {
    const f = mock();
    const { manager, events, spec } = await setup(f.adapter);
    const key = await manager.open(spec);
    await manager
      .prompt(key, "disconnect")
      .catch((error) => assert.ok(error instanceof SessionError));
    await setImmediate();
    assert.deepEqual(events.at(-1)?.data, { type: "state", state: "interrupted" });
    assert.doesNotMatch(JSON.stringify(events), /private/);
    await manager.close(key);
    f.logout();
    const [connection] = await manager.discover();
    assert.equal(connection.options.length, 0);
    assert.match(connection.issue ?? "", /Sign in/);
  });
}

test("Antigravity refuses persistent grants, unsupported roles, workflow and unadvertised resume", async () => {
  const f = mockAgy(false);
  const { manager, spec, refs, events } = await setup(f.adapter);
  const key = await manager.open(spec);
  await manager.prompt(key, "persistent");
  assert.deepEqual(f.decisions, ["cancelled"]);
  assert.equal(
    events.some((e) => e.data.type === "offer"),
    false,
  );
  await manager.close(key);
  await assert.rejects(manager.resume({ ...spec, generation: 2 }, refs[0]), /unavailable/);
  await assert.rejects(
    manager.open({ ...spec, generation: 3, workflow: { skillRoots: ["/skill"] } }),
    /skills/,
  );
  await assert.rejects(
    manager.open({ selection: spec.selection, role: "first-mate", generation: 4, taskId: "other" }),
    /First Mate/,
  );
  assert.equal(f.loads(), 0);
});

test("Claude scopes tools, forwards questions and helpers, and isolates First Mate", async () => {
  const f = mockClaude();
  const { manager, spec, refs, events } = await setup(f.adapter);
  const key = await manager.open(spec);
  const options = f.calls.at(-1);
  assert.equal(options?.pathToClaudeCodeExecutable, "/installed/claude");
  assert.equal(options?.permissionMode, "default");
  assert.equal(options?.allowedTools, undefined);
  assert.deepEqual(options?.settingSources, []);
  await manager.prompt(key, "question");
  assert.deepEqual(f.decisions, ["allow"]);
  assert.deepEqual(
    events.flatMap((e) => (e.data.type === "helper" ? [e.data.state] : [])),
    ["running", "completed"],
  );
  await manager.close(key);
  f.forget();
  await assert.rejects(manager.resume({ ...spec, generation: 2 }, refs[0]), /history/);
  const mate = await manager.open({
    taskId: "other",
    generation: 1,
    selection: spec.selection,
    role: "first-mate",
  });
  const isolated = f.calls.at(-1);
  assert.deepEqual(isolated?.tools, []);
  assert.deepEqual(isolated?.plugins, []);
  assert.equal(isolated?.strictMcpConfig, true);
  assert.equal(isolated?.persistSession, false);
  assert.equal(isolated?.verbatimPrompts, true);
  assert.equal(isolated?.cwd, "/");
  await manager.prompt(mate, "allow");
  assert.deepEqual(f.decisions, ["allow", "deny"]);
  assert.equal(refs.length, 1);
  await manager.close(mate);
  f.remove();
  assert.match((await f.adapter.discover()).issue ?? "", /Install Claude/);
});

test("Claude stages only selected skills and supporting files until the session closes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aetheris-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = ["forge", "approve-plan", "ship-plan"].map((n) => join(root, n));
  for (const dir of roots) {
    await mkdir(dir);
    await writeFile(join(dir, "SKILL.md"), "fake");
  }
  await writeFile(join(roots[0], "support.txt"), "shared");
  await writeFile(join(root, ".mcp.json"), "{}");
  const f = mockClaude(root);
  const { manager, spec } = await setup(f.adapter);
  await assert.rejects(f.adapter.workflowCommands(roots.slice(0, 2)), /workflow/);
  assert.deepEqual(await f.adapter.workflowCommands(roots), [
    "workflow:forge",
    "workflow:approve-plan",
    "workflow:ship-plan",
  ]);
  const key = await manager.open({ ...spec, workflow: { skillRoots: roots } });
  const plugin = f.calls.at(-1)?.plugins?.[0];
  assert.ok(plugin?.skipMcpDiscovery);
  assert.deepEqual((await readdir(plugin.path)).sort(), [".claude-plugin", "skills"]);
  const support = join(plugin.path, "skills/forge/support.txt");
  assert.equal(await readFile(support, "utf8"), "shared");
  await writeFile(support, "changed");
  assert.equal(await readFile(join(roots[0], "support.txt"), "utf8"), "shared");
  await manager.close(key);
  await assert.rejects(readdir(plugin.path), /ENOENT/);
});

test("malformed ACP version and missing client cannot open sessions", async () => {
  const invalid = new AntigravityAdapter(async (app) =>
    app.connect(new AgentApp().onRequest("initialize", () => ({ protocolVersion: -1 }))),
  );
  assert.deepEqual((await invalid.discover()).options, []);
  const missing = new AntigravityAdapter(async () => {
    throw new SessionError("Install agy.");
  });
  assert.match((await missing.discover()).issue ?? "", /Install agy/);
});
