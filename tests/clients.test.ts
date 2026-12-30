import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { PassThrough, Readable } from "node:stream";
import { AgentApp, type ClientConnection, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { askHome } from "../src/main/briefing";
import { AntigravityAdapter } from "../src/main/session/antigravity";
import { ClaudeAdapter } from "../src/main/session/claude";
import {
  type SessionAdapter,
  SessionError,
  SessionManager,
  type SessionResume,
  WORKER_CARD_RULE,
  WORKER_DELIVERY_RULE,
  deliveryRule,
} from "../src/main/session/manager";
import { longTicket } from "../.harness/fixture";
import { resolveCommands, workflowResources } from "../src/main/skills";
import {
  askFolders,
  askGlobs,
  escapes,
  freeGlobs,
  scopeTree,
  snapshot,
  variants,
} from "./scope-tree";
import type { SessionEvent } from "../src/shared/session";

// Like the SDK's stream: a buffered frame is read with no wait, so what a finished turn
// starts has not run yet. An array from the source is frames the client has buffered.
function sdkStream(source: AsyncIterator<SDKMessage | SDKMessage[]>): AsyncIterator<SDKMessage> {
  const buffered: SDKMessage[] = [];
  const next = (): Promise<IteratorResult<SDKMessage>> => {
    const value = buffered.shift();
    if (value) return Promise.resolve({ done: false, value });
    return source.next().then((read) => {
      if (read.done) return read;
      buffered.push(...[read.value].flat());
      return next();
    });
  };
  return { next };
}

function mockClaude(profile = "/fixture") {
  const calls: Options[] = [];
  const frames: unknown[] = [];
  const prompts: string[] = [];
  const decisions: string[] = [];
  const denials: string[] = [];
  const written: { uuid?: string; priority?: string }[] = [];
  // The stream of a "script" prompt: the test writes every frame itself.
  let script: PassThrough | undefined;
  let interrupts = 0;
  const interruptOptions: unknown[] = [];
  let receipt = async (): Promise<unknown> => undefined;
  // What the client has been sent and the mock has not read yet.
  let readInput = (): unknown => null;
  let installed = true;
  let history = true;
  const helpers = [{ name: "general-purpose", description: "test" }];
  const commands = [
    "workflow:forge",
    "workflow:approve-plan",
    "workflow:ship-plan",
    "unrelated",
  ].map((name) => ({ name, description: "test", argumentHint: "", builtin: false }));
  let signedIn = true;
  const adapter = new ClaudeAdapter(
    profile,
    {
      executable: async () => (installed ? "/installed/claude" : undefined),
      history: async (sessionId, { dir }) => (history ? { sessionId, cwd: dir } : undefined),
      launch({ prompt, options }) {
        calls.push(options);
        if (prompt instanceof Readable) readInput = () => prompt.read();
        const session_id = options.sessionId ?? options.resume;
        let own: PassThrough | undefined;
        async function* replies(): AsyncGenerator<SDKMessage | SDKMessage[]> {
          for await (const message of prompt) {
            const text = String(message.message.content);
            prompts.push(text);
            written.push(message);
            if (text === "script") {
              own = script = new PassThrough({ objectMode: true });
              for await (const item of own) {
                if (item === "eof") throw new Error("private error");
                const frames = [item].flat();
                yield frames.map(
                  (f) => ({ session_id, uuid: crypto.randomUUID(), ...f }) as SDKMessage,
                );
              }
              continue;
            }
            yield { type: "system", subtype: "init", session_id } as SDKMessage;
            yield {
              type: "user",
              isReplay: true,
              session_id,
              uuid: message.uuid,
              message: message.message,
            } as SDKMessage;
            if (text === "disconnect") throw new Error("private error");
            if (text === "hold") continue;
            if (text.includes(longTicket)) {
              yield { type: "result", session_id, subtype: "success" } as SDKMessage;
              continue;
            }
            if (text === "events" || text === "fail" || text.startsWith("You are Xenon")) {
              for (const frame of frames)
                yield {
                  session_id,
                  uuid: crypto.randomUUID(),
                  ...(frame as object),
                } as SDKMessage;
              yield {
                type: "result",
                session_id,
                subtype: "success",
                is_error: text !== "events",
              } as SDKMessage;
              continue;
            }
            if (text === "lavish") {
              const output =
                'session:\n  file: /fixture/local reviews/plan.html\n  url: "http://127.0.0.1:4387/session/9384783478347834"\n  status: opened\nnext_step: Poll for feedback.';
              yield {
                type: "assistant",
                session_id,
                uuid: crypto.randomUUID(),
                parent_tool_use_id: null,
                message: {
                  content: [
                    {
                      type: "tool_use",
                      id: "review",
                      name: "Bash",
                      input: { command: 'bunx lavish-axi "local reviews/plan.html"' },
                    },
                  ],
                },
              } as SDKMessage;
              for (const tool_use_id of ["unrelated", "review", "review"]) {
                yield {
                  type: "user",
                  session_id,
                  message: {
                    role: "user",
                    content: [{ type: "tool_result", tool_use_id, content: output }],
                  },
                } as SDKMessage;
              }
              yield {
                type: "result",
                session_id,
                subtype: "success",
                is_error: false,
              } as SDKMessage;
              continue;
            }
            const long = text === "long";
            const asking = text === "question" || long;
            const many = text === "questions";
            const reply = await options.canUseTool?.(
              asking || many ? "AskUserQuestion" : "Bash",
              many
                ? {
                    questions: [
                      {
                        question: "Keep?",
                        options: [
                          {
                            label: "Keep (Recommended)",
                            description: "As is",
                            preview: "a -> a",
                          },
                          { label: "Drop" },
                        ],
                      },
                      { question: "Which?", multiSelect: true, options: [{ label: "A" }] },
                      { question: "Why?", options: [{ label: "B" }] },
                    ],
                  }
                : asking
                  ? {
                      questions: [
                        {
                          question: "Pick",
                          options: [
                            { label: "One", ...(long && { preview: "x".repeat(4001) }) },
                            { label: "Two" },
                          ],
                        },
                      ],
                    }
                  : { command: "pwd" },
              { signal: new AbortController().signal, toolUseID: text, requestId: text },
            );
            if (reply?.behavior === "allow" && asking)
              assert.deepEqual(reply.updatedInput?.answers, { Pick: "Two" });
            if (reply?.behavior === "allow" && many)
              assert.deepEqual(reply.updatedInput?.answers, {
                "Keep?": "Two",
                "Which?": "Two",
                "Why?": "Two",
              });
            if (!many) decisions.push(reply?.behavior ?? "none");
            if (reply?.behavior === "deny") denials.push(reply.message);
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
              task_type: "local_agent",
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
            yield {
              type: "result",
              session_id,
              subtype: "success",
              is_error: false,
            } as SDKMessage;
          }
        }
        return {
          async initializationResult() {
            return {
              account: signedIn ? { email: "private@example.test" } : { tokenSource: "none" },
              models: [{ value: "sonnet", displayName: "Sonnet", description: "test" }],
              agents: helpers,
              commands,
            };
          },
          [Symbol.asyncIterator]: () => sdkStream(replies()),
          async interrupt(options?: unknown) {
            interrupts++;
            interruptOptions.push(options);
            return receipt();
          },
          close() {
            own?.end();
          },
        };
      },
    },
    profile,
  );
  return {
    adapter,
    frames,
    helpers,
    commands,
    calls,
    prompts,
    written,
    decisions,
    denials,
    interrupts: () => interrupts,
    interruptOptions,
    readInput: () => readInput(),
    onInterrupt: (answer: () => Promise<unknown>) => {
      receipt = answer;
    },
    // Both turns of the event loop: one for the frames, one for what a finished turn starts.
    async send(...frames: unknown[]) {
      for (const frame of frames) script?.write(frame);
      await setImmediate();
      await setImmediate();
    },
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
        if (text === "tools") {
          for (const update of [
            { sessionUpdate: "tool_call", toolCallId: "one", title: "Run tests" },
            {
              sessionUpdate: "tool_call",
              toolCallId: "two",
              title: "Read notes",
              status: "completed",
            },
            { sessionUpdate: "tool_call_update", toolCallId: "one", status: "in_progress" },
            { sessionUpdate: "tool_call_update", toolCallId: "one", status: "failed" },
          ] as const)
            await client.notify("session/update", { sessionId, update });
          return { stopReason: "end_turn" };
        }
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
      // "pending" stays unanswered.
      if (e.data.type !== "offer" || e.data.offer.id === "pending") return;
      const { offer } = e.data;
      queueMicrotask(() => {
        const key = { id: offer.id, revision: offer.revision };
        manager.answer(
          e,
          offer.kind === "question"
            ? { ...key, kind: "question", text: "Two" }
            : {
                ...key,
                kind: "permission",
                allow: offer.id === "allow",
                message: offer.id === "why" ? "too risky" : undefined,
              },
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

test("Claude questions authorize only scoped reads, without permission offers", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aetheris-claude-scope-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "checkout");
  const outside = join(root, "checkout-other");
  await mkdir(join(worktree, "src"), { recursive: true });
  await writeFile(outside, "fixture");
  const metadata = join(root, "source", ".git");
  await mkdir(metadata, { recursive: true });
  await writeFile(join(metadata, "config"), "fixture");
  await writeFile(join(worktree, ".git"), `gitdir: ${metadata}`);
  const file = join(worktree, "src", "notes");
  await writeFile(file, "notes");
  const f = mockClaude(root);
  const { manager, spec, events, refs } = await setup(f.adapter);
  const worker = { ...spec, worktree, readOnly: true };
  const key = await manager.open(worker);
  const options = f.calls.at(-1);
  assert.deepEqual(options?.tools, ["Read", "Glob", "Grep"]);
  assert.equal(options?.systemPrompt, undefined);
  assert.deepEqual(options?.settings, { permissions: { ask: options?.tools } });
  assert.equal(options?.verbatimPrompts, true);
  assert.deepEqual(options?.skills, []);
  assert.deepEqual(options?.settingSources, []);
  assert.deepEqual(options?.mcpServers, {});
  const permit = options?.canUseTool;
  assert.ok(permit);
  const controller = new AbortController();
  const ask = async (name: string, input: Record<string, unknown>) => {
    const result = await permit(name, input, {
      signal: controller.signal,
      toolUseID: "test",
      requestId: "test",
    });
    assert.ok(result);
    return result;
  };
  assert.deepEqual(await ask("Read", { file_path: "src/notes" }), {
    behavior: "allow",
    updatedInput: { file_path: file },
  });
  for (const tool of ["Glob", "Grep"]) {
    const result = await ask(tool, { pattern: "notes" });
    assert.ok(result.behavior === "allow");
    assert.equal(result.updatedInput?.path, worktree);
  }
  for (const bad of [
    outside,
    ` ${outside}`,
    " ",
    "*.git *.ts",
    "../notes",
    "src/../*",
    "~/*",
    ".git",
    7,
  ]) {
    assert.equal((await ask("Glob", { pattern: bad, path: "src" })).behavior, "deny");
    assert.equal((await ask("Grep", { pattern: "notes", glob: bad })).behavior, "deny");
  }
  await symlink("src/notes", join(worktree, "inside"));
  for (const tool of ["Glob", "Grep"])
    assert.equal((await ask(tool, { pattern: "notes" })).behavior, "allow");
  // Dangling alone, so no escape link is what denies.
  await symlink(join(root, "absent"), join(worktree, "dangling"));
  for (const tool of ["Glob", "Grep"])
    assert.equal((await ask(tool, { pattern: "notes" })).behavior, "deny");
  await symlink(outside, join(worktree, "src", "escape"));
  await symlink(root, join(worktree, "other"));
  for (const file_path of [
    outside,
    "../checkout-other",
    join(metadata, "config"),
    "~/fixture",
    "src/escape",
    "other/checkout-other",
    "dangling",
    ".git",
    ".git/config",
    false,
  ])
    assert.equal((await ask("Read", { file_path })).behavior, "deny");
  for (const tool of ["Glob", "Grep", "Write", "Edit", "Agent", "Bash", "Skill"]) {
    assert.equal((await ask(tool, { pattern: "notes", path: "src" })).behavior, "deny");
  }
  assert.equal((await ask("Read", { file_path: file, extra: outside })).behavior, "deny");
  controller.abort();
  assert.equal((await ask("Read", { file_path: file })).behavior, "deny");
  await manager.close(key);
  const resumed = await manager.resume({ ...worker, generation: 2 }, refs[0]);
  assert.deepEqual(f.calls.at(-1)?.tools, options.tools);
  await manager.prompt(resumed, "allow");
  assert.deepEqual(f.decisions, ["deny"]);
  assert.ok(!events.some((e) => e.data.type === "offer"));
  await manager.close(resumed);
});

test("Claude editing workers read and edit inside their worktree without asking", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aetheris-claude-edit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { worktree, outside } = await scopeTree(root);
  const f = mockClaude(root);
  const { manager, spec, events, refs } = await setup(f.adapter);
  const key = await manager.open({ ...spec, worktree });
  let permit = f.calls.at(-1)?.canUseTool;
  const offers = () => events.filter((event) => event.data.type === "offer").length;
  // Claude sends absolute file paths. `join` would resolve "..", which is what is tested.
  const at = (path: string) => `${worktree}/${path}`;
  let count = 0;
  const call = async (
    tool: string,
    input: Record<string, unknown>,
    { id = `ask-${++count}`, blockedPath }: { id?: string; blockedPath?: string } = {},
  ) => {
    const before = offers();
    assert.ok(permit);
    const result = await permit(tool, input, {
      signal: new AbortController().signal,
      toolUseID: id,
      requestId: id,
      blockedPath,
    });
    assert.ok(result);
    // The client is a mock, so do here what the real one does with an input it was allowed.
    if (result.behavior === "allow") {
      assert.deepEqual(result.updatedInput, input);
      if (tool === "Write") {
        const file = resolve(worktree, String(result.updatedInput?.file_path));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, String(result.updatedInput?.content));
      }
      if (tool === "Edit") {
        const file = resolve(worktree, String(result.updatedInput?.file_path));
        const text = await readFile(file, "utf8");
        await writeFile(
          file,
          text.replace(
            String(result.updatedInput?.old_string),
            String(result.updatedInput?.new_string),
          ),
        );
      }
    }
    return `${result.behavior}, ${offers() - before} card`;
  };
  const read = (file_path: string) => ["Read", { file_path }] as const;
  const write = (file_path: string) => ["Write", { file_path, content: "CHANGED" }] as const;
  const edit = (file_path: string) =>
    [
      "Edit",
      { file_path, old_string: "OUTSIDE", new_string: "CHANGED", replace_all: false },
    ] as const;
  const filtered = (glob: string, path?: string) =>
    [
      ["Glob", { pattern: glob, ...(path && { path }) }],
      ["Grep", { pattern: "INSIDE", glob, ...(path && { path }) }],
    ] as const;

  // Every one of these asks, and a denial leaves every file as it was.
  const asking = [
    ...[...escapes.map(at), join(outside, "secret.txt"), at(" "), "notes.txt"].flatMap((path) => [
      read(path),
      write(path),
      edit(path),
    ]),
    ...variants.map((path) => read(at(path))),
    // Writing through a hard link changes the file outside too.
    write(at("hard/twin.txt")),
    edit(at("hard/twin.txt")),
    ...[...askFolders, outside, ""].flatMap((path) => [
      ["Glob", { path, pattern: "*" }] as const,
      ["Grep", { path, pattern: "I" }] as const,
    ]),
    ...askGlobs(outside).flatMap((glob) => filtered(glob)),
    // The glob filters below the search path, so its leading parts resolve from there.
    ...filtered("link/**", "sub"),
    // An input that this version does not know, and tools that are not path tools.
    ["Read", { file_path: at("notes.txt"), extra: outside }] as const,
    ["Write", { file_path: at("new.txt"), content: "CHANGED", mode: "append" }] as const,
    ["Bash", { command: "pwd" }] as const,
    ["Agent", { prompt: "review" }] as const,
  ];
  const before = await snapshot(root);
  for (const [tool, input] of asking)
    assert.equal(await call(tool, input), "deny, 1 card", `${tool} ${JSON.stringify(input)}`);
  // The client says the path leads outside, whatever it looks like.
  for (const [tool, input] of [
    read(at("notes.txt")),
    write(at("new.txt")),
    ["Glob", { pattern: "*" }] as const,
    ["Grep", { pattern: "INSIDE" }] as const,
  ])
    assert.equal(await call(tool, input, { blockedPath: outside }), "deny, 1 card", tool);
  assert.deepEqual(await snapshot(root), before);

  // Not one of these asks.
  for (const [tool, input] of [
    read(at("notes.txt")),
    read(at("in/a.ts")),
    read(at("hard/twin.txt")),
    ["Glob", { pattern: "*" }] as const,
    ["Glob", { path: "hard", pattern: "*" }] as const,
    ["Grep", { pattern: "INSIDE" }] as const,
    ["Grep", { path: at("notes.txt"), pattern: "INSIDE" }] as const,
    ...[...freeGlobs, at("src/**")].flatMap((glob) => filtered(glob)),
    write(at("fresh/deep/new.ts")),
    write(at("in/linked.ts")),
    write(at("missing it's \u00e9.txt")),
    ["Edit", { file_path: at("src/a.ts"), old_string: "INSIDE", new_string: "EDITED" }] as const,
    ["Write", { file_path: at("large.txt"), content: "x".repeat(40000) }] as const,
  ])
    assert.equal(await call(tool, input), "allow, 0 card", `${tool} ${Object.values(input)[0]}`);
  assert.equal(await readFile(at("fresh/deep/new.ts"), "utf8"), "CHANGED");
  assert.equal(await readFile(at("src/linked.ts"), "utf8"), "CHANGED");
  assert.equal(await readFile(at("src/a.ts"), "utf8"), "EDITED");
  assert.equal((await readFile(at("large.txt"), "utf8")).length, 40000);

  // The size limit still refuses a large command, without a card.
  assert.equal(await call("Bash", { command: "x".repeat(32000) }), "deny, 0 card");

  // Allowed, the same call does reach outside: the unchanged files above were not by chance.
  assert.equal(await call(...write(at("out/new.txt")), { id: "allow" }), "allow, 1 card");
  assert.equal(await readFile(join(outside, "new.txt"), "utf8"), "CHANGED");
  await manager.close(key);

  // A resumed session runs nothing before its first new prompt, not even a free call.
  const resumed = await manager.resume({ ...spec, worktree, generation: 2 }, refs[0]);
  permit = f.calls.at(-1)?.canUseTool;
  assert.equal(await call(...write(at("early.txt"))), "deny, 0 card");
  await assert.rejects(readFile(at("early.txt")), { code: "ENOENT" });
  await manager.prompt(resumed, "deny");
  assert.equal(await call(...write(at("early.txt"))), "allow, 0 card");
  await manager.close(resumed);

  // A read-only task keeps its stricter check, and raises no card for it.
  const reader = await manager.open({ ...spec, taskId: "reader", worktree, readOnly: true });
  const strict = f.calls.at(-1)?.canUseTool;
  assert.ok(strict);
  const cards = offers();
  // "src" holds no link, so the pattern is what the stricter check refuses.
  for (const [glob, behavior] of [
    ["*.ts", "allow"],
    ["**/*.{ts,tsx}", "deny"],
  ])
    for (const [tool, input] of filtered(glob, "src")) {
      const result = await strict(tool, input, {
        signal: new AbortController().signal,
        toolUseID: "strict",
        requestId: "strict",
      });
      assert.equal(result?.behavior, behavior, `${tool} ${glob}`);
    }
  assert.equal(offers(), cards);
  await manager.close(reader);
});

test("Claude returns the user's denial reason to the model", async () => {
  const f = mockClaude();
  const { manager, spec } = await setup(f.adapter);
  const key = await manager.open(spec);
  await manager.prompt(key, "deny");
  await manager.prompt(key, "why");
  assert.deepEqual(f.denials, ["Permission not granted.", "Denied by the user: too risky"]);
  await manager.close(key);
});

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

test("Claude sends ordinary prompts as written and names the target, also after a resume", async () => {
  const f = mockClaude();
  const { manager, spec, refs } = await setup(f.adapter);
  const delivery = { target: "development", remote: true, branch: "fix-login" };
  const appended = () => {
    const prompt = f.calls.at(-1)?.systemPrompt;
    return typeof prompt === "object" && "append" in prompt ? prompt.append : undefined;
  };
  const key = await manager.open({ ...spec, delivery });
  assert.equal(f.calls.at(-1)?.verbatimPrompts, true);
  assert.equal(appended(), `${deliveryRule(delivery)}\n\n${WORKER_CARD_RULE}`);
  await manager.prompt(key, "allow");
  await manager.prompt(key, longTicket);
  assert.equal(f.prompts.at(-1), longTicket);
  await manager.close(key);
  await manager.close(await manager.resume({ ...spec, delivery, generation: 2 }, refs[0]));
  assert.equal(appended(), `${deliveryRule(delivery)}\n\n${WORKER_CARD_RULE}`);

  assert.match(
    deliveryRule(delivery),
    /^This task's target branch is "development"\. If you push .* asks for a base branch\. You are already on the branch "fix-login"/,
  );
  assert.match(
    deliveryRule({ target: "main", remote: false }),
    /^This task's target branch is the local branch "main"\. Use it wherever a workflow asks for a base branch\. Before you push/,
  );
  assert.equal(deliveryRule(), WORKER_DELIVERY_RULE);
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
  assert.deepEqual(options?.systemPrompt, {
    type: "preset",
    preset: "claude_code",
    append: `${WORKER_DELIVERY_RULE}\n\n${WORKER_CARD_RULE}`,
  });
  await manager.prompt(key, "question");
  assert.deepEqual(f.decisions, ["allow"]);
  assert.deepEqual(
    events.flatMap((e) => (e.data.type === "helper" ? [e.data.state] : [])),
    ["running", "completed"],
  );
  await manager.prompt(key, "questions");
  assert.deepEqual(
    events.flatMap(({ data }) => (data.type === "offer" ? [data.offer] : [])).slice(1),
    [
      {
        kind: "question",
        id: "questions-0",
        revision: 1,
        text: "Keep?",
        options: [
          { label: "Keep", description: "As is", preview: "a -> a", recommended: true },
          { label: "Drop" },
        ],
        step: { index: 1, total: 3 },
      },
      {
        kind: "question",
        id: "questions-1",
        revision: 1,
        text: "Which?",
        options: [{ label: "A" }],
        multiSelect: true,
        step: { index: 2, total: 3 },
      },
      {
        kind: "question",
        id: "questions-2",
        revision: 1,
        text: "Why?",
        options: [{ label: "B" }],
        step: { index: 3, total: 3 },
      },
    ],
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
  assert.doesNotMatch(JSON.stringify(isolated?.systemPrompt), /pull request/);
  assert.ok(!JSON.stringify(isolated?.systemPrompt).includes(WORKER_CARD_RULE));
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

test("Claude forwards a question whose option preview runs past 4000 characters", async () => {
  const f = mockClaude();
  const { manager, spec, events } = await setup(f.adapter);
  const key = await manager.open(spec);
  await manager.prompt(key, "long");
  assert.deepEqual(f.decisions, ["allow"]);
  const offer = events.flatMap(({ data }) => (data.type === "offer" ? [data.offer] : []))[0];
  assert.equal(offer?.kind === "question" && offer.options?.[0]?.preview?.length, 4001);
  await manager.close(key);
});

async function makeWorkflow(root: string) {
  for (const [name, resources] of Object.entries(workflowResources)) {
    for (const file of ["SKILL.md", ...resources]) {
      const path = join(root, name, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "fake");
    }
  }
  return Object.keys(workflowResources).map((n) => join(root, n));
}

test("Claude stages only selected skills and supporting files until the session closes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aetheris-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = await makeWorkflow(root);
  await writeFile(join(roots[0], "support.txt"), "shared");
  await writeFile(join(root, ".mcp.json"), "{}");
  await mkdir(join(root, "unrelated"));
  await writeFile(join(root, "unrelated/SKILL.md"), "unrelated");
  const f = mockClaude(root);
  const { manager, spec } = await setup(f.adapter);
  await assert.rejects(f.adapter.workflowCommands(roots.slice(0, 2)), /workflow/);
  assert.deepEqual(await f.adapter.workflowCommands(roots), [
    "workflow:forge",
    "workflow:approve-plan",
    "workflow:ship-plan",
  ]);
  const workflow = await manager.preflightWorkflow("claude");
  assert.deepEqual(workflow.skillRoots, roots);
  assert.equal(workflow.commands.forge, "workflow:forge");
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.calls.at(-1)?.tools, ["Agent", "Skill", "AskUserQuestion"]);
  const key = await manager.open({ ...spec, workflow });
  // `/forge` is a command.
  assert.equal(f.calls.at(-1)?.verbatimPrompts, false);
  await manager.invokeWorkflow(key, { kind: "forge", brief: longTicket });
  assert.equal(f.prompts.at(-1), `/workflow:forge ${longTicket}`);
  const plugin = f.calls.at(-1)?.plugins?.[0];
  assert.ok(plugin?.skipMcpDiscovery);
  assert.deepEqual((await readdir(plugin.path)).sort(), [".claude-plugin", "skills"]);
  assert.deepEqual(
    (await readdir(join(plugin.path, "skills"))).sort(),
    Object.keys(workflowResources).sort(),
  );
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

test("command resolution binds one complete plugin namespace and rejects ambiguous names", () => {
  const names = ["local:forge", "local:approve-plan", "local:ship-plan"];
  assert.deepEqual(resolveCommands(names), {
    forge: "local:forge",
    approvePlan: "local:approve-plan",
    shipPlan: "local:ship-plan",
  });
  assert.throws(() => resolveCommands([...names, "local:forge"]), /forge/);
  assert.throws(() => resolveCommands(["foreign:forge", ...names.slice(1)]), /single/);
  assert.throws(() => resolveCommands(["forge", ...names.slice(1)]), /forge/);
});

test("preflight fails closed on missing helpers, command shadowing and vanished supporting files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aetheris-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = await makeWorkflow(root);
  const f = mockClaude(root);
  const { manager, spec } = await setup(f.adapter);
  assert.equal((await manager.discover())[0].options[0].workflow, true);
  f.helpers[0].name = "Explore";
  assert.equal((await manager.discover())[0].options[0].workflow, false);
  await assert.rejects(manager.preflightWorkflow("claude"), /workflow/);
  f.helpers[0].name = "general-purpose";
  f.commands.push({ ...f.commands[0], builtin: true });
  await assert.rejects(manager.preflightWorkflow("claude"), /forge/);
  f.commands.pop();
  const helper = join(root, "pick-tier/tier.mjs");
  await rm(helper);
  const [connection] = await manager.discover();
  assert.equal(connection.options[0].workflow, false);
  assert.match(connection.workflowIssue ?? "", /pick-tier\/tier.mjs/);
  assert.ok(!JSON.stringify(connection).includes(root));
  await symlink(join(root, "forge/SKILL.md"), helper);
  await assert.rejects(manager.preflightWorkflow("claude"), /tier.mjs/);
  const launches = f.calls.length;
  await assert.rejects(manager.open({ ...spec, workflow: { skillRoots: roots } }), /workflow/);
  assert.equal(f.calls.length, launches + 1); // account check only
  assert.deepEqual(f.prompts, []);
  const key = await manager.open({ ...spec, taskId: "ordinary" });
  await manager.prompt(key, "ordinary");
  assert.deepEqual(f.prompts, ["ordinary"]);
  assert.deepEqual(f.calls.at(-1)?.plugins, []);
  await manager.close(key);
  assert.ok(!(await readdir(root)).some((name) => name.startsWith("claude-workflow-")));
});

test("Claude attributes a TOON Lavish receipt to the parent tool call only once", async () => {
  const { manager, events, spec } = await setup(mockClaude().adapter);
  const key = await manager.open(spec);
  await manager.prompt(key, "lavish");
  assert.deepEqual(
    events.flatMap(({ data }) => (data.type === "review" ? [data] : [])),
    [
      {
        type: "review",
        file: "/fixture/local reviews/plan.html",
        url: "http://127.0.0.1:4387/session/9384783478347834",
      },
    ],
  );
  await manager.close(key);
});

test("Claude binds approval and the runner to parent tool calls, and excludes non-agent tasks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "aetheris-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await makeWorkflow(root);
  const f = mockClaude(root);
  const { manager, spec, events } = await setup(f.adapter);
  const workflow = await manager.preflightWorkflow("claude");
  const key = await manager.open({ ...spec, workflow });
  const start = {
    type: "system",
    subtype: "task_started",
    task_type: "local_agent",
    task_id: "a",
    run_id: "01",
  };
  f.frames.push(
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "approve",
            name: "Skill",
            input: { skill: workflow.commands.approvePlan },
          },
          {
            type: "tool_use",
            id: "run",
            name: "Agent",
            input: {
              prompt:
                "Read /fixture/.plans/old for context. Run the workflow:ship-plan skill with arguments /fixture/.plans/notes phased",
            },
          },
        ],
      },
    },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "approve" }] } },
    { ...start, task_type: "local_bash" },
    { ...start, ambient: true },
    { ...start, tool_use_id: "run" },
    {
      ...start,
      task_id: "single",
      prompt: "Run the workflow:ship-plan skill with arguments /fixture/.plans/notes phased",
    },
    {
      ...start,
      task_id: "ambiguous",
      prompt: "Run ship-plan /fixture/.plans/a phased or run ship-plan /fixture/.plans/b simple",
    },
    {
      ...start,
      task_id: "unbound",
      prompt: "Run ship-plan later. Read /fixture/.plans/a for context.",
    },
    {
      ...start,
      task_id: "b",
      run_id: "02",
      parent_task_id: "a",
      prompt: "run ship-plan /outside/.plans/other phased",
    },
    { type: "system", subtype: "task_notification", status: "stopped", task_id: "b", run_id: "02" },
    ...["a", "single", "ambiguous", "unbound"].map((task_id) => ({
      type: "system",
      subtype: "task_notification",
      status: "completed",
      task_id,
      run_id: "01",
    })),
  );
  await manager.prompt(key, "events");
  assert.equal(events.filter((e) => e.data.type === "approve-plan").length, 1);
  assert.deepEqual(
    events.flatMap(({ data }) =>
      data.type === "helper"
        ? [[data.id, data.runId, data.parentId, data.state, data.shipPlan]]
        : [],
    ),
    [
      ["a", "01", undefined, "running", "notes"],
      ["single", "01", undefined, "running", "notes"],
      ["ambiguous", "01", undefined, "running", undefined],
      ["unbound", "01", undefined, "running", undefined],
      ["b", "02", "a", "running", undefined],
      ["b", "02", undefined, "stopped", undefined],
      ...["a", "single", "ambiguous", "unbound"].map((id) => [
        id,
        "01",
        undefined,
        "completed",
        undefined,
      ]),
    ],
  );
  await manager.close(key);
});

