import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage as assistant,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import sharp from "sharp";
import {
  PI_WORKER_CARD_RULE,
  SessionManager,
  type SessionResume,
  type SessionSpec,
  WORKER_DELIVERY_RULE,
  deliveryRule,
} from "../src/main/session/manager";
import { longTicket } from "../.harness/fixture";
import {
  askFolders,
  askGlobs,
  escapes,
  freeGlobs,
  scopeTree,
  snapshot,
  variants,
} from "./scope-tree";
import { PiAdapter } from "../src/main/session/pi";
import { workflowResources } from "../src/main/skills";
import type { Offer, SessionEvent } from "../src/shared/session";

async function backend(model: string) {
  const credentials = new InMemoryCredentialStore();
  const client = fauxProvider({ provider: "openai-codex", models: [{ id: model }] });
  await credentials.modify(client.provider.id, async () => ({
    type: "api_key",
    key: "fixture-credential",
  }));
  const runtime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(client.provider);
  runtime.registerNativeProvider(fauxProvider({ provider: "no-account" }).provider);
  await runtime.getAvailable();
  return { client, runtime };
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "aetheris-pi-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "worktree");
  const dir = join(root, "agent");
  const extra = join(dir, "accounts", "work");
  await mkdir(extra, { recursive: true });
  await mkdir(worktree);
  await writeFile(join(worktree, "AGENTS.md"), "WORKTREE_CONTEXT");
  await writeFile(join(dir, "AGENTS.md"), "GLOBAL_CONTEXT");
  const first = await backend("personal");
  const second = await backend("office");
  const skillDirectory = join(root, "skills");
  const adapter = new PiAdapter(
    root,
    dir,
    async (path) => {
      if (path === dir) return first.runtime;
      if (path === extra) return second.runtime;
      throw new Error("fixture-credential");
    },
    skillDirectory,
  );
  const events: SessionEvent[] = [];
  const refs: SessionResume[] = [];
  let offer: ((value: Offer) => void) | undefined;
  const manager = new SessionManager(
    [adapter],
    (event) => {
      events.push(event);
      if (event.data.type === "offer") offer?.(event.data.offer);
    },
    (_, ref) => refs.push(ref),
    (_, snapshots) => snapshots.map(({ image }) => image),
  );
  const [connection] = await manager.discover();
  const { account, provider, model, backend: source } = connection.options[1];
  const spec = {
    taskId: "worker",
    generation: 1,
    role: "worker",
    worktree,
    selection: { account, provider, model, backend: source },
  } as const satisfies SessionSpec;
  return {
    root,
    manager,
    spec,
    events,
    refs,
    connection,
    adapter,
    skillDirectory,
    first: first.client,
    client: second.client,
    handle: (callback: (value: Offer) => void) => {
      offer = callback;
    },
  };
}

test("Pi routes only configured chat models to the selected profile and gates real tool execution", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, events, refs, first, client, handle, connection } = await fixture(t);
  assert.deepEqual(
    connection.options.map((o) => o.model),
    ["personal", "office"],
  );
  assert.notEqual(connection.options[0].account, connection.options[1].account);
  assert.doesNotMatch(JSON.stringify(connection), /fixture-credential|aetheris-pi-/);
  assert.ok(connection.options.every((option) => !option.workflow));
  assert.match(connection.workflowIssue ?? "", /forge skill/);
  await assert.rejects(
    manager.open({ ...spec, taskId: "wrong", selection: { ...spec.selection, model: "personal" } }),
    /unavailable/,
  );
  await assert.rejects(
    manager.open({ ...spec, taskId: "forge", workflow: { skillRoots: ["/ignored"] } }),
    /forge skill/,
  );
  const key = await manager.open(spec);
  const requests: Offer[] = [];
  handle((offer) => {
    requests.push(offer);
    manager.answer(key, {
      kind: "permission",
      id: offer.id,
      revision: offer.revision,
      allow: requests.length === 2,
      message: requests.length === 1 ? "not now" : undefined,
    });
  });
  const write = (path: string) =>
    assistant(fauxToolCall("bash", { command: `printf done > ${path}` }), {
      stopReason: "toolUse",
    });
  let input = "";
  let denial = "";
  client.setResponses([
    (context) => {
      input = JSON.stringify(context);
      return write("denied");
    },
    (context) => {
      denial = JSON.stringify(context);
      return write("accepted");
    },
    assistant("finished"),
  ]);
  await manager.prompt(key, "try edits");
  assert.match(denial, /Denied by the user: not now/);
  assert.match(input, /WORKTREE_CONTEXT/);
  assert.doesNotMatch(input, /GLOBAL_CONTEXT/);
  assert.equal(first.state.callCount, 0);
  assert.equal(requests.length, 2);
  await assert.rejects(stat(join(spec.worktree, "denied")), { code: "ENOENT" });
  assert.equal(await readFile(join(spec.worktree, "accepted"), "utf8"), "done");
  assert.equal(
    events.flatMap((e) => (e.data.type === "text" ? [e.data.text] : [])).join(""),
    "finished",
  );
  assert.equal(events.at(-1)?.data.type, "turn-end");
  assert.equal(refs.length, 1);
  await manager.close(key);
});

