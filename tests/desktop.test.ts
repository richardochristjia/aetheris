import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { gitFixture, git, threeRepositories } from "../.harness/fixture";
import { crewNames } from "../src/shared/contracts";
import { _electron as electron } from "playwright";

test("desktop: the isolated renderer starts without Node privileges", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "aetheris-test-"));
  let instance: Awaited<ReturnType<typeof electron.launch>> | undefined;
  t.after(async () => {
    await instance?.close();
    await rm(profile, { recursive: true, force: true });
  });
  const app = await electron.launch({ args: [`--user-data-dir=${profile}`, "."], timeout: 15000 });
  instance = app;
  const window = await app.firstWindow({ timeout: 15000 });
  await window.getByRole("heading", { name: "Home" }).waitFor({ timeout: 5000 });
  assert.equal(await window.evaluate(() => typeof require), "undefined");
});

test("desktop: startup interrupts orphaned tasks and hides invalid references across window close", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "aetheris-worker-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const { TaskStore } = await import("../src/main/storage");
  const store = new TaskStore(profile);
  const id = crypto.randomUUID();
  store.insert({
    id,
    brief: "Check the release",
    mode: "ordinary",
    project: "/project",
    base: "main",
    worktree: "/worktree",
    backend: "pi",
    provider: "example",
    account: "opaque",
    model: "example",
    generation: 1,
    sessionRef: "sensitive",
    state: "active",
  });
  store.close();
  const instance = await electron.launch({
    args: [`--user-data-dir=${profile}`, "."],
    timeout: 15000,
  });
  const child = instance.process();
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const first = await instance.firstWindow({ timeout: 15000 });
  await first.waitForFunction(() => window.aetheris !== undefined, undefined, { timeout: 5000 });
  const tasks = await first.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(tasks, [
    {
      id,
      mode: "ordinary",
      brief: "Check the release",
      projectName: "project",
      key: "PRO-1",
      repository: "project",
      crew: "he",
      modelLabel: "example",
      backend: "pi",
      generation: 1,
      state: "interrupted",
      recovery: "missing-reference",
    },
  ]);
  const pid = await instance.evaluate(
    ({ app }) => app.getAppMetrics().find((entry) => entry.name === "Aetheris local worker")?.pid,
  );
  assert.ok(pid);
  await first.close();
  const opened = instance.waitForEvent("window", { timeout: 5000 });
  await instance.evaluate(({ app }) => {
    app.emit("activate");
  });
  const second = await opened;
  await second.getByText("Check the release", { exact: false }).waitFor({ timeout: 5000 });
  assert.equal(
    await instance.evaluate(
      ({ app }) => app.getAppMetrics().find((entry) => entry.name === "Aetheris local worker")?.pid,
    ),
    pid,
  );
  await second.getByRole("button", { name: /Inspect session/ }).click();
  await second.getByText(/No valid session reference/).waitFor({ timeout: 5000 });
  assert.equal(await second.getByRole("button", { name: "Resume session" }).count(), 0);
  await instance.close();
  const saved = new TaskStore(profile);
  assert.equal(saved.get(id)?.state, "interrupted");
  saved.close();
});