test("Xenon reports Claude errors even for success results marked is_error, without provider prose", async () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const [error, expected, structured] of [
    ["rate_limit", /usage limit.*2 PM/, false],
    ["rate_limit", /weekly usage limit.*after/, true],
    ["authentication_failed", /Sign in/],
    ["billing_error", /billing/],
    ["overloaded", /temporarily unavailable/],
    ["model_not_found", /choose another model/],
    ["unknown", /couldn’t finish/],
  ] as const) {
    const f = mockClaude();
    const { spec } = await setup(f.adapter);
    f.frames.push({
      type: "assistant",
      error,
      message: { content: [{ type: "text", text: `private-credential · resets 2pm (${zone})` }] },
    });
    if (structured)
      f.frames.push({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          rateLimitType: "seven_day",
          resetsAt: Math.floor(Date.now() / 1000) + 3600,
        },
      });
    await assert.rejects(
      askHome(
        [],
        [],
        {
          question: "what is this app",
          history: [],
          selection: { ...spec.selection, backend: "claude" },
        },
        [f.adapter],
        new AbortController().signal,
      ),
      (reason) => {
        assert.ok(reason instanceof SessionError);
        assert.match(reason.message, expected);
        assert.doesNotMatch(reason.message, /private-credential/);
        return true;
      },
    );
  }
});