test("Pi question tools are scoped on real calls, including after resume", {
  timeout: 15000,
}, async (t) => {
  const { manager, spec, client, events, refs, root } = await fixture(t);
  const worker = { ...spec, readOnly: true };
  const outside = join(root, "outside");
  await writeFile(outside, "OUTSIDE_FIXTURE");
  const metadata = join(root, "OUTSIDE_FIXTURE", ".git");
  await mkdir(metadata, { recursive: true });
  await writeFile(join(metadata, "config"), "OUTSIDE_FIXTURE");
  await writeFile(join(spec.worktree, ".git"), `gitdir: ${metadata}`);
  await mkdir(join(spec.worktree, "src"));
  await writeFile(join(spec.worktree, "src", "code.ts"), "INSIDE_FIXTURE");
  await symlink("src/code.ts", join(spec.worktree, "inside"));
  let key = await manager.open(worker);
  const run = async (calls: ReturnType<typeof fauxToolCall>[]) => {
    let tools: string[] = [];
    let results: string[] = [];
    client.setResponses([
      (ctx) => {
        tools = ctx.messages
          .flatMap((m) =>
            m.role === "system" ? (m.toolsAdded?.map((tool) => tool.name) ?? []) : [],
          )
          .sort();
        return assistant(calls, { stopReason: "toolUse" });
      },
      (ctx) => {
        results = ctx.messages
          .slice(-calls.length)
          .map((message) => JSON.stringify(message.content));
        return assistant("done");
      },
    ]);
    await manager.prompt(key, "explain");
    assert.deepEqual(tools, ["attach_image", "find", "grep", "ls", "read"]);
    assert.doesNotMatch(results.join(""), /OUTSIDE_FIXTURE/);
    return results;
  };
  const results = await run([
    fauxToolCall("read", { path: "@src/code.ts" }),
    fauxToolCall("find", { pattern: "*.ts" }),
    fauxToolCall("ls", {}),
    fauxToolCall("grep", { pattern: "FIXTURE" }),
  ]);
  assert.match(results[0], /INSIDE_FIXTURE/);
  assert.match(results[1], /src\/code.ts/);
  assert.match(results[2], /src\//);
  assert.match(results[3], /INSIDE_FIXTURE/);
  // Dangling alone, so no escape link is what refuses. Find's own walker skips links.
  const dangling = join(spec.worktree, "dangling");
  await symlink(join(root, "absent"), dangling);
  const [found, refused] = await run([
    fauxToolCall("find", { pattern: "*" }),
    fauxToolCall("grep", { pattern: "FIXTURE" }),
  ]);
  assert.match(found, /src\/code.ts/);
  assert.doesNotMatch(found, /dangling/);
  assert.match(refused, /Read failed/);
  await unlink(dangling);
  await manager.close(key);
  await symlink(outside, join(spec.worktree, "src", "escape"));
  await symlink(root, join(spec.worktree, "other"));
  key = await manager.resume({ ...worker, generation: 2 }, refs[0]);
  const failures = await run([
    ...[
      outside,
      `@${outside}`,
      join(metadata, "config"),
      "../outside",
      "@../outside",
      "~/aetheris-missing-fixture",
      "src/escape",
      "other/outside",
      ".git",
      ".git/config",
    ].map((path) => fauxToolCall("read", { path })),
    fauxToolCall("ls", { path: "@.." }),
    fauxToolCall("find", { path: "other", pattern: "*" }),
    fauxToolCall("find", { pattern: "../*" }),
    fauxToolCall("grep", { path: "@..", pattern: "FIXTURE" }),
    fauxToolCall("grep", { pattern: "FIXTURE", glob: "../outside" }),
    fauxToolCall("grep", { pattern: "FIXTURE" }),
  ]);
  for (const result of failures) assert.match(result, /Read failed/);
  assert.ok(!events.some((event) => event.data.type === "offer"));
  await manager.close(key);
});

test("Pi editing workers read and edit inside their worktree without asking", {
  timeout: 30000,
}, async (t) => {
  const { manager, spec, client, events, handle, root } = await fixture(t);
  const { worktree, outside } = await scopeTree(root);
  const key = await manager.open(spec);
  const requests: [string, string][] = [];
  let allow = false;
  handle((offer) => {
    assert.ok(offer.kind === "permission");
    requests.push([offer.tool, offer.detail]);
    manager.answer(key, { kind: "permission", id: offer.id, revision: offer.revision, allow });
  });
  const run = async (calls: ReturnType<typeof fauxToolCall>[]) => {
    let results: string[] = [];
    requests.length = 0;
    client.setResponses([
      assistant(calls, { stopReason: "toolUse" }),
      ({ messages }) => {
        results = messages.slice(-calls.length).map((message) => JSON.stringify(message.content));
        return assistant("done");
      },
    ]);
    await manager.prompt(key, "go");
    return results;
  };
  const call = fauxToolCall;
  const read = (path: string) => call("read", { path });
  const write = (path: string) => call("write", { path, content: "CHANGED" });
  const edit = (path: string) =>
    call("edit", { path, edits: [{ oldText: "OUTSIDE", newText: "CHANGED" }] });
  const search = (path: string) => [
    call("ls", { path }),
    call("find", { path, pattern: "*" }),
    call("grep", { path, pattern: "I" }),
  ];
  const filtered = (glob: string, path?: string) => [
    call("find", { pattern: glob, ...(path && { path }) }),
    call("grep", { pattern: "INSIDE", glob, ...(path && { path }) }),
  ];

  // Every one of these asks, and a denial leaves every file as it was.
  const asking = [
    ...[...escapes, join(outside, "secret.txt")].flatMap((path) => [
      read(path),
      write(path),
      edit(path),
    ]),
    ...variants.map(read),
    read("~/aetheris-missing-fixture"),
    read(`file://${outside}/secret.txt`),
    // Pi strips a leading "@" and turns unicode spaces into plain ones: these reach the links.
    ...["@leak", "pi\u00a0space", "@src/a.ts"].flatMap((path) => [read(path), write(path)]),
    write(" notes.txt"),
    // Writing through a hard link changes the file outside too.
    write("hard/twin.txt"),
    edit("hard/twin.txt"),
    ...[...askFolders, outside].flatMap(search),
    ...askGlobs(outside).flatMap((glob) => filtered(glob)),
    // The glob filters below the search path, so its leading parts resolve from there.
    ...filtered("link/**", "sub"),
    call("bash", { command: "printf no > from-command" }),
  ];
  const before = await snapshot(root);
  const denied = await run(asking);
  assert.deepEqual(
    requests,
    asking.map(({ name, arguments: args }) => [name, JSON.stringify(args)]),
  );
  for (const result of denied) assert.match(result, /Permission not granted/);
  assert.deepEqual(await snapshot(root), before);

  // Not one of these asks.
  const free = await run([
    read("notes.txt"),
    read("in/a.ts"),
    read(join(worktree, "src", "a.ts")),
    read("hard/twin.txt"),
    call("ls", {}),
    call("ls", { path: "hard" }),
    call("grep", { path: "hard", pattern: "OUTSIDE" }),
    call("grep", { pattern: "INSIDE", path: "" }),
    ...[...freeGlobs, `${worktree}/src/**`].flatMap((glob) => filtered(glob)),
    write("fresh/deep/new.ts"),
    write("in/linked.ts"),
    write("missing it's \u00e9.txt"),
    call("edit", { path: "src/a.ts", edits: [{ oldText: "INSIDE", newText: "EDITED" }] }),
    call("write", { path: "large.txt", content: "x".repeat(40000) }),
  ]);
  assert.deepEqual(requests, []);
  assert.match(free[0], /INSIDE/);
  assert.match(free[6], /OUTSIDE/);
  assert.equal(await readFile(join(worktree, "fresh/deep/new.ts"), "utf8"), "CHANGED");
  assert.equal(await readFile(join(worktree, "src/linked.ts"), "utf8"), "CHANGED");
  assert.equal(await readFile(join(worktree, "src/a.ts"), "utf8"), "EDITED");
  assert.equal((await readFile(join(worktree, "large.txt"), "utf8")).length, 40000);

  // The size limit still refuses a large command, without a card.
  const [large] = await run([call("bash", { command: `: ${"x".repeat(32000)}` })]);
  assert.match(large, /Split this call/);
  assert.deepEqual(requests, []);

  // Allowed, the same calls do reach outside: the unchanged files above were not by chance.
  allow = true;
  await run([write("out/new.txt"), write("@leak")]);
  assert.equal(requests.length, 2);
  assert.equal(await readFile(join(outside, "new.txt"), "utf8"), "CHANGED");
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "CHANGED");
  await run([write("pi\u00a0space"), edit("hard/twin.txt")]);
  assert.equal(await readFile(join(outside, "twin.txt"), "utf8"), "CHANGED");
  await manager.close(key);

  // A read-only task keeps its stricter check, and raises no card for it.
  const reader = await manager.open({ ...spec, taskId: "reader", readOnly: true });
  const offers = events.filter((event) => event.data.type === "offer").length;
  // "src" holds no link, so the pattern is what the stricter check refuses.
  for (const [glob, result] of [
    ["*.ts", /EDITED/],
    ["**/*.{ts,tsx}", /Read failed/],
  ] as const) {
    client.setResponses([
      assistant(call("grep", { path: "src", pattern: "EDITED", glob }), { stopReason: "toolUse" }),
      ({ messages }) => {
        assert.match(JSON.stringify(messages.at(-1)?.content), result);
        return assistant("done");
      },
    ]);
    await manager.prompt(reader, "go");
  }
  assert.equal(events.filter((event) => event.data.type === "offer").length, offers);
  await manager.close(reader);
});