test("desktop: choose a repository, confirm two tasks and reopen both after closing Home", async (t) => {
  const { profile, project } = gitFixture(t);
  const before = git(project, "status", "--porcelain");
  const app = await electron.launch({
    args: [`--user-data-dir=${profile}`, "dist/offline/main/index.js"],
    timeout: 15000,
  });
  t.after(async () => {
    await app.close();
  });
  await app.evaluate(({ dialog }, path) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, project);
  const page = await app.firstWindow({ timeout: 15000 });
  page.setDefaultTimeout(5000);
  await page.getByRole("button", { name: "New task" }).waitFor();
  assert.ok(await page.evaluate(() => window.aetheris.registerRepository()));
  const unsupported = {
    repositoryId: crypto.randomUUID(),
    brief: "Unknown",
    account: "fixture",
    provider: "offline",
    model: "demo",
    backend: "pi" as const,
    base: "main",
  };
  await assert.rejects(
    page.evaluate((details) => window.aetheris.startTask(details), unsupported),
    /Select the repository again/,
  );

  for (const [brief, base, backend] of [
    ["Review notes", "baseline", "pi"],
    ["Update notes", "main", "claude"],
  ]) {
    await page.getByRole("button", { name: "New task" }).click();
    await page.getByRole("button", { name: "Register…" }).click();
    await page
      .getByRole("dialog")
      .locator("option:checked", { hasText: "Sample project" })
      .waitFor({ state: "attached" });
    await page.getByLabel("Base branch, tag or commit").fill(base);
    await page.getByLabel("Brief").fill(brief);
    await page.getByLabel("Worker").selectOption(backend);
    const workflow = page.getByRole("combobox", { name: "Workflow", exact: true });
    if (backend === "claude") {
      assert.equal(await workflow.inputValue(), "ordinary");
      await workflow.selectOption("forge");
      await page.getByText(/Start Forge with/).waitFor();
      assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
    } else assert.equal(await workflow.count(), 0);
    await page.getByRole("button", { name: "Start task" }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByText(brief, { exact: false }).waitFor();
  }
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  for (const task of tasks) assert.match(task.key, /^[A-Z][A-Z0-9]{2}-\d+$/);
  assert.match(await page.locator("main").innerText(), new RegExp(tasks[0].key));
  assert.deepEqual(
    tasks.map((task) => task.backend),
    ["claude", "pi"],
  );
  assert.deepEqual(
    tasks.map((task) => task.mode),
    ["forge", "ordinary"],
  );
  assert.deepEqual(
    tasks.map((task) => task.state),
    ["awaiting-input", "active"],
  );
  assert.equal(git(project, "worktree", "list").split("\n").length, 3);
  assert.equal(git(project, "status", "--porcelain"), before);
  await page.getByRole("button", { name: /Update notes/ }).click();
  await page.getByRole("button", { name: "First Mate" }).click();
  const models = page.getByLabel("Account and model");
  await models.waitFor();
  assert.deepEqual(await models.locator("option").allTextContents(), [
    "Fixture · pi",
    "Fixture · claude",
  ]);
  for (const label of ["Fixture · pi", "Fixture · claude"]) {
    await models.selectOption({ label });
    await page.getByLabel("Ask about this task").fill("Is the worker active?");
    await page.getByRole("button", { name: "Ask First Mate" }).click();
    await page.getByRole("heading", { name: "Evidence when you asked" }).waitFor();
    assert.equal(
      await page.getByText("Worker: claude. State: awaiting-input.", { exact: true }).count(),
      2,
    );
    assert.deepEqual(await page.evaluate(() => window.aetheris.listTasks()), tasks);
  }
  await page.getByRole("button", { name: "Done" }).click();
  await page.close();
  const opened = app.waitForEvent("window", { timeout: 5000 });
  // A second launch must reopen the owner's window without starting a second worker.
  const executable = await app.evaluate(() => process.execPath);
  await promisify(execFile)(
    executable,
    [`--user-data-dir=${profile}`, "dist/offline/main/index.js"],
    {
      timeout: 5000,
    },
  );
  const second = await opened;
  await second.getByText("Update notes", { exact: false }).waitFor({ timeout: 5000 });
  assert.deepEqual(await second.evaluate(() => window.aetheris.listTasks()), tasks);
  const message = await app.evaluate(
    ({ app, dialog }) =>
      new Promise<string>((resolve) => {
        dialog.showMessageBox = async (
          first: Electron.BaseWindow | Electron.MessageBoxOptions,
          second?: Electron.MessageBoxOptions,
        ) => {
          resolve("message" in first ? first.message : (second?.message ?? ""));
          return { response: 0, checkboxChecked: false };
        };
        app.quit();
      }),
  );
  assert.match(message, /interrupt active tasks/);
  assert.deepEqual(await second.evaluate(() => window.aetheris.listTasks()), tasks);
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
});

test("desktop: Home routes unclear waits to Session and only exposes live worker controls", async (t) => {
  const { profile, project } = gitFixture(t);
  const app = await electron.launch({
    args: [`--user-data-dir=${profile}`, "dist/offline/main/index.js"],
    timeout: 15000,
  });
  t.after(() => app.close());
  await app.evaluate(({ dialog }, path) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, project);
  const page = await app.firstWindow({ timeout: 15000 });
  page.setDefaultTimeout(5000);
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  for (const [brief, backend] of [
    ["Check the repository", "pi"],
    ["Inspect notes", "antigravity"],
  ]) {
    await button("New task").click();
    await button("Register…").click();
    await page.getByLabel("Brief").fill(brief);
    await page.getByLabel("Worker").selectOption(backend);
    await button("Start task").click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
  }
  await button(/Check session/).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /paused here|Reviewing the fixture/);
  await button(/Check session/).press("Enter");
  await page.getByText("I have paused here.").waitFor();
  await page.getByLabel("Reply to worker").waitFor();
  assert.equal(await button("Steer now").count(), 0);
  await page.keyboard.press("Escape");
  await button(/Check the repository/).click();
  await button("Workflow").click();
  await page.getByText(/without a plan workflow/).waitFor();
  await button("Graph").click();
  await page.getByText(/No helper activity/).waitFor();
  await button(/^Session$/).click();
  await page.getByLabel("Message the worker").fill("Keep the notes");
  await button("Steer now").click();
  await page.getByText(/steer received: Keep the notes/).waitFor();
  await page.getByLabel("Message the worker").fill("Check spelling");
  await button("Queue follow-up").click();
  await page.getByText(/follow-up received: Check spelling/).waitFor();
  const session = await page.evaluate(async () => {
    const tasks = await window.aetheris.listTasks();
    return tasks.find((task) => task.backend === "pi")?.conversation?.session;
  });
  assert.ok(session);
  await assert.rejects(
    page.evaluate(
      (session) =>
        window.aetheris.control({ session: { ...session, generation: 2 }, action: "stop" }),
      session,
    ),
    /no longer current/,
  );
  await assert.rejects(
    page.evaluate(
      (session) => window.aetheris.control({ session, action: "steer", text: " " }),
      session,
    ),
    /Invalid session control/,
  );
  await button("Stop task").click();
  await button("Keep running").click();
  await button("Stop task").click();
  await button("Confirm stop").click();
  await page.getByText("Live session text is unavailable.").waitFor();
  await button(/^Done$/).click();
  await button(/Check the repository.*Stopped/).waitFor();
  await assert.rejects(
    page.evaluate((session) => window.aetheris.control({ session, action: "stop" }), session),
    /no longer current/,
  );
});