test("Claude workers report the real cause without provider prose", async () => {
  for (const [error, expected] of [
    ["rate_limit", /usage limit was reached/],
    ["overloaded", /temporarily unavailable/],
    ["invalid_request", /shorter request/],
    ["max_output_tokens", /narrower request/],
    ["unknown", /couldn’t finish/],
  ] as const) {
    const f = mockClaude();
    const { manager, spec, events } = await setup(f.adapter);
    const key = await manager.open(spec);
    f.frames.push({
      type: "assistant",
      error,
      message: { content: [{ type: "text", text: "private-credential" }] },
    });
    await assert.rejects(manager.prompt(key, "fail"), expected);
    assert.doesNotMatch(JSON.stringify(events), /private-credential/);
    await manager.close(key);
  }
});

test("a Claude worker reads a rejected rate_limit_event as a usage limit", async () => {
  const f = mockClaude();
  const { manager, spec } = await setup(f.adapter);
  const key = await manager.open(spec);
  f.frames.push({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
  });
  await assert.rejects(manager.prompt(key, "fail"), /usage limit was reached/);
  await manager.close(key);
});

test("an old Claude error never explains a later failure", async () => {
  const limited = [
    {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
    },
    { type: "assistant", error: "rate_limit", message: { content: [] } },
  ];
  const clean = { type: "assistant", message: { content: [{ type: "text", text: "recovered" }] } };
  // Within one turn a clean frame clears the cause; across turns the next prompt does.
  for (const [first, second] of [
    [undefined, [...limited, clean]],
    [limited, []],
  ] as const) {
    const f = mockClaude();
    const { manager, spec } = await setup(f.adapter);
    const key = await manager.open(spec);
    if (first) {
      f.frames.push(...first);
      await manager.prompt(key, "events");
      f.frames.length = 0;
    }
    f.frames.push(...second);
    await assert.rejects(manager.prompt(key, "fail"), /couldn’t finish/);
    await manager.close(key);
  }
});