test("Pi First Mate has no tools, project resources or transcript", async (t) => {
  const { manager, client, spec, refs, root, events } = await fixture(t);
  const key = await manager.open({
    role: "first-mate",
    taskId: "mate",
    generation: 1,
    selection: spec.selection,
  });
  let input = "";
  client.setResponses([
    (context) => {
      input = JSON.stringify(context);
      return assistant("facts only");
    },
  ]);
  await manager.prompt(key, "explain");
  assert.match(input, /supplied evidence/);
  assert.doesNotMatch(
    input,
    /WORKTREE_CONTEXT|GLOBAL_CONTEXT|aetheris-pi-|attach_image|\b(bash|write|edit|read)\b/,
  );
  assert.deepEqual(refs, []);
  assert.ok(!events.some((e) => e.data.type === "offer"));
  await assert.rejects(stat(join(root, "pi-sessions")), { code: "ENOENT" });
  await manager.close(key);
});

test("Pi restores existing history without replay and refuses missing, mismatched or empty history", async (t) => {
  const { manager, spec, client, refs, root } = await fixture(t);
  const key = await manager.open(spec);
  client.setResponses([assistant("saved")]);
  await manager.prompt(key, "initial");
  await manager.close(key);
  const [ref] = refs;
  assert.ok(ref.backend === "pi");
  const resumed = await manager.resume({ ...spec, generation: 2 }, ref);
  assert.equal(client.state.callCount, 1);
  let input = "";
  client.setResponses([
    (context) => {
      input = JSON.stringify(context);
      return assistant("continued");
    },
  ]);
  await manager.prompt(resumed, "next");
  assert.match(input, /saved/);
  await manager.close(resumed);
  await assert.rejects(manager.resume({ ...spec, generation: 3, worktree: root }, ref), /history/);
  await writeFile(ref.sessionFile, "");
  await assert.rejects(manager.resume({ ...spec, generation: 4 }, ref), /history/);
  assert.equal((await stat(ref.sessionFile)).size, 0);
  await unlink(ref.sessionFile);
  await assert.rejects(manager.resume({ ...spec, generation: 5 }, ref), /history/);
  assert.equal(client.state.callCount, 2);
});