async function launchWorkflow(
  t: TestContext,
  project: string,
  profile: string,
  env: Record<string, string> = {},
) {
  const app = await electron.launch({
    args: [`--user-data-dir=${profile}`, "dist/offline/main/index.js"],
    env: { ...process.env, ...env } as Record<string, string>,
    timeout: 15000,
  });
  t.after(() => app.close());
  await app.evaluate(({ dialog }, path) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, project);
  const page = await app.firstWindow({ timeout: 15000 });
  page.setDefaultTimeout(5000);
  const button = (name: string | RegExp) => page.getByRole("button", { name });
  return { app, page, button };
}

async function approveNotes(t: TestContext, project: string, profile: string) {
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Prepare changes");
  await page.getByLabel("Worker").selectOption("claude");
  await page.getByRole("combobox", { name: "Workflow", exact: true }).selectOption("forge");
  await button("Start task").click();
  await button(/Answer question/).click();
  await page.getByLabel("Your answer").fill("Keep the dates");
  await button("Send answer").click();
  await button("Approve plan").click();
  await page.getByText("Allow Edit?").waitFor();
  await button(/^Workflow$/).click();
  await page.getByText("skipped", { exact: true }).waitFor();
  await button("Graph").click();
  await page.getByText("Ship Plan 1", { exact: true }).waitFor();
  await button(/^Session$/).click();
  return { app, page, button };
}