test("Claude exposes only its in-process attachment MCP tool to eligible workers", {
  timeout: 5000,
}, async (t) => {
  const worktree = await realpath(await mkdtemp(join(tmpdir(), "aetheris-claude-attachment-")));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const f = mockClaude(worktree);
  const connection = await f.adapter.discover();
  const { account, model, provider, backend } = connection.options[0];
  const base = {
    taskId: "attachment",
    generation: 1,
    selection: { account, model, provider, backend },
  } as const;
  const received: unknown[] = [];
  const context = {
    signal: new AbortController().signal,
    emit() {},
    reference() {},
    withdraw() {},
    turn() {},
    ready: () => true,
    async request() {
      return undefined;
    },
    async attachImage(input: unknown) {
      received.push(input);
      return received.length % 2 === 1
        ? ({ ok: true } as const)
        : ({ ok: false, error: "Choose an in-scope image." } as const);
    },
  };
  assert.deepEqual(f.calls.at(-1)?.mcpServers, {});
  for (const readOnly of [false, true]) {
    const session = await f.adapter.open({ ...base, role: "worker", worktree, readOnly }, context);
    const options = f.calls.at(-1);
    assert.equal(options?.strictMcpConfig, true);
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.allowedTools, ["mcp__aetheris__attach_image"]);
    assert.match(JSON.stringify(options.systemPrompt), /Attach image tool/);
    if (readOnly) {
      assert.deepEqual(options.tools, ["Read", "Glob", "Grep"]);
      for (const name of ["Write", "Bash", "mcp__ambient__anything", "mcp__aetheris__other"]) {
        assert.equal(
          (
            await options.canUseTool?.(
              name,
              {},
              {
                signal: context.signal,
                toolUseID: "test",
                requestId: "test",
              },
            )
          )?.behavior,
          "deny",
        );
      }
    }
    assert.deepEqual(Object.keys(options.mcpServers ?? {}), ["aetheris"]);
    const server = options.mcpServers?.aetheris;
    assert.equal(server?.type, "sdk");
    type Transport = Parameters<typeof server.instance.connect>[0];
    let reply: (value: unknown) => void = () => {};
    const loopback: Transport = {
      async start() {},
      async close() {},
      async send(message) {
        reply("result" in message ? message.result : message);
      },
    };
    await server.instance.connect(loopback);
    let id = 0;
    const call = (method: string, params?: Record<string, unknown>) =>
      new Promise<unknown>((resolve) => {
        reply = resolve;
        loopback.onmessage?.({ jsonrpc: "2.0", id: ++id, method, params });
      });
    const list = await call("tools/list");
    assert.deepEqual(
      (list as { tools: { name: string }[] }).tools.map(({ name }) => name),
      ["attach_image"],
    );
    const tool = (args: unknown) => call("tools/call", { name: "attach_image", arguments: args });
    assert.deepEqual(await tool({ path: "shots/a.webp", caption: "Snapshot" }), {
      content: [{ type: "text", text: "Image staged for this answer." }],
      isError: false,
    });
    assert.deepEqual(await tool({ path: "../outside.png" }), {
      content: [{ type: "text", text: "Choose an in-scope image." }],
      isError: true,
    });
    await server.instance.close();
    await session.close();
  }
  assert.deepEqual(received, [
    { path: "shots/a.webp", caption: "Snapshot" },
    { path: "../outside.png" },
    { path: "shots/a.webp", caption: "Snapshot" },
    { path: "../outside.png" },
  ]);
  const mate = await f.adapter.open({ ...base, role: "first-mate" }, context);
  assert.deepEqual(f.calls.at(-1)?.mcpServers, {});
  assert.equal(f.calls.at(-1)?.allowedTools, undefined);
  await mate.close();
});

