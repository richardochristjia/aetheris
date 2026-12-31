import assert from "node:assert/strict";
import test from "node:test";
import { gitFixture } from "../.harness/fixture";
import { offlineAdapter, type Scenario } from "../.harness/providers";
import { askFirstMate, askHome, composeBrief, factsFor } from "../src/main/briefing";
import { TaskRunner } from "../src/main/task-runner";
import type { SessionContext } from "../src/main/session/manager";
import {
  briefingRequest,
  homeAsk,
  type BriefingRequest,
  type HomeAsk,
  type TaskSummary,
} from "../src/shared/contracts";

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
  readOnly: false,
  brief: "confidential brief",
  issue: "confidential provider error",
  // The renderer gets the worktree for permission cards. First Mate never receives paths.
  conversation: {
    session: { taskId: "task", backend: "claude", sessionId: "s", generation: 3 },
    worktree: "/Users/confidential/worktree",
    offers: [],
    text: "",
    checkSession: false,
  },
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

test("First Mate's facts ignore what the card shows about a task's commit and its live list", () => {
  const url = "https://github.com/confidential/r/pull/57";
  const facts = factsFor({
    ...task,
    pull: { number: 57, url, state: "open", checks: "failed", review: "changes" },
    merged: "confidential",
    removed: true,
    kept: "confidential",
    actions: 4,
    changes: 2,
  });
  assert.deepEqual(facts, factsFor(task));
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
      text.length > 4096 ? /too long/ : /could not verify/,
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
      /timed out/,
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
    /unavailable/,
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
  const cancelled = assert.rejects(answer, /cancelled/);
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

const alpha = { id: crypto.randomUUID(), name: "alpha" };
const beta = { id: crypto.randomUUID(), name: "beta" };
const home: HomeAsk = { selection, question: "What is running?", history: [] };
const homeTask = (key: string, state: TaskSummary["state"]): TaskSummary => ({
  ...task,
  id: crypto.randomUUID(),
  key,
  state,
  repository: "alpha",
  workflow: undefined,
  brief: `secret brief ${key}`,
});
const proposal = { repository: "alpha", brief: "Add CSV export", mode: "ordinary" };
const homeAdapter = (reply: unknown, seen?: (prompt: string) => void) =>
  offlineAdapter("pi", async (_spec, context, prompt) => {
    seen?.(prompt);
    context.emit({ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) });
  });
const ask = (
  reply: unknown,
  { tasks = [homeTask("ALP-1", "active")], request = home, repos = [alpha, beta] } = {},
) => askHome(tasks, repos, request, [homeAdapter(reply)], new AbortController().signal);

test("a Home question is bounded, strict and carries no facts or paths", () => {
  assert.ok(homeAsk.safeParse(home).success);
  const turn = { ask: "q", answer: "a" };
  assert.ok(homeAsk.safeParse({ ...home, repositoryId: alpha.id, history: [turn, turn] }).success);
  for (const field of [
    { question: " " },
    { question: "x".repeat(40_001) },
    { repositoryId: "alpha" },
    { history: [turn, turn, turn] },
    { history: [{ ask: "q" }] },
    { history: [{ ...turn, extra: 1 }] },
    { history: [{ ask: "x".repeat(40_001), answer: "a" }] },
    { history: [{ ask: "q", answer: "x".repeat(1601) }] },
    { selection: { ...selection, backend: "antigravity" } },
    { facts: { session: "completed" } },
    { path: "/secret" },
  ])
    assert.ok(!homeAsk.safeParse({ ...home, ...field }).success);
});

test("the Home prompt asks for the question restated, without sub-questions", async () => {
  let prompt = "";
  await askHome(
    [homeTask("ALP-1", "active")],
    [alpha],
    home,
    [homeAdapter({ answer: "ok", citations: ["ALP-1"] }, (text) => (prompt = text))],
    new AbortController().signal,
  );
  assert.match(prompt, /restated only enough to stand alone/);
  assert.match(prompt, /Never add sub-questions/);
  assert.match(prompt, /route the question instead/);
  assert.doesNotMatch(prompt, /If evidence is missing, say so/);
  assert.doesNotMatch(prompt, /self-contained question as brief and one short answer line/);
});

test("Home facts hold names, keys and observations: no path, no brief, at most 12 tasks", async () => {
  const running = homeTask("ALP-9", "active");
  const finished = ["ALP-8", "ALP-7", "ALP-6", "ALP-5", "ALP-4"].map((key) =>
    homeTask(key, "completed"),
  );
  let prompt = "";
  const result = await askHome(
    [...finished.slice(0, 2), running, ...finished.slice(2)],
    [alpha, beta],
    { ...home, repositoryId: beta.id },
    [homeAdapter({ answer: "One is running.", citations: ["ALP-9"] }, (text) => (prompt = text))],
    new AbortController().signal,
  );
  assert.deepEqual(result, {
    answer: "One is running.",
    citations: [
      {
        id: "ALP-9",
        fact: "Worker: claude. State: active. Phase: forge. Repository: alpha. Crewmate: Helium.",
      },
    ],
  });
  const { facts } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
  assert.deepEqual(Object.keys(facts).sort(), [
    "ALP-5",
    "ALP-6",
    "ALP-7",
    "ALP-8",
    "ALP-9",
    "focus",
    "repositories",
  ]);
  assert.equal(facts.repositories, "alpha, beta");
  assert.equal(facts.focus, "beta");
  assert.doesNotMatch(prompt, /secret brief|confidential|\/Users|\/tmp|\/var/);
  const many = Array.from({ length: 20 }, (_, i) => homeTask(`ALP-${i + 20}`, "active"));
  const wide = await askHome(
    many,
    [alpha],
    home,
    [homeAdapter({ answer: "Many.", citations: [] }, (text) => (prompt = text))],
    new AbortController().signal,
  );
  assert.deepEqual(wide, { recovery: "missing-evidence" });
  const keys = Object.keys(JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)).facts);
  assert.equal(keys.length, 12 + 1);
});