test("Pi stop denies a pending tool, and transport errors fail without leaking details", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, handle, client, events } = await fixture(t);
  const key = await manager.open(spec);
  const waiting = new Promise<Offer>((resolve) => handle(resolve));
  client.setResponses([
    assistant(fauxToolCall("bash", { command: "printf no > withdrawn" }), {
      stopReason: "toolUse",
    }),
  ]);
  const turn = manager.prompt(key, "start");
  const offer = await waiting;
  await manager.stop(key);
  await turn;
  assert.throws(
    () => manager.answer(key, { kind: "permission", id: offer.id, revision: 1, allow: true }),
    /no longer current/,
  );
  await assert.rejects(stat(join(spec.worktree, "withdrawn")), { code: "ENOENT" });
  await manager.close(key);
  const other = await manager.open({ ...spec, generation: 2 });
  client.setResponses([assistant("", { stopReason: "error", errorMessage: "fixture-credential" })]);
  await assert.rejects(manager.prompt(other, "try"), /Check the model/);
  assert.deepEqual(events.at(-1)?.data, { type: "state", state: "failed" });
  assert.doesNotMatch(JSON.stringify(events), /fixture-credential/);
  await manager.close(other);
  const limited = await manager.open({ ...spec, generation: 3 });
  client.setResponses([
    assistant("", { stopReason: "error", errorMessage: "429 fixture-credential" }),
  ]);
  await assert.rejects(manager.prompt(limited, "try"), /usage limit was reached/);
  assert.doesNotMatch(JSON.stringify(events), /fixture-credential/);
  await manager.close(limited);
});

test("Pi discovery without a login does not create a credential store", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "aetheris-pi-empty-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const dir = join(profile, "nonexistent");
  const connection = await new PiAdapter(profile, dir).discover();
  assert.deepEqual(connection.options, []);
  assert.match(connection.issue ?? "", /login/);
  await assert.rejects(stat(dir), { code: "ENOENT" });
});