// Frames of a Claude turn, as the client sends them.
const init = { type: "system", subtype: "init" };
const result = (runId?: string) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  ...(runId && { origin: { kind: "task-notification", runId } }),
});
const says = (text: string) => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "text", text }] },
});
const started = (task: string, extra: object = {}) => ({
  type: "system",
  subtype: "task_started",
  task_type: "local_agent",
  task_id: task,
  run_id: `${task}-run`,
  tool_use_id: `${task}-call`,
  description: "review",
  ...extra,
});
const ended = (task: string, status = "completed") => ({
  type: "system",
  subtype: "task_notification",
  task_id: task,
  run_id: `${task}-run`,
  status,
  summary: "review",
});
const toolResult = (task: string, tool_use_result: object) => ({
  type: "user",
  parent_tool_use_id: null,
  tool_use_result,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: `${task}-call`, content: "done" }],
  },
});
const launched = (task: string) => toolResult(task, { isAsync: true, status: "async_launched" });
const returned = (task: string) => toolResult(task, { status: "completed" });
const echo = (uuid: string | undefined, content = "script") => ({
  type: "user",
  isReplay: true,
  ...(uuid && { uuid }),
  message: { role: "user", content },
});

/** An open turn whose frames the test writes, with the 2-second fallback on a mocked clock. */
async function scripted(t: TestContext) {
  const f = mockClaude();
  const { manager, events, spec } = await setup(f.adapter);
  const key = await manager.open(spec);
  const prompt = manager.prompt(key, "script");
  // A test that expects a failed turn awaits it; the others must not report it unhandled.
  prompt.catch(() => {});
  await setImmediate();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = () =>
    events.flatMap(({ data }) => {
      if (data.type === "text") return [data.text];
      if (data.type === "helper") return [`${data.id} ${data.state}`];
      if (data.type === "end") return [`end ${data.state}: ${data.reason}`];
      return data.type === "state" ? [] : [data.type];
    });
  const turns = () => seen().filter((entry) => entry === "turn-end").length;
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  return { ...f, manager, events, key, prompt, seen, turns, tick };
}