test("Home replies cite real facts and may propose only registered work", async () => {
  const good = { answer: "Added.", citations: [], proposal };
  // Xenon's summary, then the user's own words.
  const brief = `Add CSV export\n\nThe user's own message:\n\n${home.question}`;
  assert.deepEqual(await ask(good), {
    answer: "Added.",
    citations: [],
    proposal: { ...proposal, brief, repositoryId: alpha.id },
  });
  // Zero citations are fine with no task keys, never with tasks and no proposal.
  assert.deepEqual(await ask({ answer: "Nothing yet.", citations: [] }, { tasks: [] }), {
    answer: "Nothing yet.",
    citations: [],
  });
  assert.deepEqual(await ask({ answer: "Two repos.", citations: ["repositories"] }), {
    answer: "Two repos.",
    citations: [{ id: "repositories", fact: "alpha, beta" }],
  });
  for (const [bad, recovery] of [
    [{ answer: "x", citations: [] }, "missing-evidence"],
    [{ answer: "x", citations: ["ALP-2"] }, "unknown-citation"],
    [{ answer: "x", citations: ["__proto__"] }, "unknown-citation"],
    [{ answer: "x", citations: ["ALP-1", "repositories", "ALP-2", "a", "b"] }, "invalid-reply"],
    [{ ...good, url: "file:///secret" }, "invalid-reply"],
    [{ ...good, answer: "Unsupported [status]" }, "invalid-reply"],
    [{ ...good, citations: ["fake"] }, "unknown-citation"],
  ])
    assert.deepEqual(await ask(bad), { recovery });
  // An invalid proposal is dropped; the cited answer still arrives.
  const cited = { answer: "Running.", citations: ["ALP-1"] };
  for (const invalid of [
    { ...proposal, repository: "gamma" },
    { ...proposal, repository: "/Users/hidden/alpha" },
    { ...proposal, mode: "ship" },
    { ...proposal, repositoryId: alpha.id },
  ]) {
    const result = await ask({ ...cited, proposal: invalid });
    assert.ok(!("recovery" in result));
    assert.equal(result.answer, "Running.");
    assert.equal(result.proposal, undefined);
  }
  // Shortcut: a dropped proposal leaves an uncited reply with no evidence while tasks run.
  assert.deepEqual(await ask({ ...good, proposal: { ...proposal, mode: "ship" } }), {
    recovery: "invalid-route",
  });
  // The chip pins the proposal to its repository; one for another repository is dropped.
  const stale = await ask({ ...cited, proposal }, { request: { ...home, repositoryId: beta.id } });
  assert.ok(!("recovery" in stale));
  assert.equal(stale.answer, "Running.");
  assert.equal(stale.proposal, undefined);
  const focused = await ask(good, { request: { ...home, repositoryId: alpha.id } });
  assert.ok(!("recovery" in focused) && focused.proposal);
  const forge = { ...proposal, mode: "forge" };
  assert.deepEqual(await ask({ ...good, proposal: forge }), {
    ...good,
    proposal: { ...forge, brief, repositoryId: alpha.id },
  });
  await assert.rejects(
    ask(good, { request: { ...home, repositoryId: crypto.randomUUID() } }),
    /Select the repository again/,
  );
});