test("desktop: one approved edit delivers one verified local branch and preserves skipped checks", async (t) => {
  const { profile, project } = gitFixture(t);
  const before = git(project, "status", "--porcelain");
  const { page, button } = await approveNotes(t, project, profile);
  await button("Allow once").click();
  await button(/^Workflow$/).click();
  await page.getByText("Local branch · verified").waitFor();
  await page.getByText("skipped", { exact: true }).waitFor();
  const [saved] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(saved.state, "completed");
  assert.deepEqual(saved.workflow?.helpers, [{ id: 1, name: "Ship Plan", state: "completed" }]);
  assert.equal(
    git(project, "branch", "--list", "--format=%(refname:short)", "notes-*"),
    `notes-${saved.id}`,
  );
  assert.equal(git(project, "show", `notes-${saved.id}:notes.txt`), "Updated notes");
  assert.equal(git(project, "status", "--porcelain"), before);
  await button(/^Done$/).click();
  await page.getByRole("region", { name: "Done" }).getByText("Prepare changes").waitFor();
});

test("desktop: approve once, inspect a failed edit and explicitly resume without replay after relaunch", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await approveNotes(t, project, profile);
  await button("Deny").click();
  await page.getByText(/fixture could not edit/).waitFor();
  await app.close();

  const restarted = await launchWorkflow(t, project, profile);
  await restarted.button(/Prepare changes.*Failed/).click();
  await restarted.button(/^Session$/).click();
  const [saved] = await restarted.page.evaluate(() => window.aetheris.listTasks());
  assert.equal(saved.workflow?.helpers[0].state, "interrupted");
  assert.equal(saved.workflow?.saved, true);
  assert.equal(saved.conversation, undefined);
  await assert.rejects(
    restarted.page.evaluate(
      (taskId) => window.aetheris.resume({ taskId, generation: 1, backend: "pi" } as never),
      saved.id,
    ),
    /Invalid resume/,
  );
  await restarted.button("Resume session").click();
  await restarted.page.getByLabel("Reply to worker").waitFor();
  const [resumed] = await restarted.page.evaluate(() => window.aetheris.listTasks());
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.conversation?.text, "");
  assert.equal(resumed.workflow?.helpers.length, 1);
  assert.equal(resumed.workflow?.phase, "ship-plan");
  assert.deepEqual(resumed.conversation?.offers, []);
  await restarted.page.getByLabel("Reply to worker").fill("What is left?");
  await restarted.button("Send reply").click();
  await restarted.page.getByText("New reply received: What is left?").waitFor();
  assert.equal(git(project, "worktree", "list").split("\n").length, 2);
});

test("desktop: Home draws two rings, prefixes the third repository and holds still under reduced motion", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const { app, page } = await launchWorkflow(t, projects[0], profile);
  await page.getByRole("button", { name: "New task" }).waitFor();
  await page.evaluate(() => window.aetheris.discover());
  const ids: string[] = [];
  for (const project of projects) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, project);
    const repository = await page.evaluate(() => window.aetheris.registerRepository());
    assert.ok(repository);
    ids.push(repository.id);
  }
  const base = { account: "fixture", provider: "offline", model: "demo", base: "main" } as const;
  for (const [brief, repository, backend, mode] of [
    ["Alpha one", 0, "pi", undefined],
    ["Beta one", 1, "pi", undefined],
    ["Gamma forge", 2, "claude", "forge"],
    ["Alpha two", 0, "pi", undefined],
  ] as const) {
    await page.evaluate((details) => window.aetheris.startTask(details), {
      ...base,
      brief,
      backend,
      mode,
      repositoryId: ids[repository],
    });
  }
  await page.locator('[data-testid="orbit-guide"]').first().waitFor({ state: "attached" });
  assert.equal(await page.getByTestId("orbit-guide").count(), 2);
  const gamma = await page.evaluate(async () => {
    const tasks = await window.aetheris.listTasks();
    return tasks.find((task) => task.repository === "gamma")?.key;
  });
  assert.equal(gamma, "GAM-1");
  assert.match(await page.locator(".hm-crew-lbl", { hasText: /^GAM · / }).innerText(), /^GAM · /);
  assert.equal(await page.locator(".hm-crew-lbl", { hasText: /^[A-Z]{3} · / }).count(), 1);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const face = await page.evaluate(() =>
    document.fonts.load("600 14px Geist").then((f) => f.length),
  );
  assert.ok(face > 0);
  // The orbit repaints its settled frame on the media-query change, not synchronously.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const first = await page.screenshot();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const second = await page.screenshot();
  assert.ok(first.equals(second));
});