const calls = (parent: string | null, ...uses: [string, string, object][]) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: {
    content: uses.map(([id, name, input]) => ({ type: "tool_use", id, name, input })),
  },
});
const results = (parent: string | null, extra: object, ...ids: [string, boolean?][]) => ({
  type: "user",
  parent_tool_use_id: parent,
  ...extra,
  message: {
    role: "user",
    content: ids.map(([id, is_error]) => ({
      type: "tool_result",
      tool_use_id: id,
      content: is_error ? "private output" : "done",
      ...(is_error && { is_error }),
    })),
  },
});

test("Claude reports the calls of the worker and its helpers, with the patch a result brings", async (t) => {
  const x = await scripted(t);
  const hunk = { oldStart: 3, oldLines: 1, newStart: 3, newLines: 1, lines: ["-old", "+new"] };
  const edit = { file_path: "/fixture/a.ts", old_string: "old", new_string: "new\n" };
  await x.send(
    init,
    calls(
      null,
      ["bash", "Bash", { command: "npm test" }],
      ["edit", "Edit", edit],
      ["write", "Write", { file_path: "/fixture/b.ts", content: "one\ntwo\n" }],
      ["grep", "Grep", { pattern: "notes" }],
      ["ask", "AskUserQuestion", { questions: [] }],
    ),
    calls("helper-call", ["inner", "Edit", edit]),
    results(null, { tool_use_result: "Exit code 1: private output" }, ["bash", true]),
    results(null, { tool_use_result: { structuredPatch: [hunk], originalFile: "secret" } }, [
      "edit",
    ]),
    results(null, { tool_use_result: { type: "create", structuredPatch: [] } }, ["write"]),
    // Two results in one frame: the one detail cannot be laid on either.
    results(null, { tool_use_result: { structuredPatch: [hunk] } }, ["grep"], ["ask"]),
    results("helper-call", {}, ["inner"]),
    result(),
  );
  await x.prompt;
  const input = { kind: "edit", path: "/fixture/a.ts", patch: "-old\n+new" };
  assert.deepEqual(
    x.events.flatMap(({ data }) =>
      data.type === "action" || data.type === "action-end" ? [data] : [],
    ),
    [
      { type: "action", id: "bash", detail: { kind: "command", command: "npm test" } },
      { type: "action", id: "edit", detail: input },
      {
        type: "action",
        id: "write",
        detail: { kind: "edit", path: "/fixture/b.ts", write: true, patch: "+one\n+two" },
      },
      { type: "action", id: "grep", detail: { kind: "tool", name: "Grep", target: "notes" } },
      { type: "action", id: "inner", helper: true, detail: input },
      { type: "action-end", id: "bash", failed: true },
      { type: "action-end", id: "edit", patch: "@@ -3,1 +3,1 @@\n-old\n+new" },
      { type: "action-end", id: "write", created: true },
      { type: "action-end", id: "grep" },
      { type: "action-end", id: "ask" },
      { type: "action-end", id: "inner" },
    ],
  );
  await x.manager.close(x.key);
});

test("Antigravity lists each call by its title, over also in its first report", async () => {
  const f = mockAgy();
  const { manager, spec, events } = await setup(f.adapter);
  const key = await manager.open(spec);
  await manager.prompt(key, "tools");
  assert.deepEqual(
    events.flatMap(({ data }) =>
      data.type === "action" || data.type === "action-end" ? [data] : [],
    ),
    [
      { type: "action", id: "one", detail: { kind: "tool", name: "Run tests" } },
      { type: "action", id: "two", detail: { kind: "tool", name: "Read notes" } },
      { type: "action-end", id: "two" },
      { type: "action-end", id: "one", failed: true },
    ],
  );
  await manager.close(key);
});