const erfQuestion = "can u check the current recruit type options on ERF menu input fields?";
const readProposal = { repository: alpha.name, brief: erfQuestion, mode: "question" };
const readReply = { answer: "Checking.", citations: [], proposal: readProposal };
const fence = (reply: unknown) => `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``;
const acceptedRead = {
  answer: "Read-only code question.",
  citations: [],
  proposal: { ...readProposal, repositoryId: alpha.id },
};

test("Home validates the read route separately from enclosed JSON display fields", async () => {
  const request = { ...home, question: erfQuestion, repositoryId: alpha.id };
  for (const output of [
    readReply,
    fence(readReply),
    { ...readReply, answer: "Checking [1].", citations: ["AET-7"] },
    fence({ ...readReply, answer: { unsupported: true }, citations: null }),
    { proposal: readProposal },
  ])
    assert.deepEqual(await ask(output, { request }), acceptedRead);
  await assert.rejects(
    ask(fence({ ...readReply, answer: "x".repeat(16_384) }), { request }),
    /reply was too long/,
  );
});

test("Home refuses malformed read routes, prose and unresolved repository scopes", async () => {
  const request = { ...home, question: erfQuestion, repositoryId: alpha.id };
  for (const output of [
    "Read the code for me.",
    `Here you go: ${fence(readReply)}`,
    `${fence(readReply)}\nThis is your reply.`,
    `${fence(readReply)}\n${fence(readReply)}`,
    fence([readReply]),
    { ...readReply, extra: "not part of the envelope" },
  ])
    assert.deepEqual(await ask(output, { request }), { recovery: "invalid-reply" });
  for (const patch of [{ repository: "" }, { repository: undefined }])
    assert.deepEqual(
      await ask({ ...readReply, proposal: { ...readProposal, ...patch } }, { request }),
      {
        recovery: "invalid-route",
      },
    );
  for (const repository of ["beta", "missing"])
    assert.deepEqual(
      await ask(
        { ...readReply, proposal: { ...readProposal, repository } },
        { request, tasks: [] },
      ),
      { recovery: "unresolved-repository" },
    );
  const repos = [alpha, { ...beta, name: alpha.name }];
  assert.deepEqual(await ask(readReply, { repos }), { recovery: "unresolved-repository" });
  const focused = await ask(readReply, { request: { ...request, repositoryId: beta.id }, repos });
  assert.deepEqual(focused, {
    ...acceptedRead,
    proposal: { ...readProposal, repositoryId: beta.id },
  });
});

test("Home logs only fixed reply-validation categories", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const sentinel = "fixture-private-sentinel";
  const request = { ...home, question: sentinel };
  const repos = [{ ...alpha, name: sentinel }];
  for (const [output, recovery] of [
    [`raw ${sentinel}`, "invalid-reply"],
    [{ ...readReply, proposal: { ...readProposal, repository: "" } }, "invalid-route"],
    [readReply, "unresolved-repository"],
    [{ answer: sentinel, citations: [sentinel] }, "unknown-citation"],
    [{ answer: sentinel, citations: [] }, "missing-evidence"],
  ]) {
    assert.deepEqual(await ask(output, { request, repos }), { recovery });
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments, [
      "Home First Mate reply rejected:",
      recovery,
    ]);
  }
  assert.equal(warn.mock.callCount(), 5);
});

test("Home masks the proposed brief and the history it sends back", async () => {
  let prompt = "";
  const result = await askHome(
    [homeTask("ALP-1", "active")],
    [alpha],
    {
      ...home,
      history: [
        {
          ask: "token=sensitive in /Users/hidden",
          answer: "ghp_sensitive user@test.test sk-abc",
        },
      ],
    },
    [
      homeAdapter(
        {
          answer: "Drafted.",
          citations: [],
          proposal: { ...proposal, brief: "  Add export\nuse sk-abc and /Users/hidden/key  " },
        },
        (text) => (prompt = text),
      ),
    ],
    new AbortController().signal,
  );
  assert.doesNotMatch(prompt, /sensitive|ghp_|user@test|sk-abc|\/Users|hidden/);
  assert.match(prompt, /\[masked\]/);
  assert.ok(!("recovery" in result));
  // Only the summary is masked: the worker reads what the user wrote.
  const [summary, own] = (result.proposal?.brief ?? "").split("\n\nThe user's own messages");
  assert.match(summary, /^Add export\nuse \[masked\] and\s*\[masked\]$/);
  assert.match(own ?? "", /token=sensitive in \/Users\/hidden\n\nWhat is running\?$/);
});

const ticket = [
  "Fix the export button <div>",
  "https://tickets.example.com/browse/PAY-1204",
  "/Users/someone/work/payroll/src/export/CsvExportButton.tsx",
  "a".repeat(40),
  ...Array.from({ length: 130 }, (_, i) => `Step ${i}: open the report and export it.`),
].join("\n");

test("T1: a long ticket reaches the worker unchanged while Xenon's model gets it masked", async () => {
  assert.ok(ticket.length > 5000);
  let prompt = "";
  const result = await askHome(
    [],
    [alpha],
    { ...home, question: ticket },
    [
      homeAdapter(
        { answer: "Drafted.", citations: [], proposal: { ...proposal, brief: "Fix the export" } },
        (text) => (prompt = text),
      ),
    ],
    new AbortController().signal,
  );
  assert.doesNotMatch(prompt, /tickets\.example|\/Users\/someone|a{40}/);
  assert.ok(!("recovery" in result));
  assert.equal(result.proposal?.brief, `Fix the export\n\nThe user's own message:\n\n${ticket}`);
});