test("Pi routes steer and follow-up through the live worker turn", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, client, events } = await fixture(t);
  const key = await manager.open(spec);
  let input = "";
  client.setResponses([
    async () => {
      await manager.intervene(key, "steer", "steering message");
      await manager.intervene(key, "follow-up", "next message");
      return assistant("first response");
    },
    (ctx) => {
      input = JSON.stringify(ctx);
      return assistant("second response");
    },
    (ctx) => {
      input = JSON.stringify(ctx);
      return assistant("last response");
    },
  ]);
  await manager.prompt(key, "start");
  assert.match(input, /steering message/);
  assert.match(input, /next message/);
  // Each line is taken after an answer, and neither prompt nor answer counts as a line.
  assert.deepEqual(
    events.flatMap(({ data }) => {
      if (data.type === "line") return [data.state];
      return data.type === "answered" ? [data.type] : [];
    }),
    ["waiting", "waiting", "answered", "taken", "answered", "taken"],
  );
  await manager.close(key);
});

test("Pi Stop drops the waiting line, also before its run starts, and the next prompt works", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, client, events } = await fixture(t);
  const key = await manager.open(spec);
  const ends = () => events.flatMap(({ data }) => (data.type === "turn-end" ? [data] : []));
  let stopped: Promise<string[]> | undefined;
  client.setResponses([
    async () => {
      await manager.intervene(key, "steer", "waiting words");
      stopped = manager.interrupt(key);
      return assistant("cut off");
    },
  ]);
  await manager.prompt(key, "start");
  assert.deepEqual(await stopped, ["waiting words"]);
  let input = "";
  const answers = (ctx: unknown) => {
    input = JSON.stringify(ctx);
    return assistant("answered again");
  };
  client.setResponses([answers]);
  await manager.prompt(key, "again");
  assert.match(input, /again/);
  assert.doesNotMatch(input, /waiting words/);

  client.setResponses([assistant("never shown")]);
  const early = manager.prompt(key, "stop at once");
  await manager.interrupt(key);
  await early;
  client.setResponses([answers]);
  await manager.prompt(key, "once more");
  assert.match(input, /once more/);
  assert.deepEqual(ends(), [
    { type: "turn-end", stopped: true },
    { type: "turn-end" },
    { type: "turn-end", stopped: true },
    { type: "turn-end" },
  ]);
  const text = events.flatMap(({ data }) => (data.type === "text" ? [data.text] : [])).join("");
  assert.doesNotMatch(text, /never shown/);
  await manager.close(key);
});

test("Pi Stop with a permission pending expires it and runs nothing", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, client, events, handle } = await fixture(t);
  const key = await manager.open(spec);
  let stopped: Promise<string[]> | undefined;
  handle(() => {
    stopped = manager.interrupt(key);
  });
  client.setResponses([
    assistant(fauxToolCall("bash", { command: "printf done > never" }), { stopReason: "toolUse" }),
  ]);
  await manager.prompt(key, "write");
  assert.deepEqual(await stopped, []);
  assert.ok(events.some((e) => e.data.type === "expired"));
  await assert.rejects(stat(join(spec.worktree, "never")), { code: "ENOENT" });
  client.setResponses([assistant("fine")]);
  await manager.prompt(key, "next");
  assert.deepEqual(events.at(-1)?.data, { type: "turn-end" });
  await manager.close(key);
});

test("First Mate classifies Pi failures without displaying provider details", async (t) => {
  const { manager, spec, client } = await fixture(t);
  for (const [detail, expected] of [
    ["401 unauthorized", /Sign in/],
    ["fetch failed", /connection/],
    ["unknown", /Check the model/],
  ] as const) {
    const key = await manager.open({
      role: "first-mate",
      taskId: detail,
      generation: 1,
      selection: spec.selection,
    });
    client.setResponses([
      assistant("", { stopReason: "error", errorMessage: `${detail} private-credential` }),
    ]);
    await assert.rejects(manager.prompt(key, "try"), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /private-credential/);
      return true;
    });
    await manager.close(key);
  }
});

test("Pi gives the delivery and card rules to editing workers only", async (t) => {
  const { manager, client, spec } = await fixture(t);
  const sent = async (open: Parameters<typeof manager.open>[0], rule?: string, text = "go") => {
    let input = "";
    client.setResponses([
      (context) => {
        input = JSON.stringify(context);
        return assistant("ok");
      },
    ]);
    const key = await manager.open(open);
    await manager.prompt(key, text);
    await manager.close(key);
    const has = (text: string) => input.includes(JSON.stringify(text).slice(1, -1));
    if (rule) assert.ok(has(rule));
    assert.ok(text === "go" || has(text), "the message arrives whole");
    return [WORKER_DELIVERY_RULE, PI_WORKER_CARD_RULE].map(has);
  };
  assert.deepEqual(await sent(spec, undefined, longTicket), [true, true]);
  const delivery = { target: "development", remote: true };
  await sent({ ...spec, taskId: "aimed", delivery }, deliveryRule(delivery));
  assert.deepEqual(await sent({ ...spec, taskId: "ro", readOnly: true }), [false, false]);
  assert.deepEqual(
    await sent({ role: "first-mate", taskId: "mate", generation: 1, selection: spec.selection }),
    [false, false],
  );
});