test("Claude workers ask for the echo of each line, and First Mate does not", async () => {
  const f = mockClaude();
  const { manager, spec } = await setup(f.adapter);
  const key = await manager.open(spec);
  assert.deepEqual(f.calls.at(-1)?.extraArgs, { "replay-user-messages": null });
  await manager.prompt(key, "allow");
  assert.equal(f.written[0].priority, "next");
  assert.match(f.written[0].uuid ?? "", /^[0-9a-f-]{36}$/);
  await manager.close(key);
  const mate = await manager.open({
    taskId: "other",
    generation: 1,
    selection: spec.selection,
    role: "first-mate",
  });
  assert.equal(f.calls.at(-1)?.extraArgs, undefined);
  await manager.close(mate);
});

test("a background helper that outlives the first result keeps one turn open for its report", async (t) => {
  const x = await scripted(t);
  await x.send(init, started("a"), launched("a"), says("started"), result());
  assert.equal(x.turns(), 0);
  await assert.rejects(x.manager.prompt(x.key, "early"), /active turn/);
  await x.send(ended("a"));
  await x.tick(1999);
  // The report's own turn stops the fallback.
  await x.send(init);
  await x.tick(5000);
  assert.equal(x.turns(), 0);
  await x.send(says("report"), result("a-run"));
  await x.prompt;
  assert.deepEqual(x.seen(), [
    "a running",
    "action-end",
    "started",
    "answered",
    "a completed",
    "report",
    "turn-end",
  ]);
  await x.manager.close(x.key);
});

test("two helpers that end together each get their report into the one turn", async (t) => {
  const x = await scripted(t);
  // The launch result may come before the helper's start.
  await x.send(init, launched("a"), started("a"), started("b"), launched("b"), result());
  await x.send(ended("a"), ended("b"), init, says("report a"));
  // A long report turn: the fallback must not forget the second report meanwhile.
  await x.tick(5000);
  await x.send(result("a-run"));
  await x.tick(1999);
  assert.equal(x.turns(), 0);
  await x.send(init, says("report b"), result("b-run"));
  await x.prompt;
  assert.equal(x.turns(), 1);
  assert.equal(x.seen().at(-2), "report b");
  await x.manager.close(x.key);
});

test("a helper that ends inside a turn is read there, and the turn ends without a wait", async (t) => {
  const x = await scripted(t);
  await x.send(
    init,
    started("a", { is_backgrounded: true }),
    // A background helper is one by either sign.
    returned("a"),
    ended("a"),
    echo(undefined, "<task-notification>\n<task-id>a</task-id>\n</task-notification>"),
    says("report"),
    result(),
  );
  await x.prompt;
  assert.deepEqual(x.seen(), ["a running", "action-end", "a completed", "report", "turn-end"]);
  await x.manager.close(x.key);
});

test("a helper the turn waits for is owed no report, with or without a notice of its end", async (t) => {
  for (const notice of [[ended("a")], []]) {
    const x = await scripted(t);
    // Nested helpers and shells never hold a turn.
    await x.send(
      init,
      started("a"),
      started("nested", { parent_task_id: "a" }),
      started("shell", { task_type: "local_bash" }),
      ...notice,
      returned("a"),
      result(),
    );
    await x.prompt;
    assert.equal(x.turns(), 1);
    await x.manager.close(x.key);
    t.mock.timers.reset();
  }
});

test("a helper that leaves the client's background list is owed its report", async (t) => {
  const x = await scripted(t);
  const list = (...tasks: string[]) => ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: tasks.map((task) => ({ task_id: task, run_id: `${task}-run` })),
  });
  // "b" is never listed, so a list without it says nothing.
  await x.send(init, started("a"), launched("a"), started("b"), launched("b"), list("a"), result());
  await x.send(list());
  await x.tick(5000);
  assert.equal(x.turns(), 0);
  await x.send(ended("b", "stopped"));
  await x.tick(1999);
  assert.equal(x.turns(), 0);
  await x.tick(1);
  await x.prompt;
  assert.equal(x.turns(), 1);
  await x.manager.close(x.key);
});

test("the notice of a helper's end after it left the list changes nothing", async (t) => {
  const x = await scripted(t);
  const tasks = [{ task_id: "a", run_id: "a-run" }];
  const list = { type: "system", subtype: "background_tasks_changed" };
  await x.send(init, started("a"), launched("a"), { ...list, tasks }, result());
  await x.send({ ...list, tasks: [] }, ended("a"), init, says("report"), result("a-run"));
  await x.prompt;
  await x.tick(5000);
  assert.equal(x.turns(), 1);
  assert.equal(x.seen().at(-2), "report");
  await x.manager.close(x.key);
});

test("a waiting helper that moves to the background is waited for", async (t) => {
  const x = await scripted(t);
  const moved = {
    type: "system",
    subtype: "task_updated",
    task_id: "a",
    patch: { is_backgrounded: true },
  };
  await x.send(init, started("a"), moved, returned("a"), result());
  assert.equal(x.turns(), 0);
  await x.send(ended("a"), init, result("a-run"));
  await x.prompt;
  assert.equal(x.turns(), 1);
  await x.manager.close(x.key);
});

test("a shell that ends later starts a turn nobody prompted", async (t) => {
  const x = await scripted(t);
  await x.send(init, started("shell", { task_type: "local_bash" }), result());
  await x.prompt;
  assert.equal(x.turns(), 1);
  await x.send(ended("shell"));
  await x.send(init);
  await assert.rejects(x.manager.prompt(x.key, "early"), /active turn/);
  await x.send(says("the shell ended"), result("shell-run"));
  assert.deepEqual(x.seen(), ["turn-end", "turn-start", "the shell ended", "turn-end"]);
  await x.manager.close(x.key);
});

test("a helper report that never comes ends the turn after 2 seconds", async (t) => {
  const x = await scripted(t);
  await x.send(init, started("a"), launched("a"), result(), ended("a"));
  await x.tick(1999);
  assert.equal(x.turns(), 0);
  await x.tick(1);
  await x.prompt;
  assert.equal(x.turns(), 1);
  await x.manager.close(x.key);
});

test("the client's next turn is not lost when it follows the end of a turn at once", async (t) => {
  // Ended by a result, and by the notice of a stopped helper, which gets no report.
  for (const [before, last] of [
    [[init], result()],
    [[init, started("a"), launched("a"), result()], ended("a", "stopped")],
  ] as const) {
    const x = await scripted(t);
    await x.send(...before);
    await x.send([last, init, says("more"), result("x-run")]);
    assert.deepEqual(
      x.seen().filter((entry) => entry.startsWith("turn") || entry === "more"),
      ["turn-end", "turn-start", "more", "turn-end"],
    );
    await x.manager.close(x.key);
    t.mock.timers.reset();
  }
});

test("a prompt written as the client speaks by itself stays open for its own answer", async (t) => {
  const x = await scripted(t);
  await x.send(init, says("the shell ended"), result("shell-run"));
  assert.equal(x.turns(), 0);
  await x.send(init, echo(x.written[0].uuid), says("mine"), result("other-run"));
  await x.prompt;
  // Its own line is no typed line, and an echoed one needs no result of its own.
  assert.deepEqual(x.seen(), ["the shell ended", "answered", "mine", "turn-end"]);
  await x.manager.close(x.key);
});