test("T7: after a failed turn the brief holds the ticket and the last message", async () => {
  const result = await ask(
    { answer: "Drafted.", citations: [], proposal: { ...proposal, brief: "start it in alpha" } },
    {
      request: {
        ...home,
        question: "ok, start it in alpha",
        history: [{ ask: ticket, answer: "(no answer)" }],
      },
    },
  );
  assert.ok(!("recovery" in result));
  assert.equal(
    result.proposal?.brief,
    `start it in alpha\n\nThe user's own messages, oldest first. The last one is the request:\n\n${ticket}\n\nok, start it in alpha`,
  );
});

test("a summary never sinks a proposal, and code carries the message", () => {
  const question = `Make the export work\n${"detail ".repeat(100)}`;
  const own = `\n\nThe user's own message:\n\n${question}`;
  assert.equal(composeBrief("rows > <b>1000</b>", question), `rows  b1000/b${own}`);
  assert.equal(composeBrief("go ".repeat(1000), question), `${"go ".repeat(200).trim()}${own}`);
  // Without a summary the question's masked first line is the title.
  for (const summary of ["", "  <> ", undefined, 7]) {
    assert.equal(composeBrief(summary, question), question);
    assert.equal(
      composeBrief(summary, "go", ["see /Users/hidden/x\nmore"]),
      "go\n\nThe user's own messages, oldest first. The last one is the request:\n\nsee /Users/hidden/x\nmore\n\ngo",
    );
  }
  assert.ok(composeBrief("", "Do it", [question]).startsWith("Do it\n\n"));
  assert.ok(
    composeBrief("", "sk-abc fails\nmore", [question]).startsWith("[masked] fails\n\nThe user's"),
  );
  // A copy of the question, or a repeat of an earlier message, adds nothing.
  assert.equal(composeBrief("Add export", "Add export"), "Add export");
  assert.equal(composeBrief("Add export", "Add export", ["Add export"]), "Add export");
});