async function installWorkflow(directory: string) {
  for (const [skill, files] of Object.entries(workflowResources)) {
    const root = join(directory, skill);
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "SKILL.md"),
      `---\nname: ${skill}\ndescription: Offline fixture\n---\n\nTRUSTED ${skill}`,
    );
    for (const file of files) {
      const path = join(root, file);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "Fixture resource");
    }
  }
}

test("Pi expands only explicitly dispatched skills, not ordinary, steer or follow-up input", async (t) => {
  const { adapter, spec, client, skillDirectory } = await fixture(t);
  await assert.rejects(adapter.preflightWorkflow(), /forge skill/);
  await installWorkflow(skillDirectory);
  const workflow = await adapter.preflightWorkflow();
  assert.deepEqual(workflow.commands, {
    forge: "forge",
    approvePlan: "approve-plan",
    shipPlan: "ship-plan",
  });
  const session = await adapter.open(
    { ...spec, workflow },
    {
      signal: new AbortController().signal,
      emit() {},
      reference() {},
      withdraw() {},
      turn() {},
      ready: () => true,
      async request() {
        return undefined;
      },
    },
  );
  t.after(() => session.close());
  const seen: string[] = [];
  client.setResponses([
    async ({ messages }) => {
      seen.push(JSON.stringify(messages));
      await session.intervene?.("steer", "/skill:approve-plan steer", crypto.randomUUID());
      await session.intervene?.("follow-up", "/skill:ship-plan follow-up", crypto.randomUUID());
      return assistant("steering");
    },
    assistant("follow-up"),
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return assistant("done");
    },
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return assistant("plan");
    },
    ({ messages }) => {
      seen.push(JSON.stringify(messages));
      return assistant("approved");
    },
  ]);
  await session.prompt("/skill:forge literal");
  await session.invokeWorkflow?.({ kind: "forge", brief: `Confirmed brief\n${longTicket}` });
  assert.match(seen[0], /\/skill:forge literal/);
  assert.match(seen[1], /\/skill:approve-plan steer/);
  assert.match(seen[1], /\/skill:ship-plan follow-up/);
  assert.doesNotMatch(seen.slice(0, 2).join(""), /TRUSTED/);
  assert.match(seen[2], /TRUSTED forge.*Confirmed brief/);
  assert.ok(seen[2].includes(JSON.stringify(longTicket).slice(1, -1)));
  assert.doesNotMatch(seen[2], /TRUSTED approve-plan|TRUSTED ship-plan/);
  await session.invokeWorkflow?.({ kind: "approvePlan", note: "keep the old API" });
  assert.match(seen[3], /The user approved the plan and added: keep the old API/);
  await writeFile(join(skillDirectory, "forge", "SKILL.md"), "Missing frontmatter");
  await assert.rejects(adapter.preflightWorkflow(), /installed Pi workflow skills/);
});