test("a Claude turn that waits for a helper still ends once on Stop, lost stream and error", async (t) => {
  for (const [last, state] of [
    [undefined, "stopped"],
    ["eof", "interrupted"],
    [{ type: "result", subtype: "error_during_execution", is_error: true }, "failed"],
  ] as const) {
    // With a helper running, and with the fallback's timer running.
    for (const rest of [[], [ended("a")]]) {
      const x = await scripted(t);
      await x.send(init, started("a"), launched("a"), result(), ...rest);
      if (last) await x.send(last);
      else await x.manager.stop(x.key);
      if (state === "failed") await assert.rejects(x.prompt, /couldn’t finish/);
      else await x.prompt;
      const events = x.events.length;
      await x.tick(5000);
      assert.equal(x.events.length, events);
      assert.equal(x.turns(), 0);
      assert.deepEqual(x.events.findLast((e) => e.data.type === "state")?.data, {
        type: "state",
        state,
      });
      await x.manager.close(x.key);
      t.mock.timers.reset();
    }
  }
});

test("a failed unprompted turn names its own cause, not an earlier one", async (t) => {
  const x = await scripted(t);
  await x.send(init, {
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType: "five_hour" },
  });
  await x.send(result());
  await x.prompt;
  await x.send(init, { type: "result", subtype: "success", is_error: true });
  assert.deepEqual(x.seen(), [
    "turn-end",
    "turn-start",
    "end failed: Claude couldn’t finish the request. Try again or choose another model.",
  ]);
  assert.deepEqual(x.events.at(-1)?.data, { type: "state", state: "failed" });
  await x.manager.close(x.key);
});

const failure = { type: "result", subtype: "error_during_execution", is_error: true };
const backgroundTasks = (...tasks: string[]) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks: tasks.map((task) => ({ task_id: task, run_id: `${task}-run`, task_type: "local_agent" })),
});
const lineIds = (events: SessionEvent[]) =>
  events.flatMap(({ data }) => (data.type === "line" && data.state === "waiting" ? [data.id] : []));

test("a line typed during a command and one typed as the turn ends stay in one turn", async (t) => {
  const x = await scripted(t);
  await x.send(init);
  assert.deepEqual(x.manager.controls(x.key), { interventions: ["steer"], stop: "turn" });
  await x.manager.intervene(x.key, "steer", "only docs");
  const [first] = lineIds(x.events);
  assert.partialDeepStrictEqual(x.readInput(), {
    uuid: first,
    priority: "next",
    message: { content: "only docs" },
  });
  await x.send(echo(first, "only docs"), says("docs only"));
  await x.manager.intervene(x.key, "steer", "and tests");
  const [, second] = lineIds(x.events);
  await x.send(result());
  assert.equal(x.turns(), 0);
  await x.send(echo(second, "and tests"), init, says("tests too"), result());
  await x.prompt;
  assert.deepEqual(x.seen(), [
    "line",
    "line",
    "docs only",
    "line",
    "answered",
    "line",
    "tests too",
    "turn-end",
  ]);
  await x.manager.close(x.key);
});

test("Claude Stop withdraws the waiting line, ends the helpers and returns the words", async (t) => {
  const x = await scripted(t);
  await x.send(
    init,
    started("a", { is_backgrounded: true }),
    launched("a"),
    backgroundTasks("a"),
    // A waiting helper that sends no word of its end.
    started("b"),
  );
  await x.manager.intervene(x.key, "steer", "only docs");
  const [line] = lineIds(x.events);
  let answer = (_receipt: unknown) => {};
  x.onInterrupt(() => new Promise((resolve) => (answer = resolve)));
  const stopped = x.manager.interrupt(x.key);
  assert.deepEqual(x.interruptOptions, [{ cancelQueued: true }]);
  assert.deepEqual(x.manager.controls(x.key), { interventions: [], stop: "turn" });
  // The stopped turn's result is read before the receipt, and the list shrinks before the notice.
  await x.send(failure, backgroundTasks(), ended("a", "stopped"));
  assert.equal(x.turns(), 0);
  answer({ still_queued: [], cancelled: [line, "unknown"] });
  assert.deepEqual(await stopped, ["only docs"]);
  await x.prompt;
  assert.deepEqual(x.events.findLast((e) => e.data.type === "turn-end")?.data, {
    type: "turn-end",
    stopped: true,
  });
  assert.ok(!x.seen().some((entry) => entry.startsWith("end ")));
  await x.manager.close(x.key);
});

test("a Stop that crosses a result hides only its own turn's error", async (t) => {
  const x = await scripted(t);
  await x.send(init);
  await x.manager.intervene(x.key, "steer", "only docs");
  const [line] = lineIds(x.events);
  // An older client answers nothing, so the line still runs.
  const stopped = x.manager.interrupt(x.key);
  const signal = new AbortController().signal;
  const ask = (toolUseID: string) =>
    x.calls.at(-1)?.canUseTool?.("Bash", {}, { signal, toolUseID, requestId: toolUseID });
  assert.equal((await ask("stopping"))?.behavior, "deny");
  await x.send(result());
  assert.equal(x.turns(), 0);
  await x.send(echo(line, "only docs"), init, failure);
  assert.deepEqual(await stopped, []);
  await x.prompt;
  assert.equal(x.turns(), 1);

  const next = assert.rejects(x.manager.prompt(x.key, "script"), /couldn’t finish/);
  // The next message itself raises a permission, and it reaches the user.
  assert.equal((await ask("allow"))?.behavior, "allow");
  await x.send(init, failure);
  await next;
  assert.equal(x.events.filter((e) => e.data.type === "offer").length, 1);
  await x.manager.close(x.key);
});

test("Claude Stop with a permission pending expires it, and the next one reaches the user", async (t) => {
  const x = await scripted(t);
  await x.send(init);
  const client = new AbortController();
  const ask = (toolUseID: string) =>
    x.calls
      .at(-1)
      ?.canUseTool?.("Bash", {}, { signal: client.signal, toolUseID, requestId: toolUseID });
  const asked = ask("pending");
  await setImmediate();
  assert.equal(x.events.filter((e) => e.data.type === "offer").length, 1);
  // The client aborts the waiting call at once.
  x.onInterrupt(async () => {
    client.abort();
    return { still_queued: [], cancelled: [] };
  });
  const stopped = x.manager.interrupt(x.key);
  assert.equal((await asked)?.behavior, "deny");
  await x.send(failure);
  await stopped;
  await x.prompt;
  assert.ok(x.events.some((e) => e.data.type === "expired"));
  assert.deepEqual(x.events.findLast((e) => e.data.type === "turn-end")?.data, {
    type: "turn-end",
    stopped: true,
  });
  assert.ok(!x.seen().some((entry) => entry.startsWith("end ")));

  const next = x.manager.prompt(x.key, "script");
  const allowed = x.calls
    .at(-1)
    ?.canUseTool?.(
      "Bash",
      {},
      { signal: new AbortController().signal, toolUseID: "allow", requestId: "allow" },
    );
  assert.equal((await allowed)?.behavior, "allow");
  await x.send(init, result());
  await next;
  await x.manager.close(x.key);
});