test("a missing, empty, long or marked-up summary still gives a proposal", async () => {
  for (const brief of [undefined, "", "go ".repeat(1000), "make <b>it</b> work"]) {
    const result = await ask({
      answer: "Drafted.",
      citations: [],
      proposal: { ...proposal, brief },
    });
    assert.ok(!("recovery" in result));
    assert.equal(result.proposal?.brief, composeBrief(brief, home.question));
  }
});

test("a new Home ask supersedes the old one and shutdown cancels it", async (t) => {
  const { project, profile } = gitFixture(t);
  const adapter = offlineAdapter("pi", async (spec, context, prompt) => {
    if (spec.role !== "first-mate") return;
    const { question } = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1));
    if (question === "first question" || question === "hang") {
      await new Promise((resolve) => context.signal.addEventListener("abort", resolve));
      return;
    }
    context.emit({ type: "text", text: JSON.stringify({ answer: "Fine.", citations: [] }) });
  });
  const runner = new TaskRunner(profile, [adapter]);
  const repository = await runner.registerRepository(project);
  const first = runner.askHome({ ...home, question: "first question" });
  const firstRejected = assert.rejects(first, /cancelled/);
  await assert.rejects(
    runner.askHome({ ...home, repositoryId: crypto.randomUUID() }),
    /Select the repository again/,
  );
  // The failed ask above must not have taken the first one's place.
  const second = await runner.askHome({ ...home, question: "second", repositoryId: repository.id });
  await firstRejected;
  assert.deepEqual(second, { answer: "Fine.", citations: [] });
  await assert.rejects(runner.askHome({ ...home, question: "" }));
  const hanging = runner.askHome({ ...home, question: "hang" });
  const cancelled = assert.rejects(hanging, /cancelled/);
  await runner.shutdown();
  await cancelled;
  await assert.rejects(runner.askHome(home), /shutting down/);
});

test("facts name what waits, and no unclear wait for a reply", () => {
  const offer = { id: "q", revision: 1, kind: "question" as const, text: "confidential" };
  const saved = { ...task, conversation: undefined, state: "interrupted" as const };
  assert.equal(
    factsFor({ ...saved, saved: { offers: [offer], text: "" } }).decisions,
    "Pending: question.",
  );
  const reply = { id: "r", revision: 1 };
  const live = {
    ...task,
    conversation: {
      session: { taskId: task.id, backend: "pi" as const, sessionId: "s", generation: 1 },
      offers: [],
      reply,
      text: "done",
      checkSession: true,
    },
  };
  const view = { offers: [], reply, text: "done" };
  const home = "Waiting for the user on Home.";
  const end = { ref: "end:1", kind: "end" as const, hidden: false, at: 1 };
  const report = { ref: "r:1", kind: "reply" as const, hidden: false, at: 1 };
  const completed = { ...saved, state: "completed" as const };
  for (const [name, waiting, card] of [
    ["cut off", saved, end],
    ["saved report", { ...saved, saved: view }, report],
    ["finished report", { ...completed, saved: view }, report],
    ["live report", live, report],
  ] as const) {
    assert.equal(factsFor({ ...waiting, cards: [card] }).decisions, home, name);
    const hidden = { ...waiting, cards: [{ ...card, hidden: true }] };
    assert.equal(factsFor(hidden).decisions, undefined, name);
  }
  // A card the live view no longer shows, and one a Continue is replacing, do not wait.
  const talking = { ...live, conversation: { ...live.conversation, reply: undefined } };
  assert.notEqual(factsFor({ ...talking, cards: [report] }).decisions, home);
  const starting = { ...saved, state: "starting" as const, cards: [end] };
  assert.equal(factsFor(starting).decisions, undefined);
});