test("Pi Ship Plan requires approval and current plan files, launches once and gates child edits", {
  timeout: 15000,
}, async (t) => {
  const { manager, spec, client, skillDirectory, events, refs, handle, root } = await fixture(t);
  await installWorkflow(skillDirectory);
  assert.ok((await manager.discover())[0].options.every((option) => option.workflow));
  const workflow = { ...(await manager.preflightWorkflow("pi")), baseline: {} };
  const worker = { ...spec, workflow };
  const folder = join(spec.worktree, ".plans", "test");
  await mkdir(folder, { recursive: true });
  await symlink(root, join(folder, "..", "escape"));
  await writeFile(join(folder, "plan.md"), "Current plan");
  await writeFile(join(folder, "tasks.md"), "- [ ] Implement plan");
  await writeFile(join(folder, "tier.md"), "TIER: S\nLOOP: micro\nDELIVERY: local");
  const key = await manager.open(worker);
  const requested: string[] = [];
  handle((offer) => {
    assert.equal(offer.kind, "permission");
    if (offer.kind !== "permission") return;
    requested.push(offer.tool);
    manager.answer(key, {
      kind: "permission",
      id: offer.id,
      revision: offer.revision,
      allow: offer.tool !== "bash" && offer.tool !== "write",
    });
  });
  const launch = (name = "test") => fauxToolCall("launch_ship_plan", { folder: `.plans/${name}` });
  const calls = (...items: ReturnType<typeof launch>[]) =>
    assistant(items, { stopReason: "toolUse" });
  const helperEvents = () => events.flatMap(({ data }) => (data.type === "helper" ? [data] : []));
  client.setResponses([
    calls(launch()),
    assistant("## Problem\nExample\n## Solution\nPlan\n## Acceptance criteria\nTests"),
  ]);
  await manager.invokeWorkflow(key, { kind: "forge", brief: "Parent conversation" });
  client.setResponses([calls(launch()), assistant("Revised")]);
  await manager.prompt(key, "I do not approve this plan.");
  assert.deepEqual(helperEvents(), []);
  assert.deepEqual(requested, []);
  let child = "";
  let denied = "";
  client.setResponses([
    calls(launch("escape"), launch(), launch()),
    ({ messages }) => {
      child = JSON.stringify(messages);
      return calls(
        fauxToolCall("bash", { command: "printf no > denied-child" }),
        fauxToolCall("write", { path: "free-child", content: "yes" }),
        fauxToolCall("write", { path: ".plans/escape/outside-child", content: "no" }),
      );
    },
    ({ messages }) => {
      denied = JSON.stringify(messages);
      return assistant("Child done");
    },
    assistant("Parent done"),
  ]);
  await manager.invokeWorkflow(key, { kind: "approvePlan" });
  assert.match(child, /TRUSTED ship-plan/);
  assert.match(child, /inherit the selected model/);
  assert.doesNotMatch(child, /Parent conversation|TRUSTED approve-plan/);
  assert.match(denied, /Permission not granted/);
  // A helper follows the same rule: the write inside raised no card, the one through a link did.
  assert.deepEqual(requested, ["launch_ship_plan", "launch_ship_plan", "bash", "write"]);
  await assert.rejects(stat(join(spec.worktree, "denied-child")), { code: "ENOENT" });
  assert.equal(await readFile(join(spec.worktree, "free-child"), "utf8"), "yes");
  await assert.rejects(stat(join(root, "outside-child")), { code: "ENOENT" });
  assert.deepEqual(
    helperEvents().map(({ state }) => state),
    ["running", "completed"],
  );
  assert.equal(helperEvents()[0].shipPlan, "test");
  await assert.rejects(manager.invokeWorkflow(key, { kind: "approvePlan" }), /no longer available/);
  await manager.close(key);
  const count = client.state.callCount;
  const next = await manager.resume({ ...worker, generation: 2 }, refs[0]);
  assert.equal(client.state.callCount, count);
  await assert.rejects(
    manager.invokeWorkflow(next, { kind: "approvePlan" }),
    /no longer available/,
  );
  client.setResponses([calls(launch()), assistant("Resumed")]);
  await manager.prompt(next, "/skill:approve-plan");
  assert.equal(helperEvents().length, 2);
  await manager.close(next);
});

test("Pi stop withdraws child requests and prevents subsequent edits", {
  timeout: 15000,
}, async (t) => {
  const { manager, spec, client, skillDirectory, events, handle } = await fixture(t);
  await installWorkflow(skillDirectory);
  const key = await manager.open({
    ...spec,
    workflow: { ...(await manager.preflightWorkflow("pi")), baseline: {} },
  });
  const waiting = new Promise<Offer>((resolve) =>
    handle((offer) => {
      if (offer.kind === "permission" && offer.tool === "workflow_research")
        manager.answer(key, {
          kind: "permission",
          id: offer.id,
          revision: offer.revision,
          allow: true,
        });
      else resolve(offer);
    }),
  );
  client.setResponses([
    assistant(fauxToolCall("workflow_research", { brief: "Inspect" }), { stopReason: "toolUse" }),
    // A research helper reads inside the worktree without a card. "@" still asks.
    assistant(fauxToolCall("read", { path: "AGENTS.md" }), { stopReason: "toolUse" }),
    assistant(fauxToolCall("read", { path: "@AGENTS.md" }), { stopReason: "toolUse" }),
  ]);
  const turn = manager.invokeWorkflow(key, { kind: "forge", brief: "Plan changes" });
  const offer = await waiting;
  assert.equal(offer.kind === "permission" && offer.tool, "read");
  assert.match(offer.kind === "permission" ? offer.detail : "", /@AGENTS\.md/);
  await manager.stop(key);
  await turn;
  assert.ok(events.some(({ data }) => data.type === "expired" && data.id === offer.id));
  assert.deepEqual(events.at(-1)?.data, { type: "state", state: "stopped" });
  await manager.close(key);
});