test("desktop: Xenon proposes a task, nothing starts until Start, and Start creates exactly one", async (t) => {
  const { profile, project } = gitFixture(t);
  // The fake provider names the repository found in the question, so it needs a "payroll" folder.
  const payroll = join(dirname(project), "payroll");
  mkdirSync(payroll);
  git(payroll, "init", "-q", "-b", "main");
  git(payroll, "config", "user.name", "Fixture");
  git(payroll, "config", "user.email", "fixture@example.invalid");
  writeFileSync(join(payroll, "export.txt"), "rows");
  git(payroll, "add", "export.txt");
  git(payroll, "commit", "-qm", "Initial");
  const { app, page, button } = await launchWorkflow(t, payroll, profile);
  await page.getByRole("button", { name: "New task" }).waitFor();
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  assert.equal(repository.name, "payroll");
  // One earlier task, so the proposal must take the second key and the second crewmate.
  await page.evaluate(() => window.aetheris.discover());
  await page.evaluate(
    (repositoryId) =>
      window.aetheris.startTask({
        repositoryId,
        brief: "Earlier work",
        backend: "pi",
        account: "fixture",
        provider: "offline",
        model: "demo",
        base: "HEAD",
      }),
    repository.id,
  );
  const key = `${repository.prefix}-2`;
  const ask = "add CSV to the payroll export";
  await page.getByLabel("Message Xenon").fill(ask);
  await button("Send").click();
  const card = page.getByLabel("Proposal from Xenon");
  await card.waitFor();
  await card.getByRole("heading", { name: `Start ${key}: ${ask}?` }).waitFor();
  await card.getByText(`${crewNames.ne} takes it`).waitFor();
  assert.equal(await card.getByLabel("Proposed work").inputValue(), ask);
  await page.getByRole("region", { name: "Proposed" }).getByText(key).waitFor();
  // Nothing exists yet: no second task in the store or in the Tasks panel.
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
  assert.equal(await page.getByRole("button", { name: new RegExp(key) }).count(), 0);

  await card.getByRole("button", { name: "Start", exact: true }).click();
  await card.waitFor({ state: "hidden" });
  // The Tasks row names the title, the orbit crewmate only the key and crewmate.
  await page.getByRole("button", { name: `${ask} · ${key} · ${crewNames.ne} · Active` }).waitFor();
  assert.equal(await page.getByRole("region", { name: "Proposed" }).count(), 0);
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((task) => [task.key, task.crew, task.brief]),
    [
      [key, "ne", ask],
      [`${repository.prefix}-1`, "he", "Earlier work"],
    ],
  );
  assert.equal(git(payroll, "worktree", "list").split("\n").length, 3);
  await app.close();
});

test("desktop: without a First Mate model the chat bar is disabled and offers Choose a model", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_NO_FIRST_MATE: "1",
  });
  await page.getByText(/no First Mate model is signed in/).waitFor();
  assert.equal(await page.getByLabel("Message Xenon").isDisabled(), true);
  await page.getByRole("button", { name: "Choose a model" }).waitFor();
  await app.close();
});