test("Pi attaches only through its app tool with a bounded text receipt", async (t) => {
  const { manager, spec, client, events } = await fixture(t);
  const bytes = await sharp({ create: { width: 8, height: 9, channels: 3, background: "red" } })
    .png()
    .toBuffer();
  await writeFile(join(spec.worktree, "preview.png"), bytes);
  for (const readOnly of [false, true]) {
    const key = await manager.open({ ...spec, taskId: readOnly ? "reader" : "editor", readOnly });
    let wire = "";
    client.setResponses([
      (ctx) => {
        const input = JSON.stringify(ctx);
        assert.match(input, /Attach image tool/);
        assert.match(input, /attach_image/);
        return assistant(
          [
            fauxToolCall("attach_image", { path: "preview.png", caption: "Notes" }),
            fauxToolCall("attach_image", { path: "../preview.png" }),
          ],
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        wire = JSON.stringify(ctx.messages.filter(({ role }) => role === "toolResult"));
        return assistant("Done");
      },
    ]);
    await manager.prompt(key, "Attach the preview");
    assert.match(wire, /Image staged for this answer/);
    assert.match(wire, /existing regular image/);
    assert.doesNotMatch(wire, /base64|preview\.png|image\/png/);
    const outcome = events.at(-1)?.data;
    assert.equal(outcome?.type, "turn-end");
    assert.equal(outcome.attachments?.[0]?.caption, "Notes");
    assert.equal(outcome.attachments?.length, 1);
    await manager.close(key);
  }
  assert.ok(!events.some(({ data }) => data.type === "offer" || data.type === "activity"));
});

test("Pi reports the calls of the worker and its helpers, with the patch an edit brings", {
  timeout: 15000,
}, async (t) => {
  const { manager, spec, client, skillDirectory, events, handle } = await fixture(t);
  await installWorkflow(skillDirectory);
  await writeFile(join(spec.worktree, "notes.txt"), "old\n");
  const key = await manager.open({ ...spec, workflow: await manager.preflightWorkflow("pi") });
  handle(({ id, revision }) => {
    manager.answer(key, { kind: "permission", id, revision, allow: true });
  });
  client.setResponses([
    assistant(
      [
        fauxToolCall("bash", { command: "exit 1" }),
        // One edit at the top level, as some models send it: Pi takes it, so the list must too.
        fauxToolCall("edit", { path: "notes.txt", oldText: "old", newText: "new" }),
        fauxToolCall("write", { path: "more.txt", content: "one\n" }),
      ],
      { stopReason: "toolUse" },
    ),
    assistant(fauxToolCall("workflow_research", { brief: "Inspect" }), { stopReason: "toolUse" }),
    assistant(fauxToolCall("read", { path: "notes.txt" }), { stopReason: "toolUse" }),
    assistant("inspected"),
    assistant("done"),
  ]);
  await manager.invokeWorkflow(key, { kind: "forge", brief: "Plan changes" });
  const starts = events.flatMap(({ data }) => (data.type === "action" ? [data] : []));
  const ends = events.flatMap(({ data }) => (data.type === "action-end" ? [data] : []));
  assert.deepEqual(
    starts.map(({ detail, helper }) => [detail, !!helper]),
    [
      [{ kind: "command", command: "exit 1" }, false],
      [{ kind: "edit", path: "notes.txt", patch: "-old\n+new" }, false],
      [{ kind: "edit", path: "more.txt", write: true, patch: "+one" }, false],
      [{ kind: "tool", name: "workflow_research" }, false],
      [{ kind: "tool", name: "read", target: "notes.txt" }, true],
    ],
  );
  const end = (i: number) => ends.find(({ id }) => id === starts[i].id);
  assert.equal(end(0)?.failed, true);
  assert.match(end(1)?.patch ?? "", /^@@ [^\n]+ @@\n-old\n\+new$/);
  assert.equal(end(2)?.patch, undefined);
  // A helper's call ids are its own, so they never meet the worker's.
  assert.match(starts[4].id, /^[0-9a-f-]{36}:/);
  assert.equal(end(4)?.failed, undefined);
  await manager.close(key);
});

test("Pi Stop ends a running helper and returns the line that was still waiting", {
  timeout: 10000,
}, async (t) => {
  const { manager, spec, client, skillDirectory, events, handle } = await fixture(t);
  await installWorkflow(skillDirectory);
  const workflow = await manager.preflightWorkflow("pi");
  const key = await manager.open({ ...spec, workflow });
  handle(({ id, revision }) => {
    manager.answer(key, { kind: "permission", id, revision, allow: true });
  });
  let stopped: Promise<string[]> | undefined;
  client.setResponses([
    assistant(fauxToolCall("workflow_research", { brief: "Inspect" }), { stopReason: "toolUse" }),
    // The helper's own answer, with the worker waiting for it.
    async () => {
      await manager.intervene(key, "steer", "waiting words");
      stopped = manager.interrupt(key);
      return assistant("cut off");
    },
  ]);
  await manager.invokeWorkflow(key, { kind: "forge", brief: "Plan changes" });
  assert.deepEqual(await stopped, ["waiting words"]);
  assert.deepEqual(
    events.flatMap(({ data }) => (data.type === "helper" ? [data.state] : [])),
    ["running", "stopped"],
  );
  assert.partialDeepStrictEqual(events.at(-1)?.data, { type: "turn-end", stopped: true });
  await manager.close(key);
});
