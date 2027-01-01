import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { _electron as electron, type Locator, type Page } from "playwright";
import sharp from "sharp";
import type { Attention } from "../.harness/attention";
import type { Desktop } from "../.harness/desktop";
import { git, gitFixture, localRemote, threeRepositories } from "../.harness/fixture";
import { alternateWorker, alternateWorkerLabel, erfQuestion } from "../.harness/providers";
import { modelKey } from "../src/renderer/home/panels";
import { crewNames, type TaskSummary } from "../src/shared/contracts";

// `waitForFunction` does not wait on an async predicate, so poll the task list from here.
async function until(page: Page, ready: (tasks: TaskSummary[]) => boolean) {
  for (let i = 0; i < 100; i++) {
    if (ready(await page.evaluate(() => window.aetheris.listTasks()))) return;
    await page.waitForTimeout(50);
  }
  assert.fail("The task list never reached the expected state.");
}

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
    readOnly: false,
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
  // The offline build: a task that waits would put a real menu-bar item in the live one.
  const instance = await electron.launch({
    args: [`--user-data-dir=${profile}`, "dist/offline/main/index.js"],
    timeout: 15000,
  });
  const child = instance.process();
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const first = await instance.firstWindow({ timeout: 15000 });
  await first.waitForFunction(() => window.aetheris !== undefined, undefined, { timeout: 5000 });
  const listed = await first.evaluate(() => window.aetheris.listTasks());
  assert.ok(listed.every((task) => typeof task.createdAt === "number"));
  assert.ok(listed.every((task) => task.cards?.every((card) => typeof card.at === "number")));
  const tasks = listed.map(({ createdAt, cards, ...rest }) => ({
    ...rest,
    cards: cards?.map(({ at, ...card }) => card),
  }));
  assert.deepEqual(tasks, [
    {
      id,
      mode: "ordinary",
      readOnly: false,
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
      // The row was left running, so startup cut its turn off.
      cards: [{ ref: "end:1", kind: "end", hidden: false }],
      issue: "This turn was cut off when Aetheris stopped.",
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
  await second
    .getByRole("region", { name: "Waiting on you" })
    .getByRole("button", { name: /Check the release.*Continue or drop/ })
    .click();
  await second.getByText(/No valid session reference/).waitFor({ timeout: 5000 });
  assert.equal(await second.getByRole("button", { name: "Continue", exact: true }).count(), 0);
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
      .getByRole("form", { name: "New task" })
      .locator("option:checked", { hasText: "Sample project" })
      .waitFor({ state: "attached" });
    await page.getByLabel("Base branch, tag or commit").fill(base);
    await page.getByLabel("Brief").fill(brief);
    await page.getByLabel("Worker").selectOption(backend);
    const workflow = page.getByRole("group", { name: "Workflow", exact: true });
    if (backend === "claude") {
      assert.ok(await workflow.getByRole("radio", { name: /Ordinary/ }).isChecked());
      await workflow.getByRole("radio", { name: /Forge/ }).check();
      await page.getByText(/Start Forge with/).waitFor();
      assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
    } else {
      assert.ok(await workflow.getByRole("radio", { name: /Ordinary/ }).isChecked());
      await workflow.getByText(/Start work without plan review/).waitFor();
    }
    await page.getByRole("button", { name: "Start task" }).click();
    await page.getByRole("form", { name: "New task" }).waitFor({ state: "hidden" });
    await page.getByText(brief, { exact: false }).waitFor();
  }
  // The waiting worker publishes its Git diff asynchronously. Capture the full
  // snapshot before checking that First Mate leaves both tasks unchanged.
  await until(page, (all) => all.some((task) => task.brief === "Update notes" && !!task.diff));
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
  await page.getByRole("button", { name: "Hide", exact: true }).click();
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
    await page.getByRole("form", { name: "New task" }).waitFor({ state: "hidden" });
  }
  await button(/Read reply/).waitFor();
  await page
    .getByRole("article")
    .getByText(/I have paused here/)
    .waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /Reviewing the fixture/);
  await button(/Read reply/).press("Enter");
  await recordOf(page)
    .getByText(/I have paused here/)
    .waitFor();
  await recordOf(page).locator(".record-meta").getByText("Waiting on you").waitFor();
  assert.equal(await recordOf(page).locator(".rec-live").count(), 0);
  await page.getByLabel("Reply to worker").waitFor();
  assert.equal(await button("Steer now").count(), 0);
  await page.keyboard.press("Escape");
  // An editing task's record points at its waiting card too.
  await button(/Inspect notes/).click();
  await page.getByText("A card is waiting for you.").waitFor();
  await button(/^Hide$/).click();
  await button(/Check the repository/).click();
  await button("Workflow").click();
  await page.getByText(/without a plan workflow/).waitFor();
  await button("Graph").click();
  await page.getByText(/No helper activity/).waitFor();
  await button(/^Session$/).click();
  await assert.rejects(
    page.evaluate(() =>
      window.aetheris.resume({ taskId: crypto.randomUUID(), generation: 1, text: "/approve" }),
    ),
    /Reply in plain text/,
  );
  const box = page.getByLabel("Message the worker");
  await box.fill("   ");
  assert.ok(await button(/^Send to /).isDisabled());
  await box.fill("Keep the notes");
  await button("Steer now").click();
  await box.press("Enter");
  await page.getByText(/steer received: Keep the notes/).waitFor();
  assert.equal(await box.inputValue(), "");
  assert.ok(await button(/^Send to /).isDisabled());
  await box.press("Enter");
  await page.waitForTimeout(300);
  const sends = await page.evaluate(async () =>
    (await window.aetheris.listTasks()).map(
      (task) => task.conversation?.text.match(/received:/g)?.length ?? 0,
    ),
  );
  assert.equal(
    sends.reduce((sum, n) => sum + n),
    1,
  );
  await box.fill("Check spelling");
  await button("Queue follow-up").click();
  await button(/^Send to /).click();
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
  // The worker field is in the footer. Task endings and confirmation share the leading footer group.
  assert.equal(
    await recordOf(page).locator(".hm-frame-foot").getByLabel("Message the worker").count(),
    1,
  );
  const ending = recordOf(page)
    .locator(".hm-frame-foot .hm-foot-group")
    .filter({ has: button("Drop task") });
  await ending.getByRole("button", { name: "Drop task" }).click();
  const confirmation = recordOf(page)
    .locator(".hm-frame-foot .hm-foot-actions > .hm-foot-group")
    .first();
  await confirmation.getByRole("button", { name: "Confirm drop" }).waitFor();
  await recordOf(page).getByText("Its worktree and changes will be kept.").waitFor();
  assert.equal(await button("Drop task").count(), 0);
  await confirmation.getByRole("button", { name: "Keep it" }).click();
  await page.waitForFunction(() => document.activeElement?.textContent === "Drop task");
  await button("Drop task").click();
  await button("Confirm drop").click();
  await page.getByText("Live session text is unavailable.").waitFor();
  await button(/^Hide$/).click();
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

const showRecord = (page: Page) =>
  page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Prepare changes/ })
    .click();

async function approveNotes(t: TestContext, project: string, profile: string) {
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Prepare changes");
  await page.getByLabel("Worker").selectOption("claude");
  await page
    .getByRole("group", { name: "Workflow", exact: true })
    .getByRole("radio", { name: /Forge/ })
    .check();
  await button("Start task").click();
  await button(/Answer question/).click();
  // Home's cards carry the same words as TaskDetail's controls: act inside the record.
  const detail = page.getByRole("region", { name: "Task details" });
  await detail.getByLabel("Your answer").fill("Keep the dates");
  await detail.getByRole("button", { name: "Send answer" }).click();
  // Each new card waits behind the record, which moves on to the task's next decision.
  await detail.getByRole("button", { name: "Approve plan" }).click();
  await detail.getByText("Allow Edit?").waitFor();
  await button(/^Workflow$/).click();
  await page.getByText("skipped", { exact: true }).waitFor();
  await button("Graph").click();
  await page.getByText("Ship Plan", { exact: true }).waitFor();
  await button(/^Session$/).click();
  return { app, page, button };
}

test("desktop: one approved edit delivers one verified local branch and preserves skipped checks", async (t) => {
  const { profile, project } = gitFixture(t);
  const before = git(project, "status", "--porcelain");
  const { page, button } = await approveNotes(t, project, profile);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  // The result card waits behind the record.
  await until(page, (all) => all.some((task) => task.state === "completed"));
  await button(/^Hide$/).click();
  // The report shows as a check-in until its diff arrives: wait for the card that stays.
  await page.getByRole("article", { name: / result$/ }).waitFor();
  await showRecord(page);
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
  await button(/^Hide$/).click();
  await page.getByRole("region", { name: "Waiting on you" }).getByText("Prepare changes").waitFor();
});

test("desktop: repository action permissions require confirmation, persist, and leave Forge approval separate", {
  timeout: 30_000,
}, async (t) => {
  const { project, profile } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  const repository = await first.page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  const openPermissions = async (page: Page) => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("tab", { name: "Repositories" }).click();
    return page.getByRole("combobox", { name: `Action permissions for ${repository.name}` });
  };
  const confirmation = first.page.getByRole("group", {
    name: `Enable Auto-allow for ${repository.name}?`,
  });
  const mode = await openPermissions(first.page);
  assert.equal(await mode.inputValue(), "ask");
  await mode.selectOption("auto-allow");
  assert.equal(await mode.inputValue(), "ask");
  await confirmation.getByText(/Shell commands can access files outside the checkout/).waitFor();
  await first.page.waitForFunction(() => document.activeElement?.textContent === "Cancel");
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await confirmation.waitFor({ state: "hidden" });
  assert.equal(await mode.inputValue(), "ask");
  assert.equal(
    (await first.page.evaluate(() => window.aetheris.listRepositories()))[0].actionPermissionMode,
    "ask",
  );
  await assert.rejects(
    first.page.evaluate(
      (id) =>
        window.aetheris.setRepositoryActionPermission({
          id,
          mode: "auto-allow",
          path: "/tmp",
        } as never),
      repository.id,
    ),
    /Invalid repository action permission/,
  );

  // A stale row must show a save failure, not show Auto-allow as saved.
  await mode.selectOption("auto-allow");
  await first.page.evaluate((id) => window.aetheris.removeRepository(id), repository.id);
  await confirmation.getByRole("button", { name: "Enable Auto-allow" }).click();
  await first.page.getByRole("alert").filter({ hasText: "Unknown repository" }).waitFor();
  await first.button("Register…").click();
  assert.equal(await mode.inputValue(), "ask");
  await mode.selectOption("auto-allow");
  await confirmation.getByRole("button", { name: "Enable Auto-allow" }).click();
  await mode.locator('option:checked[value="auto-allow"]').waitFor({ state: "attached" });
  await first.app.close();

  const { page, button } = await launchWorkflow(t, project, profile);
  const savedMode = await openPermissions(page);
  assert.equal(await savedMode.inputValue(), "auto-allow");
  await button("Back to Home").click();

  async function startAndApproveForge(brief: string) {
    const task = await page.evaluate(async (brief) => {
      const [{ id: repositoryId }] = await window.aetheris.listRepositories();
      await window.aetheris.discover();
      return window.aetheris.startTask({
        repositoryId,
        base: "main",
        backend: "claude",
        provider: "offline",
        account: "fixture",
        model: "demo",
        mode: "forge",
        brief,
      });
    }, brief);
    await button(/Answer question/).click();
    const detail = page.getByRole("region", { name: "Task details" });
    await detail.getByLabel("Your answer").fill("Keep the dates");
    await detail.getByRole("button", { name: "Send answer" }).click();
    // The plan card waits behind the record, which shows the plan itself.
    const approve = detail.getByRole("button", { name: "Approve plan" });
    await approve.waitFor();
    assert.equal(git(project, "branch", "--list", `notes-${task.id}`), "");
    await approve.click();
    return task.id;
  }

  const allowed = await startAndApproveForge("Automatically update notes");
  await until(page, (all) => all.some((t) => t.id === allowed && t.state === "completed"));
  await page
    .getByRole("region", { name: "Waiting on you" })
    .getByText("Automatically update notes")
    .waitFor();
  assert.equal(git(project, "show", `notes-${allowed}:notes.txt`), "Updated notes");
  assert.equal(await page.getByText("Allow Edit?", { exact: true }).count(), 0);

  const restored = await openPermissions(page);
  await restored.selectOption("ask");
  await restored.locator('option:checked[value="ask"]').waitFor({ state: "attached" });
  await button("Back to Home").click();
  const asked = await startAndApproveForge("Ask before editing notes");
  // The permission card waits behind the record.
  await until(page, (all) =>
    all.some((t) => t.id === asked && t.conversation?.offers[0]?.kind === "permission"),
  );
  await button(/^Hide$/).click();
  await pageTo(page, page.getByRole("article").filter({ hasText: "Allow Edit?" }));
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Ask before editing notes/ })
    .click();
  await page
    .getByRole("region", { name: "Task details" })
    .getByRole("button", { name: "Allow", exact: true })
    .waitFor();
  assert.equal(git(project, "branch", "--list", `notes-${asked}`), "");
});

test("desktop: two tasks that edit the notes file flag each other on Home", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await approveNotes(t, project, profile);
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  // The result card waits behind the record.
  await until(page, (all) => all.some((task) => task.state === "completed"));
  await button(/^Hide$/).click();
  // The report shows as a check-in until its diff arrives: wait for the card that stays.
  await page.getByRole("article", { name: / result$/ }).waitFor();
  await showRecord(page);
  await button(/^Workflow$/).click();
  await page.getByText("Local branch · verified").waitFor();
  await button(/^Hide$/).click();
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Second edit");
  await page.getByLabel("Worker").selectOption("claude");
  await page
    .getByRole("group", { name: "Workflow", exact: true })
    .getByRole("radio", { name: /Forge/ })
    .check();
  await button("Start task").click();
  await button(/Answer question/).click();
  // The fixture edits only after approval: change the notes file in the running task's worktree.
  const trees = git(project, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice(9))
    .slice(1);
  for (const tree of trees) writeFileSync(join(tree, "notes.txt"), "Edited twice\n");
  const detail = page.getByRole("region", { name: "Task details" });
  await detail.getByLabel("Your answer").fill("Keep the dates");
  await detail.getByRole("button", { name: "Send answer" }).click();
  await until(page, (all) => all.every((task) => !!task.overlaps?.length));
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(
    tasks.map((task) => task.overlaps),
    tasks.map((task) => [
      { key: tasks.find((other) => other !== task)?.key, files: ["notes.txt"], more: 0 },
    ]),
  );
  const second = tasks.find((task) => task.state !== "completed");
  assert.ok(second);
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Second edit/ })
    .click();
  await detail.getByText(`Also changed in`).waitFor();
  await button(/^Hide$/).click();
  await page
    .getByText(/both changed notes.txt/)
    .first()
    .waitFor();
  await page
    .getByRole("region", { name: "Waiting on you" })
    .getByRole("button", { name: /Prepare changes/ })
    .click();
  await page.getByText("Also changed in").first().waitFor();
});

test("desktop: approve once, inspect a failed edit and explicitly resume without replay after relaunch", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await approveNotes(t, project, profile);
  await page
    .getByRole("region", { name: "Task details" })
    .getByRole("button", { name: "Deny" })
    .click();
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
  await restarted.page.getByLabel("Reply to continue").fill("Pick up the notes");
  await restarted.button("Continue").click();
  // The resumed worker's card waits behind the record.
  const field = restarted.page.getByLabel("Reply to worker");
  await field.waitFor();
  const [resumed] = await restarted.page.evaluate(() => window.aetheris.listTasks());
  assert.equal(resumed.generation, 2);
  assert.equal(resumed.conversation?.text, "New reply received: Pick up the notes");
  assert.equal(resumed.workflow?.helpers.length, 1);
  assert.equal(resumed.workflow?.phase, "ship-plan");
  assert.deepEqual(resumed.conversation?.offers, []);
  await field.fill("What is left?");
  await restarted.button("Send reply").click();
  await showRecord(restarted.page);
  await restarted.page
    .getByRole("region", { name: "Task details" })
    .getByText("New reply received: What is left?")
    .waitFor();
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
  const branches = join(dirname(profile), "branches");
  const { app, page, button } = await launchWorkflow(t, payroll, profile, {
    AETHERIS_FIXTURE_BRANCH_TRACE: branches,
  });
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
  await card.getByText(`You asked: “${ask}”`).waitFor();
  await card.getByText("Starts from and delivers to main").waitFor();
  const proposed = card.getByLabel("Proposed work");
  assert.equal(await proposed.inputValue(), ask);
  await checkTextarea(proposed);
  // An emptied proposal says why Start is disabled.
  await proposed.fill("");
  await card.getByRole("status").filter({ hasText: "Write a brief." }).waitFor();
  await proposed.fill(ask);
  await proposed.fill("Keep these proposal edits");
  await button("Expand cards").click();
  await button("Close cards").click();
  await button(/Reopen cards · 1/).click();
  assert.equal(await proposed.inputValue(), "Keep these proposal edits");
  await proposed.fill(ask);
  await page.getByRole("region", { name: "Proposed" }).getByText(key).waitFor();
  // Nothing exists yet: no second task in the store or in the Tasks panel.
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
  assert.equal(await page.getByRole("button", { name: new RegExp(key) }).count(), 0);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 960, height: 640 });
  const start = card.locator(".hm-frame-foot").getByRole("button", { name: "Start", exact: true });
  assert.ok(await hitsInside(page, await centre(start), ".hm-frame-foot button"));
  await proposed.fill("");
  await proposed.press("Meta+Enter");
  assert.equal(await start.isDisabled(), true);
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
  await proposed.fill(ask);
  await captureCardFooter(page, "proposal");
  await proposed.press("Meta+Enter");
  await card.waitFor({ state: "hidden" });
  // The Tasks row names the title, the orbit crewmate only the key and crewmate.
  await page.getByRole("button", { name: `${key} ${ask} · ${crewNames.ne} · Active` }).waitFor();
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
  assert.deepEqual(tasks[0].start, { branch: "main", from: "local" });
  assert.equal(git(payroll, "worktree", "list").split("\n").length, 3);
  // Both ordinary tasks were on their own branch when the worker opened.
  assert.deepEqual((await readFile(branches, "utf8")).trim().split("\n"), [
    "earlier-work",
    "add-csv-to-the-payroll-export",
  ]);
  await app.close();
});

test("desktop: Xenon starts one read-only ERF question from a fenced route with unused display fields", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.evaluate(async (repositoryId) => {
    await window.aetheris.discover();
    await window.aetheris.startTask({
      repositoryId,
      brief: "Earlier",
      backend: "pi",
      provider: "offline",
      account: "fixture",
      model: "demo",
      base: "HEAD",
    });
  }, repository.id);
  const input = page.getByLabel("Message Xenon");
  await input.fill(erfQuestion);
  await button("Send").click();
  const key = `${repository.prefix}-2`;
  await page.locator(".hm-reply", { hasText: `Neon answered (${key})` }).waitFor();
  const answer = page.getByRole("article", { name: `${key} check-in` });
  await answer.getByRole("heading", { name: "Neon answered" }).waitFor();
  await answer.getByText("This fixture stores notes in notes.txt.").waitFor();
  assert.equal(await page.getByLabel("Proposal from Xenon").count(), 0);
  assert.equal(await page.getByRole("button", { name: "Start", exact: true }).count(), 0);
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(
    tasks.map((t) => [t.key, t.crew, t.readOnly, t.mode]),
    [
      [key, "ne", true, "ordinary"],
      [`${repository.prefix}-1`, "he", false, "ordinary"],
    ],
  );
  assert.equal(tasks[0].brief, erfQuestion);
  assert.doesNotMatch(await page.locator(".hm-turns").innerText(), /Checking|AET-7/);
  assert.deepEqual(tasks[0].conversation?.offers, []);
  assert.equal(git(project, "worktree", "list").split("\n").length, 3);
  await app.close();
});

async function sendErfQuestion(page: Page) {
  const input = page.getByLabel("Message Xenon");
  await input.fill(`  ${erfQuestion}  `);
  await input.press("Enter");
  await page.getByRole("alert").filter({ hasText: "could not match the reply" }).waitFor();
  assert.doesNotMatch(await page.locator(".hm-turns").innerText(), /Checking|AET-7/);
  assert.deepEqual(await page.evaluate(() => window.aetheris.listTasks()), []);
}

async function checkErfReader(page: Page, trace: string, repository: string) {
  await page.locator(".hm-reply", { hasText: /answered \(/ }).waitFor();
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(
    tasks.map((t) => [t.repository, t.brief, t.readOnly, t.mode, t.backend]),
    [[repository, erfQuestion, true, "ordinary", "pi"]],
  );
  await page.locator(".hm-reply").getByRole("button", { name: "Show the card" }).click();
  await page.getByRole("article", { name: `${tasks[0].key} check-in` }).waitFor();
  assert.equal(await readFile(trace, "utf8"), "first-mate\n");
}

test("desktop: scoped ERF recovery stays pinned and repeated clicks submit one reader", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const trace = join(profile, "home-trace");
  const { app, page, button } = await launchWorkflow(t, projects[0], profile, {
    AETHERIS_FIXTURE_ERF_ROUTE: "unresolved",
    AETHERIS_FIXTURE_HOME_TRACE: trace,
  });
  const original = await page.evaluate(() => window.aetheris.registerRepository());
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, projects[1]);
  const other = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(original && other);
  await page.reload();
  const project = page.getByRole("combobox", { name: "Project", exact: true });
  await project.selectOption(original.id);
  await sendErfQuestion(page);
  await project.selectOption(other.id);
  await page.getByText(`Repository: ${original.name}`, { exact: true }).waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Repository to read" }).count(), 0);
  await button("Read code").evaluate((el: HTMLButtonElement) => {
    el.click();
    el.click();
  });
  await checkErfReader(page, trace, original.name);
});

test("desktop: Any ERF recovery requires keyboard target selection before a separate Read code click", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const long = join(dirname(projects[0]), "erf-repository-with-a-long-name-".repeat(4));
  renameSync(projects[0], long);
  const trace = join(profile, "home-trace");
  const { page, button } = await launchWorkflow(t, long, profile, {
    AETHERIS_FIXTURE_ERF_ROUTE: "unresolved",
    AETHERIS_FIXTURE_HOME_TRACE: trace,
  });
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.locator(".hm-input:enabled").waitFor();
  const viewportSizes = [
    { width: 1440, height: 900 },
    { width: 960, height: 640 },
  ];
  const pill = page.locator(".hm-pill");
  const composerPositions = [];
  for (const size of viewportSizes) {
    await page.setViewportSize(size);
    composerPositions.push(await pill.boundingBox());
  }
  await sendErfQuestion(page);
  const target = page.getByRole("combobox", { name: "Repository to read" });
  const read = button("Read code");
  assert.equal(await target.inputValue(), "");
  assert.equal(await read.isDisabled(), true);
  await target.press("Space");
  await page.locator(".hm-read-target:open").waitFor();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await target.inputValue(), repository.id);
  assert.equal(await target.getAttribute("title"), repository.name);
  assert.deepEqual(await page.evaluate(() => window.aetheris.listTasks()), []);
  for (const [index, size] of viewportSizes.entries()) {
    await page.setViewportSize(size);
    await checkComposer(page);
    assert.deepEqual(await pill.boundingBox(), composerPositions[index]);
    await target.press("Tab");
    assert.ok(
      await read.evaluate((el) => el === document.activeElement && el.matches(":focus-visible")),
    );
    const history = await page.locator(".hm-turns").boundingBox();
    assert.ok(history);
    const targetLabel = target.locator(".hm-chip-label span");
    assert.ok(await targetLabel.evaluate((el) => el.scrollHeight === el.clientHeight));
    for (const control of [target, read]) {
      const box = await control.boundingBox();
      assert.ok(box && box.x >= history.x && box.y >= history.y);
      assert.ok(box.x + box.width <= history.x + history.width);
      assert.ok(box.y + box.height <= history.y + history.height + 1);
    }
    const captures = process.env.AETHERIS_READ_CODE_CAPTURES;
    if (captures)
      await page.screenshot({ path: join(captures, `read-code-${size.width}x${size.height}.png`) });
  }
  await page.keyboard.press("Enter");
  await checkErfReader(page, trace, repository.name);
});

test("desktop: scoped Read code blocks a removed repository", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_ERF_ROUTE: "unresolved",
  });
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.getByLabel("Project", { exact: true }).selectOption(repository.id);
  await sendErfQuestion(page);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Repositories" }).click();
  const remove = button(`Remove ${repository.name}`);
  await remove.click();
  await remove.waitFor({ state: "hidden" });
  await button("Back to Home").click();
  await page.getByText("That repository is no longer registered.").waitFor();
  await page.getByText(`Repository: ${repository.name}`, { exact: true }).waitFor();
  assert.equal(await button("Read code").isDisabled(), true);
  assert.deepEqual(await page.evaluate(() => window.aetheris.listTasks()), []);
});

test("desktop: Read code stops stale discovery, separates launch errors and consumes a returned failed task", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_ERF_ROUTE: "unresolved",
  });
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.getByLabel("Project", { exact: true }).selectOption(repository.id);
  await sendErfQuestion(page);
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("connections:discover");
    ipcMain.removeHandler("tasks:start");
    const state = Object.assign(globalThis, { discoveries: 0, starts: 0 });
    const options = [
      { backend: "pi", roles: ["worker"], model: "demo", provider: "offline", account: "fixture" },
    ];
    ipcMain.handle("connections:discover", async () => {
      state.discoveries++;
      if (state.discoveries === 1)
        await new Promise<void>((resolve) =>
          Object.assign(globalThis, { releaseDiscovery: resolve }),
        );
      if (state.discoveries === 2) return [];
      return [{ options }];
    });
    const starting = new Promise<void>((resolve) =>
      Object.assign(globalThis, { releaseStart: resolve }),
    );
    ipcMain.handle("tasks:start", async () => {
      state.starts++;
      if (state.starts === 1) throw new Error("Reconnect the worker.");
      await starting;
      return { id: "failed-fixture-task", state: "failed", issue: "Reader session ended." };
    });
  });
  const read = button("Read code");
  await read.click();
  await button("Stop Xenon").click();
  await read.click();
  await page.getByRole("alert").filter({ hasText: "No compatible reader" }).waitFor();
  await app.evaluate("globalThis.releaseDiscovery()");
  await read.click();
  await page.getByRole("alert").filter({ hasText: "Reconnect the worker." }).waitFor();
  assert.equal(await app.evaluate("globalThis.starts"), 1);
  await read.click();
  await page.waitForFunction(() => Boolean(document.querySelector(".hm-send:disabled")));
  assert.equal(await button("Stop Xenon").count(), 0);
  await app.evaluate("globalThis.releaseStart()");
  await page.getByRole("alert").filter({ hasText: "Reader session ended." }).waitFor();
  assert.equal(await read.count(), 0);
  assert.equal(await app.evaluate("globalThis.starts"), 2);
});

async function askQuestion(page: Page, button: (name: string) => Locator) {
  await page.locator(".hm-input:enabled").waitFor();
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.getByLabel("Message Xenon").fill("What does this app do?");
  await button("Send").click();
  return `${repository.prefix}-1`;
}

test("desktop: a question's chat line follows its task, Show the card finds the card, and Finish task closes it", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.evaluate(() =>
    window.aetheris.setSetting({ key: "cardSize", value: { width: 600, height: 520 } }),
  );
  await page.reload();
  const key = await askQuestion(page, button);
  const card = page.getByRole("article", { name: `${key} check-in` });
  await card.getByText("This fixture stores notes in notes.txt.").waitFor();
  await page.locator(".hm-reply", { hasText: new RegExp(`answered \\(${key}\\)`) }).waitFor();
  // The chat line carries status words only, never the answer.
  assert.doesNotMatch(await page.locator(".hm-turns").innerText(), /notes\.txt/);
  // The stack has two views; the Conversation tab is gone.
  assert.deepEqual(await page.getByRole("tab").allInnerTexts(), ["Stack", "List"]);
  // A reply revises the same card.
  await card.getByLabel("Reply").fill("And the tests?");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("article", { name: `${key} check-in` }).waitFor();
  assert.equal(await page.getByRole("article", { name: /check-in/ }).count(), 1);
  // The key opens the record, Hide returns to the card.
  await page.getByRole("button", { name: `Open ${key}` }).click();
  const record = page.getByRole("region", { name: "Task details" });
  await record.getByRole("button", { name: "Show the card" }).waitFor();
  assert.equal(await record.getByText("Latest message").count(), 0);
  // The record shows when and who, a faded peek at the answer, and a separate action footer.
  await record.getByText(/^Asked \d\d:\d\d · Answered \d\d:\d\d · /).waitFor();
  await record
    .locator(".card-pointer-peek")
    .getByText("This fixture stores notes in notes.txt.")
    .waitFor();
  const row = record.locator(".hm-frame-foot");
  const positions = await Promise.all(
    ["Show the card", "Close as done", "Drop task"].map(async (name) => {
      const box = await row.getByRole("button", { name }).boundingBox();
      assert.ok(box, name);
      return box.y;
    }),
  );
  assert.ok(Math.max(...positions) - Math.min(...positions) <= 1, "actions share one row");
  const stack = page.locator(".hm-stack");
  const recordGlass = await record.locator("..").boundingBox();
  const rowBox = await row.boundingBox();
  assert.ok(recordGlass && rowBox);
  assert.ok(recordGlass.height < 520, "record fits its content by default");
  assert.ok(recordGlass.y + recordGlass.height - (rowBox.y + rowBox.height) <= 24);
  await page.getByRole("button", { name: /^Hide$/ }).click();
  await card.waitFor();
  assert.equal(await stack.getAttribute("data-sized"), null, "legacy size is ignored");
  // Show the card from the chat line brings it forward after the card was put aside.
  await page.getByRole("button", { name: "Show the card" }).click();
  await page
    .getByRole("article", { name: `${key} check-in` })
    .locator(".hm-frame-head")
    .getByRole("button", { name: "Finish task", exact: true })
    .click();
  await page.getByRole("article", { name: `${key} check-in` }).waitFor({ state: "detached" });
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(task.state, "completed");
  await app.close();
});

test("desktop: an interrupted question can be dropped without a session and keeps its worktree", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  const key = await askQuestion(first.page, first.button);
  await first.page
    .getByRole("article", { name: `${key} check-in` })
    .getByText("This fixture stores notes in notes.txt.")
    .waitFor();
  await first.app.close();
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.getByRole("button", { name: `Open ${key}` }).click();
  await button("Drop task").click();
  await button("Confirm drop").click();
  await page.waitForFunction(async () => {
    const [task] = await window.aetheris.listTasks();
    return task.state === "stopped";
  });
  assert.equal(git(project, "worktree", "list").split("\n").length, 2);
  await app.close();
});

test("desktop: after a relaunch the saved answer shows with Reply, and Reply resumes the worker", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  const key = await askQuestion(first.page, first.button);
  await first.page
    .getByRole("article", { name: `${key} check-in` })
    .getByText("This fixture stores notes in notes.txt.")
    .waitFor();
  await first.app.close();
  const { app, page, button } = await launchWorkflow(t, project, profile);
  const card = page.getByRole("article", { name: `${key} check-in` });
  await card.getByText("This fixture stores notes in notes.txt.").waitFor();
  await card.locator(".hm-frame-head").getByRole("button", { name: "Finish task" }).waitFor();
  await button(`Open ${key}`).click();
  const record = recordOf(page);
  await record
    .locator(".card-pointer-facts")
    .getByText(/^Asked .+ · Answered .+ · /)
    .waitFor();
  await record
    .locator(".card-pointer-peek")
    .getByText("This fixture stores notes in notes.txt.")
    .waitFor();
  await record.getByRole("button", { name: "Show the card" }).click();
  const savedReply = card.getByLabel("Reply");
  await savedReply.fill("Continue please");
  await settled(page);
  await savedReply.press("Enter");
  await page.waitForFunction(async () => {
    const [task] = await window.aetheris.listTasks();
    return task.generation === 2 && task.state !== "interrupted";
  });
  await app.close();
});

async function checkTextarea(field: Locator) {
  const result = await field.evaluate((el: HTMLTextAreaElement) => {
    const style = getComputedStyle(el);
    return {
      padding: style.padding,
      rowsFit: el.clientHeight >= Math.floor(el.rows * Number.parseFloat(style.lineHeight)) + 20,
      resize: style.resize,
    };
  });
  assert.deepEqual(result, { padding: "10px 12px", rowsFit: true, resize: "vertical" });
}

async function checkAnswer(viewer: Locator) {
  await viewer.getByRole("heading", { name: "Note roles" }).waitFor();
  for (const selector of ["strong", "em", "ul > li", "code", "thead th", "tbody td"]) {
    assert.ok(await viewer.locator(selector).count(), selector);
  }
  assert.equal(await viewer.locator("a, img, script, input, [href], [src]").count(), 0);
  const text = await viewer.innerText();
  assert.match(text, /notes \(src\/notes.ts#L7\)/);
  assert.match(text, /unsafe preview/);
  assert.doesNotMatch(text, /fixture-secret|javascript:|\*\*|`save`|<img/);
}

test("desktop: safe Markdown in card, thread and record survives fullscreen and Close", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  assert.ok(await page.evaluate(() => window.aetheris.registerRepository()));
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.getByLabel("Message Xenon").fill("What does this app do?");
  await button("Send").click();
  const article = page.getByRole("article");
  const reader = article.locator(".hm-frame-body");
  const viewer = reader.locator(".answer-markdown");
  await checkAnswer(viewer);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(960, 640),
  );
  for (const selector of ["pre", ".answer-table"]) {
    assert.ok(
      await viewer.locator(selector).evaluate((el) => el.scrollWidth > el.clientWidth),
      selector,
    );
  }
  assert.ok(
    await reader.evaluate(
      (el) => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth,
    ),
  );
  const draft = reply(page);
  assert.equal(await draft.getAttribute("placeholder"), "Write a follow-up…");
  await draft.fill("**Keep** this draft");
  const node = await draft.elementHandle();
  await reader.evaluate((el) => {
    el.scrollTop = 125;
  });
  const stack = page.locator(".hm-stack");
  const waitMotion = () =>
    stack.evaluate(async (el) => {
      const animations = el.getAnimations();
      await Promise.all(animations.map((animation) => animation.finished));
      return animations.length;
    });
  await button("Expand cards").click();
  assert.equal(await waitMotion(), 1);
  assert.ok(
    await stack.evaluate((el) => el.clientWidth === innerWidth && el.clientHeight === innerHeight),
  );
  assert.ok(await reader.evaluate((el) => el.clientHeight > 180));
  assert.ok(await viewer.locator(".answer-table").evaluate((el) => el.clientHeight > 60));
  assert.ok(await viewer.locator("pre").evaluate((el) => el.clientHeight > 30));
  // Search opens over the expanded card, and its Esc leaves the stack as it was.
  await draft.focus();
  await page.keyboard.press("Meta+k");
  const search = page.getByRole("dialog", { name: "Search" });
  await search.waitFor();
  await page.keyboard.press("Escape");
  await search.waitFor({ state: "hidden" });
  assert.ok(await draft.evaluate((el) => el === document.activeElement));
  assert.ok(
    await stack.evaluate((el) => el.clientWidth === innerWidth && el.clientHeight === innerHeight),
  );
  await page.keyboard.press("Meta+.");
  assert.ok(await stack.evaluate((el) => el.contains(document.activeElement)));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 960);
  await page.keyboard.press("Escape");
  assert.equal(await waitMotion(), 1);
  assert.equal(await reader.evaluate((el) => el.scrollTop), 125);
  const end = await reader.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  await button("Expand cards").click();
  await waitMotion();
  await button("Restore cards").click();
  await waitMotion();
  assert.equal(await reader.evaluate((el) => el.scrollTop), end);
  await draft.focus();
  await page.keyboard.press("Escape");
  await button(/Reopen cards · 1/).waitFor();
  assert.equal(await article.count(), 0);
  await page.keyboard.press("Enter");
  assert.equal(await draft.inputValue(), "**Keep** this draft");
  assert.ok(await node.evaluate((el) => el === document.activeElement));
  await button("Chat").click();
  const thread = page.getByRole("complementary", { name: /Thread with/ });
  const switcher = page.getByRole("group", { name: "Card and Chat views" });
  await checkAnswer(thread.locator(".answer-markdown"));
  assert.equal(await reader.isVisible(), false);
  assert.equal(await thread.isVisible(), true);
  assert.equal(await draft.inputValue(), "**Keep** this draft");
  assert.equal(await article.getByRole("button", { name: "Finish task" }).isVisible(), true);
  const threadTop = await thread.evaluate((el) => {
    el.scrollTop = 70;
    return el.scrollTop;
  });
  assert.ok(threadTop > 0);
  await switcher.getByRole("button", { name: "Card", exact: true }).click();
  assert.equal(await thread.isVisible(), false);
  assert.equal(await reader.evaluate((el) => el.scrollTop), end);
  await switcher.getByRole("button", { name: "Chat", exact: true }).press("Space");
  assert.equal(await thread.evaluate((el) => el.scrollTop), threadTop);
  await page.getByRole("tab", { name: "List" }).click();
  await button("Close cards").click();
  await button(/Reopen cards/).click();
  await page.getByRole("tab", { name: "List", selected: true }).waitFor();
  await page.getByRole("tab", { name: "Stack" }).click();
  assert.equal(await draft.inputValue(), "**Keep** this draft");
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /What does this app do/ })
    .click();
  // The record previews the answer without duplicating the full-size viewer or reply form.
  const record = recordOf(page);
  await record.getByRole("button", { name: "Show the card" }).waitFor();
  const preview = record.locator(".card-pointer-peek");
  await checkAnswer(preview.locator(".answer-markdown"));
  assert.ok(await preview.evaluate((el) => el.scrollHeight > el.clientHeight));
  assert.equal(await record.getByText("Latest message").count(), 0);
  assert.equal(await record.getByLabel("Reply", { exact: false }).count(), 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button("Expand cards").click();
  assert.equal(await waitMotion(), 0);
  await button("Restore cards").click();
  assert.equal(await waitMotion(), 0);
  await button("Close cards").click();
  await button(/Reopen cards · 2/).click();
  assert.ok(!requests.some((url) => url.includes("example.invalid")));
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
});

test("desktop: stopped discovery cannot launch a question and failed launches show the cause", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  await page.evaluate(() => window.aetheris.registerRepository());
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("connections:discover");
    ipcMain.removeHandler("tasks:start");
    const state = Object.assign(globalThis, { starts: 0 });
    const connections = [
      {
        options: [
          {
            backend: "pi",
            roles: ["worker"],
            model: "demo",
            provider: "offline",
            account: "fixture",
          },
        ],
      },
    ];
    const discovering = new Promise<void>((ready) => {
      const gate = new Promise<void>((resolve) =>
        Object.assign(globalThis, { releaseDiscovery: resolve }),
      );
      ipcMain.handle("connections:discover", async () => {
        ready();
        await gate;
        return connections;
      });
    });
    Object.assign(globalThis, { discovering });
    ipcMain.handle("tasks:start", () => {
      state.starts++;
      throw new Error("Reconnect the worker.");
    });
  });
  const input = page.getByLabel("Message Xenon");
  await input.fill("What does this app do?");
  await input.press("Enter");
  await app.evaluate("globalThis.discovering");
  await button("Stop Xenon").click();
  await app.evaluate("globalThis.releaseDiscovery()");
  await input.fill("What does this app do?");
  await input.press("Enter");
  await page.locator(".hm-reply[role=alert]", { hasText: "Reconnect the worker." }).waitFor();
  assert.equal(await app.evaluate("globalThis.starts"), 1);
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 0);
});

test("desktop: a Forge proposal waits for Start and keeps workflow mode", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  await page.evaluate(() => window.aetheris.registerRepository());
  const input = page.getByLabel("Message Xenon");
  await input.fill("Add notes with Forge");
  await input.press("Enter");
  const card = page.getByLabel("Proposal from Xenon");
  await card.waitFor();
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 0);
  await card.getByRole("button", { name: "Start", exact: true }).click();
  await card.waitFor({ state: "hidden" });
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(
    tasks.map((t) => [t.backend, t.mode, t.readOnly]),
    [["claude", "forge", false]],
  );
  await app.close();
});

const homeSizes = [
  { width: 1440, height: 900 },
  { width: 1100, height: 760 },
  { width: 960, height: 640 },
];

async function checkComposer(page: Page) {
  const column = await page.locator(".hm-center").boundingBox();
  const pill = await page.locator(".hm-pill").boundingBox();
  assert.ok(column && pill);
  assert.ok(Math.abs(column.x + column.width / 2 - pill.x - pill.width / 2) <= 1);
  assert.equal(pill.width, Math.min(600, column.width));
  assert.equal(pill.height, 46);
  assert.ok(pill.y >= 0 && pill.y + pill.height <= (await page.evaluate(() => innerHeight)));
  const input = await page.getByLabel("Message Xenon").boundingBox();
  assert.ok(input && input.width > 60 && input.y + input.height / 2 === pill.y + 23);
}

test("desktop: Use findings opens an editable draft, then Pi Forge waits for approval", {
  timeout: 45000,
}, async (t) => {
  const { profile, project } = gitFixture(t);
  const before = git(project, "status", "--porcelain");
  const { page, button } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_PI_FORGE: "1",
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() =>
    window.aetheris.setSetting({
      key: "workerModel",
      value: { backend: "claude", model: "demo", provider: "offline", account: "fixture" },
    }),
  );
  const key = await askQuestion(page, button);
  const answer = page.getByRole("article", { name: `${key} check-in` });
  const useFindings = answer.getByRole("button", { name: "Use findings" });
  await useFindings.waitFor();
  const original = (await page.evaluate(() => window.aetheris.listTasks()))[0];
  assert.ok(original?.readOnly);
  for (const [index, size] of homeSizes.entries()) {
    await page.setViewportSize(size);
    await useFindings.waitFor();
    assert.ok(await hitsInside(page, await centre(useFindings), ".hm-answer-actions button"));
    await answer.getByRole("button", { name: `Open ${key}` }).press("Tab");
    assert.ok(await useFindings.evaluate((el) => el.matches(":focus-visible")));
    await captureCardFooter(page, "findings-answer");
    await useFindings.press("Enter");
    const form = draftForm(page);
    await form.getByRole("heading", { name: `Continue ${key}` }).waitFor();
    const body = form.getByLabel("Brief");
    const prefilling = await body.inputValue();
    assert.match(
      prefilling,
      /^\n\nQuestion:\nWhat does this app do\?\n\nFindings \(reference only\):\nThis fixture stores notes in notes.txt\./,
    );
    assert.doesNotMatch(prefilling, /fixture-secret|javascript:|example\.invalid|<img|\*\*Reader/);
    assert.ok(await form.getByLabel("Repository").isDisabled());
    assert.ok(await form.getByLabel("Base branch, tag or commit").isDisabled());
    assert.equal(
      await form.getByLabel("Base branch, tag or commit").inputValue(),
      git(project, "rev-parse", "HEAD"),
    );
    assert.equal(await form.getByLabel("Worker").inputValue(), "pi");
    assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 1);
    assert.equal(git(project, "worktree", "list").split("\n").length, 2);
    const workflow = form.getByRole("group", { name: "Workflow" });
    const ordinary = workflow.getByRole("radio", { name: "Ordinary" });
    const forge = workflow.getByRole("radio", { name: "Forge" });
    await ordinary.waitFor();
    assert.ok(await ordinary.isChecked());
    await ordinary.press("ArrowRight");
    assert.ok(await forge.isChecked());
    assert.ok(await forge.evaluate((el) => el.matches(":focus-visible")));
    await workflow.locator(".seg").scrollIntoViewIfNeeded();
    assert.ok(await hitsInside(page, await centre(ordinary), ".workflow .seg"));
    assert.ok(await hitsInside(page, await centre(forge), ".workflow .seg"));
    const discard = form.getByRole("button", { name: "Discard" });
    const start = form.getByRole("button", { name: "Start task" });
    assert.ok(await hitsInside(page, await centre(start), ".hm-frame-foot button"));
    assert.ok(await hitsInside(page, await centre(discard), ".hm-frame-foot button"));
    await captureCardFooter(page, "findings-draft");
    if (index < homeSizes.length - 1) {
      await discard.click();
      await form.waitFor({ state: "hidden" });
      continue;
    }
    await form.getByRole("button", { name: "Refresh connections" }).click();
    await forge.waitFor();
    assert.ok(await forge.isChecked());
    // Findings alone cannot start, and the cursor waits above them.
    await form
      .getByRole("status")
      .filter({ hasText: "Write what to change above the findings." })
      .waitFor();
    assert.ok(await start.isDisabled());
    assert.equal(await body.evaluate((el: HTMLTextAreaElement) => el.selectionStart), 0);
    // New task opens blank beside the findings draft, with the cursor in Brief.
    await body.fill(`Keep the dates${prefilling}`);
    await button("Hide").click();
    await button("New task").click();
    await form.getByRole("heading", { name: "New task" }).waitFor();
    assert.equal(await body.inputValue(), "");
    assert.ok(await body.evaluate((el) => el === document.activeElement));
    await page.waitForFunction(
      () => document.querySelector<HTMLSelectElement>(".new-task select")?.value,
    );
    await form.getByRole("status").filter({ hasText: "Write a brief." }).waitFor();
    await discard.click();
    // Use findings again brings the same draft back with the words kept.
    await useFindings.click();
    await form.getByRole("heading", { name: `Continue ${key}` }).waitFor();
    assert.equal(await body.inputValue(), `Keep the dates${prefilling}`);
    await body.fill("Preserve the note dates\n\nFindings (reference only):\nEdited reference");
    await start.click();
    await form.waitFor({ state: "hidden" });
  }
  const approve = button("Approve plan");
  await approve.waitFor();
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(tasks.length, 1);
  const [editing] = tasks;
  assert.equal(editing.id, original.id);
  assert.equal(editing.key, key);
  assert.equal(editing.crew, original.crew);
  assert.equal(editing.originTaskId, undefined);
  assert.equal(editing.readOnly, false);
  assert.equal(editing.generation, original.generation + 1);
  assert.equal(editing.backend, "pi");
  assert.equal(editing.mode, "forge");
  assert.equal(
    editing.brief,
    "Preserve the note dates\n\nFindings (reference only):\nEdited reference",
  );
  assert.notEqual(
    editing.conversation?.session.sessionId,
    original.conversation?.session.sessionId,
  );
  assert.equal(editing.workflow?.helpers.length ?? 0, 0);
  assert.equal(git(project, "worktree", "list").split("\n").length, 2);
  assert.equal(await page.getByRole("article", { name: `${key} check-in` }).count(), 0);
  await captureCardFooter(page, "pi-plan");
  await approve.click();
  await button(/^Allow$/).click();
  await until(page, ([task]) => task?.workflow?.delivery?.status === "verified");
  const [completed] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(completed.workflow?.helpers.filter(({ name }) => name === "Ship Plan").length, 1);
  const questionWorktree = join(profile, "worktrees", original.id);
  // The task's one worktree now holds the delivered edit; only the fixture's plan files remain.
  assert.equal(git(questionWorktree, "status", "--porcelain", "--ignored"), "!! .plans/");
  assert.equal(git(questionWorktree, "show", "HEAD:notes.txt"), "Updated notes");
  assert.equal(git(project, "status", "--porcelain"), before);
  await captureCardFooter(page, "pi-delivery");
});

test("desktop: unavailable Forge stays selected through More options until switched to Ordinary", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page } = await launchWorkflow(t, project, profile, { AETHERIS_FIXTURE_NO_WORKFLOW: "1" });
  await page.setViewportSize({ width: 960, height: 640 });
  await page.locator(".hm-input:enabled").waitFor();
  await page.evaluate(() => window.aetheris.registerRepository());
  const input = page.getByLabel("Message Xenon");
  await input.fill("Add notes with Forge");
  await input.press("Enter");
  const proposal = page.getByRole("article", { name: "Proposal from Xenon" });
  const forge = proposal.getByRole("radio", { name: "Forge" });
  await proposal.getByText("No connected worker supports Forge.").waitFor();
  assert.ok(await forge.isChecked());
  assert.ok(await forge.isDisabled());
  assert.ok(await proposal.getByRole("button", { name: "Start", exact: true }).isDisabled());
  await captureCardFooter(page, "proposal-forge-unavailable");
  await proposal.getByLabel("Proposed work").fill("Keep these edits");
  await proposal.getByRole("button", { name: "More options" }).click();
  const form = draftForm(page);
  assert.equal(await form.getByLabel("Brief").inputValue(), "Keep these edits");
  await form.getByText("No connected worker supports Forge.").waitFor();
  assert.ok(await form.getByRole("radio", { name: "Forge" }).isChecked());
  const start = form.getByRole("button", { name: "Start task" });
  assert.ok(await start.isDisabled());
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 0);
  await form.getByRole("radio", { name: "Ordinary" }).check();
  await start.click();
  await form.waitFor({ state: "hidden" });
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(task.mode, "ordinary");
  assert.equal(task.brief, "Keep these edits");
});

test("desktop: Home centers chat with both rails visible or hidden", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Check placement", "pi");
  await page.locator(".hm-rail-left").waitFor();
  await page.locator(".hm-rail-right").waitFor();
  for (const size of homeSizes) {
    await page.setViewportSize(size);
    await checkComposer(page);
    await page.keyboard.press("Control+.");
    await page.locator(".hm-rail").first().waitFor({ state: "hidden" });
    await checkComposer(page);
    await page.keyboard.press("Control+.");
    await page.locator(".hm-rail-right").waitFor();
  }
});

test("desktop: hidden side panels come back from Home's button or the Settings switch", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  const show = button("Show panels");
  await page.getByRole("heading", { name: "What should the crew work on?" }).waitFor();
  await page.keyboard.press("Control+.");
  await page.waitForFunction(async () => {
    const panels = (await window.aetheris.getSetting("panels")) as { railsHidden?: boolean };
    return panels?.railsHidden === true;
  });
  // Nothing to show on the first run.
  assert.equal(await show.count(), 0);
  await page.keyboard.press("Control+.");

  await startFrom(page, button, "Check the panels", "pi");
  await page.locator(".hm-rail-right").waitFor();
  assert.equal(await show.count(), 0);
  await page.keyboard.press("Control+.");
  await show.waitFor();
  await page.reload();
  await show.waitFor();
  assert.equal(await page.locator(".hm-rail").count(), 0);
  // It fits the top bar beside the opened project picker at the smallest window.
  await page.setViewportSize({ width: 960, height: 640 });
  await button(/^All projects:/).click();
  const bar = page.locator(".hm-top");
  assert.equal(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await auditControls(page);
  await capture("show-panels", page);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  await settings.getByRole("tab", { name: "Panels" }).click();
  const side = settings.getByRole("switch", { name: "Side panels" });
  assert.equal(await side.isChecked(), false);
  await capture("panels-settings", page);
  await side.check();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  await page.locator(".hm-rail-right").waitFor();
  assert.equal(await show.count(), 0);

  await page.keyboard.press("Control+.");
  await show.click();
  await page.locator(".hm-rail-right").waitFor();
  await show.waitFor({ state: "detached" });
  // Focus lands on the message box, not on the page.
  await page.waitForFunction(() => document.activeElement?.matches(".hm-input"));
  await page.waitForFunction(async () => {
    const panels = (await window.aetheris.getSetting("panels")) as { railsHidden?: boolean };
    return panels?.railsHidden === false;
  });
  await app.close();
});

test("desktop: Home keeps the chat at the window centre with one rail", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Check one rail", "pi");
  // Activity lines do not survive a reload, so the Tasks panel alone fills the one rail.
  const layouts: [string[], string[], string, string][] = [
    [[], ["tasks"], ".hm-rail-right", ".hm-rail-left"],
    [["tasks"], [], ".hm-rail-left", ".hm-rail-right"],
  ];
  for (const [left, right, shown, gone] of layouts) {
    await page.evaluate((value) => window.aetheris.setSetting({ key: "panels", value }), {
      left,
      right,
      hidden: ["activity"],
    });
    await page.reload();
    await page.locator(shown).waitFor();
    await page.locator(gone).waitFor({ state: "detached" });
    for (const size of homeSizes) {
      await page.setViewportSize(size);
      await checkComposer(page);
      const pill = await page.locator(".hm-pill").boundingBox();
      assert.ok(pill);
      assert.ok(Math.abs(pill.x + pill.width / 2 - size.width / 2) <= 1);
    }
  }
});

test("desktop: with the remote gone, New task says it started from the last fetched commit", async (t) => {
  const { profile, project } = gitFixture(t);
  const { remote } = localRemote(project);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await button("New task").click();
  await button("Register…").click();
  const base = page.getByLabel("Base branch, tag or commit");
  await page.waitForFunction(
    () => document.querySelector<HTMLInputElement>(".new-task input")?.value === "main",
  );
  assert.equal(await base.getAttribute("placeholder"), "main");
  // The network goes away only now: the working branch was found at registration.
  renameSync(remote, `${remote} gone`);
  await page.getByLabel("Brief").fill("Check the notes");
  await page.getByLabel("Worker").selectOption("antigravity");
  await button("Start task").click();
  const note = "Could not fetch from the remote. Started from the last fetched main.";
  await until(page, (all) => all.length === 1);
  const [started] = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(started.start, { branch: "main", from: "last-fetched" });
  const card = page.getByRole("article", { name: `${started.key} check-in` });
  await card.getByText(note).waitFor();
  await page
    .getByRole("region", { name: "Activity" })
    .getByText(`started. ${note}`, { exact: false })
    .waitFor();
  await card.getByRole("button", { name: `Open ${started.key}` }).click();
  await recordOf(page).getByText(note).waitFor();
  await app.close();
});

// A paste as the system would deliver it: the box reads it from the event.
const pasteInto = (box: Locator, text: string) =>
  box.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    element.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  }, text);

test("desktop: a pasted ticket is a chip that survives a relaunch and reaches the worker whole", async (t) => {
  const { profile, project } = gitFixture(t);
  const ticket = [
    "Fix the export <button>",
    "https://tickets.example.com/browse/PAY-1204",
    "/Users/someone/work/payroll/src/export.ts",
    ...Array.from({ length: 40 }, (_, i) => `Step ${i}: open the report and export it.`),
  ].join("\n");
  const first = await launchWorkflow(t, project, profile);
  await first.button(/^Register a repository/).click();
  let box = first.page.getByLabel("Message Xenon");
  await first.page.locator(".hm-input:enabled").waitFor();
  // Shift+Enter adds a line and sends nothing.
  await box.fill("one");
  await box.press("Shift+Enter");
  assert.equal(await box.inputValue(), "one\n");
  assert.equal(await first.page.locator(".hm-turn").count(), 0);
  await box.fill("");

  await pasteInto(box, "x".repeat(40_001));
  await first.page
    .getByRole("alert")
    .getByText("Too long by 1 characters. The limit is 40,000. Nothing was sent.")
    .waitFor();
  assert.ok(await first.button("Send").isDisabled());
  await box.press("Enter");
  assert.equal(await first.page.locator(".hm-turn").count(), 0);
  await first.button("Remove paste 1").click();
  await first.page.getByText("Too long by").waitFor({ state: "hidden" });

  // CRLF from another system becomes plain line breaks.
  await pasteInto(box, ticket.replaceAll("\n", "\r\n"));
  await first.page
    .getByText(`43 lines, ${ticket.length.toLocaleString("en-US")} characters`)
    .waitFor();
  assert.equal(await box.inputValue(), "");
  await box.fill("add the export");
  await first.app.close();

  const { app, page, button } = await launchWorkflow(t, project, profile);
  box = page.getByLabel("Message Xenon");
  await page.locator(".hm-input:enabled").waitFor();
  await button("Remove paste 1").waitFor();
  assert.equal(await box.inputValue(), "add the export");
  await box.press("Enter");
  const card = page.getByRole("article", { name: "Proposal from Xenon" });
  await card.getByRole("button", { name: "Start" }).click();
  await until(page, (all) => all.length === 1);
  const [started] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(
    started.brief,
    `Add what the message asks in ${started.repository}.\n\nThe user's own message:\n\nadd the export\n\n${ticket}`,
  );
  await app.close();
});

test("desktop: a refused folder gives one reason everywhere, and Start Git Here starts it", {
  timeout: 45000,
}, async (t) => {
  const { profile, project } = gitFixture(t);
  git(project, "branch", "development");
  const [home, plain, full] = ["home", "plain", "full"].map((name) => {
    const path = join(dirname(profile), name);
    mkdirSync(path);
    return path;
  });
  writeFileSync(join(full, "notes.txt"), "mine");
  // A home of its own, so no Git setting of this machine takes part.
  const { app, page, button } = await launchWorkflow(t, plain, profile, { HOME: home });
  type Box = { message: string; detail?: string; buttons?: string[]; defaultId?: number };
  await app.evaluate(({ dialog }) => {
    const seen = { boxes: [] as unknown[], response: 1 };
    Object.assign(globalThis, { seen });
    dialog.showMessageBox = async (...args: unknown[]) => {
      seen.boxes.push(args.at(-1));
      return { response: seen.response, checkboxChecked: false };
    };
  });
  const boxes = async (count: number) => {
    for (let i = 0; i < 100; i++) {
      const all = await app.evaluate(
        () => (globalThis as unknown as { seen: { boxes: unknown[] } }).seen.boxes,
      );
      if (all.length >= count) return all as Box[];
      await page.waitForTimeout(50);
    }
    assert.fail("The box never came.");
  };
  const choose = (path: string, response: number) =>
    app.evaluate(
      ({ dialog }, [path, response]) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path as string] });
        (globalThis as unknown as { seen: { response: number } }).seen.response =
          response as number;
      },
      [path, response],
    );
  const registered = () => page.evaluate(() => window.aetheris.listRepositories());

  // First run, Settings and New task.
  await button(/^Register a repository/).click();
  await boxes(1);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Repositories" }).click();
  await button("Register…").click();
  await boxes(2);
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.keyboard.press("Escape");
  await button("New task by hand").click();
  await button("Register…").click();
  const [first, ...others] = await boxes(3);
  assert.equal(first.message, 'Can\'t register "plain"');
  assert.equal(first.detail, "This folder is not a Git repository.");
  assert.deepEqual(first.buttons, ["Start Git Here", "Cancel"]);
  assert.equal(first.defaultId, 1);
  assert.deepEqual(others, [first, first]);
  assert.deepEqual(await registered(), []);

  // An empty folder gets an empty commit and no second box.
  await choose(plain, 0);
  await button("Register…").click();
  await page.waitForFunction(
    () => document.querySelector<HTMLSelectElement>(".new-task select")?.value,
  );
  assert.equal((await boxes(4)).length, 4);
  assert.equal(git(plain, "log", "--format=%s"), "Initial commit");

  // A folder with files gets no commit, and is told so.
  await choose(full, 0);
  await button("Register…").click();
  const said = (await boxes(6))[5];
  assert.equal(said.message, 'Git is started in "full".');
  assert.match(said.detail ?? "", /^Commit your files before you start a task\./);
  await until(page, () => true);
  assert.equal(git(full, "status", "--porcelain"), "?? notes.txt");

  // The working branch is set in Settings.
  await choose(project, 1);
  await button("Register…").click();
  await page.waitForFunction(async () => (await window.aetheris.listRepositories()).length === 3);
  await button("Discard").click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Repositories" }).click();
  const field = page.getByLabel("Working branch of Sample project");
  const save = button("Save branch of Sample project");
  assert.ok(await save.isDisabled());
  await field.fill("nowhere");
  await save.click();
  await page
    .getByRole("alert")
    .getByText('There is no branch "nowhere" in this repository.', { exact: true })
    .waitFor();
  await field.fill("development");
  await field.press("Enter");
  await page.waitForFunction(async () =>
    (await window.aetheris.listRepositories()).some((r) => r.branch === "development"),
  );
  await app.close();
});

test("desktop: New task opens on a repository whose remote is still asked, and keeps a typed base", async (t) => {
  const { profile, project } = gitFixture(t);
  const sockets: Socket[] = [];
  const server = createServer((socket) => sockets.push(socket));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  git(project, "remote", "add", "origin", `http://127.0.0.1:${port}/x.git`);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  const form = page.getByRole("form", { name: "New task" });
  const repository = form.getByLabel("Repository");
  const base = form.getByLabel("Base branch, tag or commit");
  await button("New task by hand").click();
  await button("Register…").click();
  // The remote has not answered yet, and the repository can already be picked.
  await repository.selectOption({ label: "Sample project" });
  await base.fill("baseline");
  await button("Discard").click();
  await button("New task").click();
  await repository
    .locator("option:checked", { hasText: "Sample project" })
    .waitFor({ state: "attached" });
  // The same while the form that registers stays open.
  await button("Register…").click();
  await base.fill("baseline");
  for (let i = 0; i < 100 && sockets.length < 2; i++) await page.waitForTimeout(50);
  assert.equal(sockets.length, 2);
  for (const socket of sockets) socket.destroy();
  await page.waitForTimeout(1500);
  assert.equal(await base.inputValue(), "baseline");

  // Another repository picked while the remote is asked is not replaced.
  const other = join(profile, "other");
  mkdirSync(other);
  git(other, "init", "-q", "-b", "main");
  git(other, "config", "user.name", "Fixture");
  git(other, "config", "user.email", "fixture@example.invalid");
  git(other, "commit", "-qm", "Initial", "--allow-empty");
  git(other, "remote", "add", "origin", `http://127.0.0.1:${port}/x.git`);
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, other);
  const picked = () => repository.locator("option:checked").textContent();
  const registerOther = async (meanwhile: () => Promise<void>) => {
    const asked = sockets.length;
    await button("Register…").click();
    await repository.locator("option", { hasText: "other" }).waitFor({ state: "attached" });
    await meanwhile();
    for (let i = 0; i < 100 && sockets.length === asked; i++) await page.waitForTimeout(50);
    assert.equal(sockets.length, asked + 1);
    for (const socket of sockets) socket.destroy();
    await page.waitForTimeout(1500);
  };
  await registerOther(async () => {
    await repository.selectOption({ label: "other" });
    await repository.selectOption({ label: "Sample project" });
    await base.fill("baseline");
  });
  assert.equal(await picked(), "Sample project");
  assert.equal(await base.inputValue(), "baseline");
  // Without a pick the form takes the registered one, and drops the base typed for the last one.
  await registerOther(() => base.fill("baseline"));
  assert.equal(await picked(), "other");
  assert.equal(await base.inputValue(), "");
  await app.close();
});

test("desktop: first run shows the register step and registering leaves it", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile);
  await page.getByRole("heading", { name: "What should the crew work on?" }).waitFor();
  const model = "claude-sonnet-4-20250514";
  await app.evaluate(({ ipcMain }, model) => {
    ipcMain.removeHandler("briefing:models");
    ipcMain.handle("briefing:models", () => [
      { model, account: "fixture", provider: "offline", backend: "claude", label: model },
    ]);
  }, model);
  await page.reload();
  await page.locator(`.hm-pill-model[title="${model}"]`).waitFor();
  await page.getByRole("heading", { name: "What should the crew work on?" }).waitFor();
  assert.equal(await page.getByRole("complementary").count(), 0);
  assert.equal(await page.getByRole("button", { name: /^All projects/ }).count(), 0);
  const send = page.getByRole("button", { name: "Send" });
  await page.locator(".hm-input:enabled").waitFor();
  assert.ok(await send.isDisabled());
  assert.equal(await send.evaluate((el) => getComputedStyle(el).opacity), "1");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const size of homeSizes) {
    await page.setViewportSize(size);
    await checkComposer(page);
    const children = await page
      .locator(".hm-firstrun > *, .hm-pill")
      .evaluateAll((elements) => elements.map((el) => el.getBoundingClientRect().toJSON()));
    assert.equal(children.length, 5);
    for (const [i, rect] of children.entries()) {
      if (i) assert.ok(rect.top >= children[i - 1].bottom);
    }
    assert.ok(
      await page.locator("textarea.hm-input").evaluate((input: HTMLTextAreaElement) => {
        const context = document.createElement("canvas").getContext("2d");
        if (!context) return false;
        context.font = getComputedStyle(input).font;
        return context.measureText(input.placeholder).width <= input.clientWidth - 12;
      }),
    );
  }
  assert.equal(
    await page.getByLabel("Message Xenon").getAttribute("placeholder"),
    "Ask Xenon anything, or register a repository to start work",
  );
  await page.getByRole("button", { name: /^Register a repository/ }).click();
  await page
    .getByRole("heading", { name: "What should the crew work on?" })
    .waitFor({ state: "hidden" });
  assert.equal(await page.getByLabel("Message Xenon").getAttribute("placeholder"), "Ask Xenon");
  await app.close();
});

test("desktop: project picker supports keyboard, pointer, dismissal and long names", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const name = "long-repository-name-".repeat(5);
  const long = join(dirname(projects[0]), name);
  renameSync(projects[1], long);
  const { app, page, button } = await launchWorkflow(t, projects[0], profile);
  await button(/^Register a repository/).click();
  await button(/^All projects:/).waitFor();
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, long);
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.reload();
  await page.setViewportSize(homeSizes[2]);
  await button(/^All projects:/).click();
  await button(/^alpha:/).click();
  const picker = page.getByRole("combobox", { name: "Project" });
  await page.locator('.hm-chip[title="alpha"]').waitFor();
  const input = page.getByLabel("Message Xenon");
  await input.fill("Unsent message");
  await picker.press("Space");
  await page.locator(".hm-chip:open").waitFor();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  assert.equal(await picker.inputValue(), "");
  await picker.click();
  const option = page.getByRole("option", { name });
  await option.waitFor();
  await option.click();
  assert.equal(await picker.inputValue(), repository.id);
  assert.equal(await picker.getAttribute("title"), name);
  assert.ok(await picker.evaluate((el) => el.clientWidth <= 150));
  await checkComposer(page);
  // Hidden rails add "Show panels" to a top bar that already holds the long name.
  await page.keyboard.press("Control+.");
  await button("Show panels").waitFor();
  assert.equal(
    await page.locator(".hm-top").evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  );
  await capture("long-names", page);
  await button("Show panels").click();
  await picker.click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Escape");
  await page.locator(".hm-chip:open").waitFor({ state: "hidden" });
  assert.equal(await picker.inputValue(), repository.id);
  await picker.click();
  await input.click();
  await page.locator(".hm-chip:open").waitFor({ state: "hidden" });
  assert.equal(await input.inputValue(), "Unsent message");
  assert.equal(await page.locator(".hm-turn").count(), 0);
});

test("desktop: Xenon shows the provider message without Electron error prefixes", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("firstmate:ask");
    ipcMain.handle("firstmate:ask", () => {
      throw new Error("Claude’s usage limit was reached. Try again later.");
    });
  });
  const input = page.getByLabel("Message Xenon");
  await input.fill("what is this app");
  await input.press("Enter");
  const alert = page.locator(".hm-reply[role=alert]");
  await alert.waitFor({ timeout: 5000 });
  assert.equal(
    (await alert.innerText()).replace(/^Xe\s*/, "").trim(),
    "Claude’s usage limit was reached. Try again later.",
  );
  assert.equal(await page.getByRole("button", { name: "Read code" }).count(), 0);
});

test("desktop: Xenon can stop, then show a long answer above a reachable composer", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.locator(".hm-input:enabled").waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("firstmate:ask");
    ipcMain.handle("firstmate:ask", (_, { question }) => {
      if (question === "wait") return new Promise(() => {});
      if (question === "follow-up") return { answer: "Short reply", citations: [] };
      return { answer: "A long answer. ".repeat(200) + question, citations: [] };
    });
  });
  const input = page.getByLabel("Message Xenon");
  await input.fill("wait");
  await input.press("Enter");
  await button("Stop Xenon").waitFor();
  await button("Stop Xenon").click();
  assert.equal(await page.locator(".hm-turn").count(), 0);
  const history = page.locator(".hm-turns");
  const latest = history.locator(".hm-reply").last();
  for (const size of homeSizes) {
    await page.setViewportSize(size);
    await input.fill(String(size.width));
    await input.press("Enter");
    await page.locator(".hm-reply", { hasText: String(size.width) }).waitFor();
    await checkComposer(page);
    const box = await history.boundingBox();
    const reply = await latest.boundingBox();
    assert.ok(box && reply && reply.height > box.height);
    assert.ok(Math.abs(reply.y + reply.height - box.y - box.height) <= 1);
    await history.evaluate((el) => el.scrollBy(0, -el.scrollHeight));
    const oldest = await history.locator(".hm-ask").first().boundingBox();
    assert.ok(oldest && Math.abs(oldest.y - box.y) <= 1);
  }
  await page.setViewportSize(homeSizes[0]);
  await input.fill("follow-up");
  await input.press("Enter");
  await page.getByText("Short reply").waitFor();
  await page.setViewportSize(homeSizes[2]);
  const box = await history.boundingBox();
  const reply = await latest.boundingBox();
  assert.ok(box && reply && reply.y >= box.y && reply.y + reply.height <= box.y + box.height + 1);
  await history.evaluate((el) => el.scrollBy(0, -250));
  await page.setViewportSize(homeSizes[1]);
  const resized = await history.boundingBox();
  const scrolled = await latest.boundingBox();
  assert.ok(resized && scrolled && scrolled.y > resized.y + resized.height);
});

test("desktop: without a First Mate model the chat bar is disabled and offers Choose a model", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_NO_FIRST_MATE: "1",
  });
  await page.getByText(/no First Mate model is signed in/).waitFor();
  assert.equal(await page.getByLabel("Message Xenon").isDisabled(), true);
  assert.ok(await page.getByRole("combobox", { name: "Project" }).isDisabled());
  assert.ok(await page.getByRole("button", { name: "Send" }).isDisabled());
  for (const size of homeSizes) {
    await page.setViewportSize(size);
    await checkComposer(page);
  }
  // No registry and no task: the first-run screen shows even without a model.
  await page.getByRole("heading", { name: "What should the crew work on?" }).waitFor();
  await page.getByRole("button", { name: "Choose a model" }).click();
  assert.equal(
    await page.getByRole("tab", { name: "Models" }).getAttribute("aria-selected"),
    "true",
  );
  await page.getByRole("combobox", { name: "First Mate model" }).waitFor();
  await app.close();
});

test("desktop: focus, labels Off and panel order survive an app restart", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const first = await launchWorkflow(t, projects[0], profile);
  const { app, page } = first;
  await page.getByRole("button", { name: "New task" }).waitFor();
  await page.evaluate(() => window.aetheris.discover());
  const ids: string[] = [];
  for (const project of projects.slice(0, 2)) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, project);
    const repository = await page.evaluate(() => window.aetheris.registerRepository());
    assert.ok(repository);
    ids.push(repository.id);
  }
  for (const [brief, repositoryId] of [
    ["Alpha one", ids[0]],
    ["Beta one", ids[1]],
  ]) {
    await page.evaluate((details) => window.aetheris.startTask(details), {
      account: "fixture",
      provider: "offline",
      model: "demo",
      base: "main",
      backend: "pi",
      brief,
      repositoryId,
    } as const);
  }
  const labels = page.locator(".hm-crew-lbl");
  await labels.first().waitFor({ state: "attached" });

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  await settings.getByRole("button", { name: "Task key", exact: true }).click();
  assert.match(await settings.locator(".st-preview").innerText(), /PAY-3/);
  await settings.getByRole("button", { name: "Off", exact: true }).click();
  assert.equal(await settings.locator(".st-preview").innerText(), "Xe");
  await settings.getByRole("tab", { name: "Panels" }).click();
  await settings.getByRole("button", { name: "Move Tasks to the left rail" }).click();
  await settings.getByRole("button", { name: "Back" }).click();
  await page.getByRole("button", { name: /^All projects:/ }).click();
  await page.getByRole("button", { name: /^beta:/ }).click();
  await labels.first().waitFor({ state: "detached" });
  await app.close();

  const { page: again } = await launchWorkflow(t, projects[0], profile);
  await again.getByRole("button", { name: "New task" }).waitFor();
  await again.getByRole("button", { name: /^beta:/, pressed: true }).waitFor();
  const left = again.getByRole("complementary", { name: "Left rail" });
  await left.getByRole("region", { name: "Tasks" }).waitFor();
  assert.equal(await again.locator(".hm-crew-lbl").count(), 0);
  await again.getByRole("button", { name: "Settings", exact: true }).click();
  await again.getByRole("tab", { name: "Panels" }).click();
  await again.getByRole("button", { name: "Move Tasks to the right rail" }).waitFor();
});

async function startFrom(
  page: Page,
  button: (name: string | RegExp) => Locator,
  brief: string,
  backend: string,
  workflow?: string,
) {
  await button("New task").click();
  const register = button("Register…");
  if (await register.count()) await register.click();
  await page.getByLabel("Brief").fill(brief);
  await page.getByLabel("Worker").selectOption(backend);
  if (workflow) {
    await page
      .getByRole("group", { name: "Workflow", exact: true })
      .getByRole("radio", { name: workflow === "forge" ? /Forge/ : /Ordinary/ })
      .check();
  }
  await button("Start task").click();
  await page.getByRole("form", { name: "New task" }).waitFor({ state: "hidden" });
}

const reply = (page: Page) => page.getByRole("article").getByLabel(/^Reply to /);

/** A card that just came to the front takes no click, submit or Enter for half a second. */
const settled = (page: Page) =>
  page.locator(".hm-stack-card[data-fresh]").waitFor({ state: "detached" });

/** An arrival waits behind the open card: page to it as the user would. */
async function pageTo(page: Page, card: Locator, turn = "Next card") {
  const next = page.getByRole("button", { name: turn });
  for (let i = 0; i < 50 && !(await card.isVisible()); i++) {
    if (await next.isEnabled()) await next.click();
    else await page.waitForTimeout(100);
  }
  await card.waitFor();
}

test("desktop: a card reply reaches the worker as its next prompt and revises the plan card", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  page.setDefaultTimeout(15000);
  await startFrom(page, button, "Prepare changes [pr]", "claude", "forge");
  const question = page.getByRole("article").filter({ hasText: "Should the notes retain" });
  await question.waitFor();
  await reply(page).fill("Keep the dates");
  await settled(page);
  await reply(page).press("Enter");
  const plan = page.getByRole("article").filter({ hasText: "Prompt: Keep the dates" });
  await plan.waitFor();
  assert.doesNotMatch(await plan.innerText(), /revised/);
  assert.equal(await page.getByRole("button", { name: "Request changes" }).count(), 0);
  assert.ok(await plan.getByRole("button", { name: "Send", exact: true }).isDisabled());
  await reply(page).fill("Use ISO dates");
  await plan.getByRole("button", { name: "Send", exact: true }).click();
  const revised = page.getByRole("article").filter({ hasText: "Prompt: Use ISO dates" });
  await revised.getByText(/revised/).waitFor();
  assert.equal(await reply(page).inputValue(), "");
  await reply(page).fill("Shorter");
  await revised.getByRole("button", { name: "Decline" }).click();
  const declined = page.getByRole("article").filter({ hasText: "show it again: Shorter" });
  await declined.waitFor();
  assert.equal(await reply(page).inputValue(), "");
  await declined.getByRole("button", { name: "Approve plan" }).click();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await until(page, (all) => !!all[0]?.conversation?.text.includes("What ships"));
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.doesNotMatch(task?.conversation?.text ?? "", /added:/);
  await page.getByRole("button", { name: "Chat" }).click();
  const thread = page.getByRole("complementary", { name: /^Thread with / });
  await thread.getByText("Use ISO dates", { exact: true }).waitFor();
  await thread.getByText("Shorter", { exact: true }).waitFor();
  await app.close();
});

test("desktop: the record sends, declines and approves a plan with words", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  page.setDefaultTimeout(15000);
  await startFrom(page, button, "Prepare changes [pr]", "claude", "forge");
  await reply(page).fill("Keep the dates");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await page.getByRole("button", { name: "Approve plan" }).waitFor();
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Prepare changes/ })
    .click();
  const record = recordOf(page);
  await record.getByRole("button", { name: "Session", exact: true }).click();
  const words = record.getByLabel("Reply to worker");
  const send = record.getByRole("button", { name: "Send", exact: true });
  assert.equal(await record.getByRole("button", { name: "Request changes" }).count(), 0);
  assert.ok(await send.isDisabled());
  await words.fill("Use ISO dates");
  await send.click();
  await record.locator(".decision").getByText("Prompt: Use ISO dates").waitFor();
  assert.equal(await words.inputValue(), "");
  await words.fill("Smaller");
  await record.getByRole("button", { name: "Decline" }).click();
  await record.locator(".decision").getByText("show it again: Smaller").waitFor();
  await words.fill("keep the old API");
  await record.getByRole("button", { name: "Approve plan" }).click();
  // The record moves on to the permission that arrives.
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await until(page, (all) => !!all[0]?.conversation?.text.includes("added: keep the old API"));
  await app.close();
});

const textLike =
  ".hm-tab, .hm-link, .hm-key, .hm-rail-link, .hm-crew-btn, .hm-chip-label, .hm-row, .hm-list-row, .hm-option, .hm-ptab, .hm-send, .hm-stop, .hm-resize-se, .switcher button, [role=tab], [role=radio], [role=checkbox]";

// Every filled control is 26 or 30 px tall (the chat bar's send and stop are 32) and every card is glass.
async function auditControls(page: Page) {
  // Entrance animations scale the card, which would skew every measured height.
  await page.evaluate(() =>
    Promise.all(
      (document.querySelector(".hm-stack")?.getAnimations({ subtree: true }) ?? [])
        // A looping animation never finishes.
        .filter((a) => a.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY)
        .map((a) => a.finished),
    ),
  );
  const found = {
    heights: await page.locator("button").evaluateAll(
      (els, skip) =>
        els
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && !el.matches(skip);
          })
          .map((el) => [
            el.textContent?.trim() || el.getAttribute("aria-label"),
            el.getBoundingClientRect().height,
          ]),
      textLike,
    ),
    glass: await page
      .locator(".hm-card, .hm-list, .hm-thread")
      .evaluateAll((els) =>
        els
          .filter((el) => el.getBoundingClientRect().width > 0)
          .map((el) => getComputedStyle(el).backdropFilter),
      ),
  };
  assert.ok(found.heights.length > 3);
  assert.deepEqual(
    found.heights.filter(([, h]) => h !== 26 && h !== 30),
    [],
    "every control is 26 or 30 px tall",
  );
  assert.ok(found.glass.every((f) => f.includes("blur(24px)")));
}

test("desktop: an ask forge task walks option and plan cards", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  const first = page.getByRole("article").filter({ hasText: "Question 1 of 2" });
  await first.waitFor();
  const keep = first.getByRole("radio", { name: /Keep/ });
  const [row, tag] = await Promise.all([
    keep.boundingBox(),
    keep.getByText("Recommended", { exact: true }).boundingBox(),
  ]);
  assert.ok(row && tag, "Keep row and its Recommended tag render");
  assert.ok(
    tag.x >= row.x &&
      tag.y >= row.y &&
      tag.x + tag.width <= row.x + row.width &&
      tag.y + tag.height <= row.y + row.height,
    "the Recommended tag sits inside its option row",
  );
  assert.equal(await first.getByText("Keep the dates?", { exact: true }).count(), 1);
  assert.equal(await first.locator('[aria-checked="true"]').count(), 0);
  await first.getByRole("radio", { name: /Keep/ }).click();
  await auditControls(page);
  assert.ok(await page.locator(".hm-card").count());
  // The header cluster sits inside the item, Chat is no longer a link, and one item has no peek edges.
  const item = await page.locator(".hm-stack-card").boundingBox();
  for (const name of ["Chat", "Expand cards", "Put aside"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    assert.ok(
      item && box && box.x >= item.x && box.x + box.width <= item.x + item.width,
      `${name} lies inside the item`,
    );
  }
  assert.equal(await page.locator(".hm-link.hm-chat, .hm-peek").count(), 0);
  await first.getByText("2026-12-16 → 2026-12-16").waitFor();
  await first.getByRole("button", { name: "Answer", exact: true }).click();
  const second = page.getByRole("article").filter({ hasText: "Question 2 of 2" });
  await second.waitFor();
  await second.getByRole("checkbox", { name: /Today/ }).click();
  await second.getByRole("checkbox", { name: /Archive/ }).click();
  await second.getByRole("button", { name: "Answer", exact: true }).click();
  const plan = page.getByRole("article").filter({ has: page.getByRole("tab", { name: "Tests" }) });
  await plan.waitFor();
  await plan.getByRole("heading", { name: "Plan: Unclear notes" }).waitFor();
  for (const name of ["Overview", "Phases", "Criteria", "Tests"]) {
    await plan.getByRole("tab", { name }).waitFor();
  }
  assert.equal(await plan.getByRole("tab", { name: "Decisions" }).count(), 0);
  await plan.getByRole("tab", { name: "Criteria" }).click();
  await plan.getByText("Dates retained").waitFor();
  await auditControls(page);
  await plan.getByRole("button", { name: "Approve plan" }).click();
  await page.getByRole("article").filter({ hasText: "Allow Edit?" }).waitFor();
  await app.close();
});

test("desktop: a lettered forge task walks the question flow and the visual plan", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes [lettered]", "claude", "forge");
  const card = page.getByRole("article").filter({ has: page.locator(".hm-qflow") });
  await card.getByText("Question 1 of 3").waitFor();
  assert.equal(await card.locator('[aria-checked="true"]').count(), 0);
  const a = card.getByRole("radio", { name: /Question cards only/ });
  assert.equal(await a.getByText("Recommended", { exact: true }).count(), 1);
  const next = card.getByRole("button", { name: "Next", exact: true });
  assert.ok(await next.isDisabled());
  await a.click();
  await card.locator(".hm-why").getByText("smallest change").waitFor();
  await next.click();
  await card.getByText("Question 2 of 3").waitFor();
  await card.getByRole("radio", { name: /Home and Session/ }).click();
  await next.click();
  await card.getByText("Question 3 of 3").waitFor();
  await card.getByLabel("Answer to question 3").fill("keep it opaque");
  await card.getByRole("button", { name: "Review answers" }).click();
  assert.equal(await card.locator(".hm-review-row").count(), 3);
  await card.getByText("1A · 2B · 3 ✎").waitFor();
  await card.getByRole("button", { name: "Change answer to question 2" }).click();
  await card.getByText("Question 2 of 3").waitFor();
  assert.equal(
    await card.getByRole("radio", { name: /Home and Session/ }).getAttribute("aria-checked"),
    "true",
  );
  await next.click();
  await card.getByRole("button", { name: "Review answers" }).click();
  await auditControls(page);
  await card.getByRole("button", { name: "Send answers" }).click();
  const plan = page.getByRole("article").filter({ has: page.getByRole("tab", { name: "Tests" }) });
  await plan.waitFor();
  const tabs = await plan.getByRole("tab").allInnerTexts();
  assert.deepEqual(
    tabs.map((x) => x.replace(/\s*\d+$/, "").trim()),
    ["Overview", "Phases", "Criteria", "Tests", "Decisions"],
  );
  // Plan tabs must not become a vertical scroller; only the result tab bar scrolls sideways.
  const bar = plan.getByRole("tablist");
  assert.equal(await bar.evaluate((el) => getComputedStyle(el).overflowY), "visible");
  await plan.getByText("Tier L", { exact: true }).waitFor();
  await plan.getByText("3 phases").waitFor();
  const sent = await page.evaluate(
    async () => (await window.aetheris.listTasks())[0]?.conversation?.text ?? "",
  );
  assert.match(sent, /Reply: [\s\S]*keep it opaque/);
  await plan.getByRole("tab", { name: /Phases/ }).click();
  await plan.getByText("Parser").first().waitFor();
  await plan.getByRole("tab", { name: /Criteria/ }).click();
  await plan.getByText("Run a real forge task.").waitFor();
  await plan.getByRole("tab", { name: /Tests/ }).click();
  await plan.getByText("Parse a turn").waitFor();
  await plan.getByRole("tab", { name: /Decisions/ }).click();
  await plan.getByText(/reclassifying the turn/).waitFor();
  await auditControls(page);
  await plan.getByRole("button", { name: "Approve plan" }).click();
  await page.getByRole("article").filter({ hasText: "Allow Edit?" }).waitFor();
  await app.close();
});

async function answerFirstQuestion(page: Page) {
  await page.evaluate(async () => {
    const task = (await window.aetheris.listTasks()).find((t) => t.conversation?.offers.length);
    const conversation = task?.conversation;
    const offer = conversation?.offers[0];
    if (!conversation || !offer) throw new Error("no offer");
    await window.aetheris.respond({
      session: conversation.session,
      answer: { id: offer.id, revision: offer.revision, kind: "question", text: "Keep" },
    });
  });
}

test("desktop: a new card reopens a closed stack without taking focus, and waits behind typing", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  await page.getByRole("article").filter({ hasText: "Question 1 of 2" }).waitFor();
  await button("Close cards").click();
  const chat = page.getByLabel("Message Xenon");
  await chat.focus();
  await answerFirstQuestion(page);
  const second = page.getByRole("article").filter({ hasText: "Question 2 of 2" });
  await second.waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
    "Message Xenon",
  );
  // Reduced motion: neither the stack nor its front card animates in.
  const running = await page.evaluate(
    () =>
      (document.querySelector(".hm-stack")?.getAnimations().length ?? 0) +
      (document.querySelector(".hm-stack-card")?.getAnimations().length ?? 0),
  );
  assert.equal(running, 0);
  await app.close();
});

test("desktop: record Session submits only the selected decision and keeps separate drafts", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await page.setViewportSize({ width: 960, height: 640 });
  await startFrom(page, button, "Prepare changes [decisions]", "claude", "forge");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  await showRecord(page);
  const record = recordOf(page);
  const decisions = record.getByRole("group", { name: "Current decision" });
  const current = {
    selectOption: ({ label }: { label: string }) =>
      decisions.getByRole("button", { name: label, exact: true }).click(),
  };
  const answer = record.getByLabel("Your answer");
  const footer = record.locator(".hm-frame-foot");
  await current.selectOption({ label: "Which dates?" });
  await answer.fill("Every date");
  await current.selectOption({ label: "Which notes?" });
  assert.equal(await answer.inputValue(), "");
  await answer.fill("Archive notes");
  await current.selectOption({ label: "Allow Read?" });
  assert.equal(await answer.count(), 0);
  assert.equal(await footer.getByRole("button", { name: "Deny" }).count(), 1);
  await footer.getByRole("button", { name: "Drop task" }).click();
  await footer.getByRole("button", { name: "Confirm drop" }).waitFor();
  const glass = await record.locator("..").boundingBox();
  assert.ok(glass);
  for (const action of await footer.getByRole("button").all()) {
    const box = await action.boundingBox();
    assert.ok(box && box.y + box.height <= glass.y + glass.height - 3, await action.innerText());
  }
  await captureCardFooter(page, "record-confirm-drop");
  await current.selectOption({ label: "Which dates?" });
  assert.equal(await footer.getByRole("button", { name: "Confirm drop" }).count(), 0);
  assert.equal(await answer.inputValue(), "Every date");
  await footer.getByRole("button", { name: "Send answer" }).click();
  await current.selectOption({ label: "Which notes?" });
  assert.equal(await answer.inputValue(), "Archive notes");
  await footer.getByRole("button", { name: "Send answer" }).click();
  await footer.getByRole("button", { name: "Allow", exact: true }).click();
  await until(
    page,
    (all) => !!all[0]?.conversation?.text.includes("Every date / Archive notes / true"),
  );
});

test("desktop: an arrival waits behind a record", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  await page.getByRole("article").filter({ hasText: "Question 1 of 2" }).waitFor();
  await showRecord(page);
  await recordOf(page).waitFor();
  await answerFirstQuestion(page);
  // The record moves on to the task's next decision and stays in front of its card.
  await recordOf(page).getByRole("heading", { name: "Which notes?" }).waitFor();
  assert.equal(await page.getByRole("article").count(), 0);
  await button("Next card").click();
  await page.getByRole("article").filter({ hasText: "Question 2 of 2" }).waitFor();
  await app.close();
});

test("desktop: an arrival waits behind a record while a field in it has focus", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  await page.getByRole("article").filter({ hasText: "Question 1 of 2" }).waitFor();
  await showRecord(page);
  const record = recordOf(page);
  await record.waitFor();
  await record.getByRole("button", { name: "First Mate", exact: true }).click();
  const field = record.getByLabel("Ask about this task");
  await field.focus();
  await answerFirstQuestion(page);
  // The answered card leaves and Question 2 arrives behind the record, so the pager stays at 2.
  await page.waitForFunction(async () =>
    JSON.stringify(await window.aetheris.listTasks()).includes("Question 2 of 2"),
  );
  await page.waitForTimeout(500);
  assert.equal(await record.isVisible(), true);
  assert.ok(await field.evaluate((el) => el === document.activeElement));
  await button("Next card").click();
  await page.getByRole("article").filter({ hasText: "Question 2 of 2" }).waitFor();
  await app.close();
});

test("desktop: resizing moves the selected glass and resets on selection or restart", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  // The stack can grow only into the centre column, so give it room between the rails.
  await page.setViewportSize({ width: 1800, height: 1000 });
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  await page.getByRole("article").filter({ hasText: "Question 1 of 2" }).waitFor();
  const stack = page.getByRole("region", { name: "Cards" });
  const box = async () => (await stack.boundingBox()) ?? assert.fail("no stack");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() =>
    window.aetheris.setSetting({ key: "cardSize", value: { width: 920, height: 570 } }),
  );
  const first = await box();
  // A bare click never pins the size.
  await button("Resize cards").click();
  assert.equal(await stack.getAttribute("data-sized"), null);
  const grip = await button("Resize cards").boundingBox();
  assert.ok(grip);
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 100, y + 80, { steps: 5 });
  await page.mouse.up();
  const grown = await box();
  assert.ok(
    Math.abs(grown.width - first.width - 200) <= 4,
    `width ${first.width} -> ${grown.width}`,
  );
  assert.ok(
    Math.abs(grown.height - first.height - 80) <= 4,
    `height ${first.height} -> ${grown.height}`,
  );
  // The visible card follows the stack, not just its invisible wrapper.
  const tallCard = (await page.getByRole("article").boundingBox()) ?? assert.fail("no card");
  const item = (await page.locator(".hm-stack-card").boundingBox()) ?? assert.fail("no item");
  assert.ok(tallCard.height > first.height, `card ${tallCard.height} vs stack ${first.height}`);
  assert.ok(
    Math.abs(tallCard.height - item.height) <= 1,
    `card ${tallCard.height} vs item ${item.height}`,
  );
  const footer = (await page.locator(".hm-frame-foot").boundingBox()) ?? assert.fail("no footer");
  const gap = tallCard.y + tallCard.height - (footer.y + footer.height);
  assert.ok(gap <= 24, `footer ${gap}px above the card's bottom`);
  assert.equal(await stack.getAttribute("data-sized"), "");
  // Chat open: the header cluster stays inside the card's own corner.
  await button("Chat").click();
  const tools = (await page.locator(".hm-item-tools").boundingBox()) ?? assert.fail("no tools");
  const card = (await page.getByRole("article").boundingBox()) ?? assert.fail("no card");
  assert.ok(tools.x >= card.x && tools.x + tools.width <= card.x + card.width + 1);
  await button("Chat").click();
  // Expand ignores the size.
  await button("Expand cards").click();
  await page.waitForFunction(
    (w) => (document.querySelector(".hm-stack")?.getBoundingClientRect().width ?? 0) > w + 100,
    grown.width,
  );
  await button("Restore cards").click();
  const restored = await box();
  assert.ok(Math.abs(restored.width - grown.width) <= 1);
  assert.ok(Math.abs(restored.height - grown.height) <= 1);
  await button("New task").click();
  assert.equal(await stack.getAttribute("data-sized"), null);
  const draftGlass = page.locator(".hm-entry-draft");
  const draftStart = await draftGlass.boundingBox();
  assert.ok(draftStart);
  await button("Resize cards").press("ArrowRight");
  const draftGrown = await draftGlass.boundingBox();
  assert.ok(draftGrown && draftGrown.width === draftStart.width + 16);
  await button("Next card").click();
  assert.equal(await stack.getAttribute("data-sized"), null);
  assert.ok(Math.abs((await box()).width - first.width) <= 1);
  await button("Previous card").click();
  assert.equal(await stack.getAttribute("data-sized"), null);
  assert.equal((await draftGlass.boundingBox())?.width, draftStart.width);
  await showRecord(page);
  const recordGlass = page.locator(".hm-entry-record");
  const recordStart = await recordGlass.boundingBox();
  assert.ok(recordStart);
  await button("Resize cards").press("ArrowRight");
  await button("Resize cards").press("ArrowDown");
  const recordGrown = await recordGlass.boundingBox();
  assert.ok(
    recordGrown &&
      recordGrown.width === recordStart.width + 16 &&
      recordGrown.height > recordStart.height,
  );
  assert.deepEqual(await page.evaluate(() => window.aetheris.getSetting("cardSize")), {
    width: 920,
    height: 570,
  });
  await app.close();

  const again = await launchWorkflow(t, project, profile);
  await again.page.setViewportSize({ width: 1800, height: 1000 });
  await again.button("New task").click();
  const reopened = again.page.getByRole("region", { name: "Cards" });
  await reopened.waitFor();
  const kept = (await reopened.boundingBox()) ?? assert.fail("no stack");
  assert.equal(kept.width, draftStart.width);
  assert.equal(await reopened.getAttribute("data-sized"), null);
  const corner = again.button("Resize cards");
  await corner.focus();
  await again.page.keyboard.press("ArrowRight");
  await again.page.waitForFunction(
    (w) => (document.querySelector(".hm-stack")?.getBoundingClientRect().width ?? 0) > w + 12,
    kept.width,
  );
  await corner.dblclick();
  await again.page.waitForFunction(
    (w) =>
      Math.abs((document.querySelector(".hm-stack")?.getBoundingClientRect().width ?? 0) - w) <= 1,
    kept.width,
  );
});

test("desktop: a card put aside stays aside when a different card arrives", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes [ask]", "claude", "forge");
  const question = page.getByRole("article").filter({ hasText: "Question 1 of 2" });
  await question.waitFor();
  await button("Put aside").click();
  await question.waitFor({ state: "hidden" });
  await startFrom(page, button, "Inspect notes", "antigravity");
  await page.getByRole("article").filter({ hasText: "is waiting for you" }).waitFor();
  assert.equal(await question.count(), 0);
  await app.close();
});

test("desktop: denying a permission card with text puts the text in the failure", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes", "claude", "forge");
  await reply(page).fill("Keep the dates");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await page.getByRole("button", { name: "Approve plan" }).click();
  const permission = page.getByRole("article").filter({ hasText: "Allow Edit?" });
  await permission.waitFor();
  await reply(page).fill("Not in this repo");
  await settled(page);
  await reply(page).press("Enter");
  await until(page, (all) =>
    all.some((task) => !!task.issue?.includes("could not edit the notes. Not in this repo")),
  );
  await page
    .getByRole("article")
    .filter({ hasText: "could not edit the notes. Not in this repo" })
    .waitFor();
  await app.close();
});

test("desktop: a usage limit is a card that continues with a default or typed words, or drops", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  const failure = page.getByRole("article").filter({ hasText: "usage limit was reached" });
  const heard = (words: string, backend: string) =>
    until(page, (all) =>
      all.some(
        (task) =>
          task.backend === backend &&
          task.generation === 2 &&
          task.conversation?.text === `New reply received: ${words}`,
      ),
    );

  await startFrom(page, button, "Prepare changes [limit]", "claude");
  await failure.getByText("Its worktree and changes are kept.").waitFor();
  await page
    .getByRole("region", { name: "Waiting on you" })
    .getByRole("button", { name: /Prepare changes.*See what failed/ })
    .waitFor();
  await failure.getByRole("button", { name: "Continue" }).click();
  await heard("Continue from where you stopped.", "claude");

  await startFrom(page, button, "Prepare changes [limit]", "pi");
  await pageTo(page, failure);
  // Scoped to the failure card: the first task's check-in has a reply field too.
  const field = failure.getByLabel(/^Reply to /);
  await field.fill("Only the dates");
  await settled(page);
  await field.press("Enter");
  await heard("Only the dates", "pi");

  await startFrom(page, button, "Prepare changes [limit]", "claude");
  await pageTo(page, failure);
  await failure.getByRole("button", { name: "Drop task" }).click();
  await failure.getByRole("button", { name: "Confirm drop" }).click();
  await failure.waitFor({ state: "hidden" });
  await until(page, (all) => all.some((task) => task.state === "stopped"));
  assert.equal(git(project, "worktree", "list").split("\n").length, 4);
  await app.close();
});

test("desktop: a permission after a long message keeps the request in view at 960x640", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await page.setViewportSize({ width: 960, height: 640 });
  await startFrom(page, button, "Prepare changes [long]", "claude");
  const card = page.getByRole("article").filter({ hasText: "Allow Edit?" });
  const heading = card.getByRole("heading", { name: "Last message" });
  await heading.waitFor();
  const body = card.locator(".hm-frame-body");
  assert.ok(await body.evaluate((el) => el.scrollTop === 0 && el.scrollHeight > el.clientHeight));
  const view = await body.boundingBox();
  const tool = await card.getByText("Allow Edit?", { exact: true }).boundingBox();
  const detail = await card.locator("pre.hm-card-text").boundingBox();
  const below = await heading.boundingBox();
  assert.ok(view && tool && detail && below);
  assert.ok(tool.y >= view.y && detail.height > 20);
  assert.ok(detail.y + detail.height <= view.y + view.height, "the detail is in view");
  assert.ok(below.y > detail.y + detail.height, "the message is below the request");
  await captureCardFooter(page, "permission-long-message");
  // The task waits, so its record says so and shows no Working strip.
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Prepare changes.*Waiting on you/ })
    .click();
  const record = recordOf(page);
  await record.locator(".record-meta").getByText("Waiting on you").waitFor();
  await record.getByRole("button", { name: "Session", exact: true }).click();
  assert.equal(await record.locator(".rec-live").count(), 0);
  await app.close();
});

/** Every part is wholly inside the outer box: nothing scrolled or clipped out of view. */
async function inView(outer: Locator, ...parts: Locator[]) {
  const frame = await outer.boundingBox();
  assert.ok(frame);
  for (const part of parts) {
    const box = await part.boundingBox();
    assert.ok(
      box &&
        box.x >= frame.x &&
        box.y >= frame.y &&
        box.x + box.width <= frame.x + frame.width &&
        box.y + box.height <= frame.y + frame.height,
      `${part} is in view`,
    );
  }
}

test("desktop: a permission shows its command on card and record, and Allow all ends one task's prompts", async (t) => {
  const { app, page, button, gate } = await launchGated(t);
  await page.setViewportSize({ width: 960, height: 640 });
  const brief = "Prepare changes [permissions]";
  await startFrom(page, button, brief, "pi");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  await startFrom(page, button, "Inspect notes [gate:other]", "claude");
  const task = async (name: string) => {
    const all = await page.evaluate(() => window.aetheris.listTasks());
    const found = all.find((t) => t.brief === name);
    assert.ok(found);
    return found;
  };
  const exact = (surface: Locator, name: string) =>
    surface.getByRole("button", { name, exact: true });
  const answers = (surface: Locator) =>
    ["Deny", "Allow all for this task", "Allow", "Auto-allow"].map((name) => exact(surface, name));
  const repository = (await task(brief)).repository;
  const note = `Allow all lasts until this session ends. To stop asking for every task in ${repository}, turn on Auto-allow.`;
  const toSettings = async (surface: Locator) => {
    await exact(surface, "Auto-allow").click();
    await page.getByRole("tab", { name: "Repositories", selected: true }).waitFor();
    await page.getByRole("combobox", { name: `Action permissions for ${repository}` }).waitFor();
    await button("Back to Home").click();
  };
  const command = /^\$ (git status --short|git log --oneline -1|ls notes\.txt)$/;

  // The card: the task names it, and the command and all three answers are in view.
  const card = page.getByRole("article").filter({ hasText: "Allow Bash?" });
  await card.getByRole("heading", { name: brief }).waitFor();
  await auditControls(page);
  const line = card.locator("pre.hm-command");
  assert.match(await line.innerText(), command);
  const call = card.locator("pre.hm-card-text");
  assert.equal(`$ ${JSON.parse(await call.innerText()).command}`, await line.innerText());
  await inView(card.locator(".hm-frame-body"), line, call);
  await inView(card, ...answers(card), card.getByText(note));
  // A full body must scroll, not crush the deny field.
  assert.equal((await card.getByLabel(/^Reply to /).boundingBox())?.height, 30);
  await captureCardFooter(page, "permission-command");
  await toSettings(card);

  // The record: the same call and answers, beside the task's own actions.
  await showRecord(page);
  const record = recordOf(page);
  await exact(record, "Session").click();
  await record.getByRole("heading", { name: "Allow Bash?" }).waitFor();
  assert.match(await record.locator("pre.hm-command").innerText(), command);
  // The record's header leaves less room: the command is in view, the complete call may scroll.
  await inView(record.locator(".hm-frame-body"), record.locator("pre.hm-command"));
  await inView(
    record,
    ...answers(record),
    record.getByText(note),
    exact(record, "Close as done"),
    exact(record, "Drop task"),
    exact(record, "Show the card"),
  );
  // A pending request holds the composer back: the buttons never compete with it for room.
  assert.equal(await record.getByLabel("Message the worker").count(), 0);
  await captureCardFooter(page, "record-permission-command");
  await toSettings(record);

  await exact(record, "Allow all for this task").click();
  const results = "status allowed, log allowed, list allowed, diff allowed";
  await until(page, (all) => all.find((t) => t.brief === brief)?.conversation?.text === results);
  const { id } = await task(brief);
  const cards = await page.evaluate((taskId) => window.aetheris.listCards(taskId), id);
  // The fourth request came after Allow all: it never became a card.
  assert.deepEqual(
    cards.filter((c) => c.offer?.kind === "permission").map((c) => c.answer),
    Array.from({ length: 3 }, () => "Allowed for this task"),
  );
  // The answer's card waits behind the record.
  await page.getByText(results).first().waitFor();
  await exact(record, "Cards").click();
  const history = record.getByRole("region", { name: "Card history" });
  const summaries = history.locator("summary", { hasText: "Allow Bash?" });
  await summaries.first().waitFor();
  assert.equal(await summaries.count(), 3);
  await summaries.first().click();
  assert.match(await history.locator("pre.hm-command").first().innerText(), command);
  assert.equal(await history.getByRole("button", { name: /Allow/ }).count(), 0);

  // Another task still asks.
  writeFileSync(join(gate, "other"), "");
  await until(
    page,
    (all) => all.find((t) => t.brief !== brief)?.conversation?.offers[0]?.kind === "permission",
  );
  await button(/^Hide$/).click();
  const other = page.getByRole("article").filter({ hasText: "$ echo other" });
  await pageTo(page, other);
  await other.getByRole("button", { name: "Allow", exact: true }).waitFor();
  await app.close();
});

test("desktop: an antigravity check-in reply is echoed and a card put aside leaves the crewmate opening its record", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Inspect notes", "antigravity");
  const card = page.getByRole("article").filter({ hasText: "is waiting for you" });
  await card.waitFor();
  await reply(page).fill("Keep it short");
  await card.getByRole("button", { name: "Send" }).click();
  await until(page, (all) =>
    all.some((task) => !!task.conversation?.text.includes("Prompt: Keep it short")),
  );
  const waiting = page.getByRole("article").filter({ hasText: "is waiting for you" });
  await waiting.waitFor();
  // An editing worker that changed no file says why on its card.
  await waiting.getByText(/Prompt: Keep it short/).waitFor();
  await page.getByText(/^Sent ·/).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Put aside", exact: true }).click();
  await waiting.waitFor({ state: "hidden" });
  // The orbiting crewmate never settles, so click it without waiting for it to settle.
  await page.getByRole("button", { name: new RegExp(`, ${crewNames.he}$`) }).dispatchEvent("click");
  // The crewmate opens its record, as its Tasks row does.
  await recordOf(page).waitFor();
  await app.close();
});

test("desktop: result cards read the delivery and offer the matching action", async (t) => {
  for (const [brief, action] of [
    ["Prepare changes [pr]", "Open pull request"],
    ["Prepare changes", "Review changes"],
  ]) {
    const { profile, project } = gitFixture(t);
    const { app, page, button } = await launchWorkflow(t, project, profile);
    page.setDefaultTimeout(15000);
    await startFrom(page, button, brief, "claude", "forge");
    await reply(page).fill("Keep the dates");
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await page.getByRole("button", { name: "Approve plan" }).click();
    const allow = page.getByRole("button", { name: "Allow", exact: true });
    await allow.waitFor();
    // More files than the card lists: its totals still count every one of them.
    const [checkout] = readdirSync(join(profile, "worktrees"));
    assert.ok(checkout);
    for (const name of ["a", "b", "c", "d"])
      writeFileSync(join(profile, "worktrees", checkout, `${name}.txt`), "1\n2\n");
    await allow.click();
    const result = page.getByRole("article", { name: / result$/ });
    // The head only: the report body names the branch too.
    const head = result.locator(".hm-card-head", { hasText: /branch notes-/ });
    await head.waitFor();
    await auditControls(page);
    await result.getByRole("button", { name: action }).waitFor();
    await result.getByText("+9", { exact: true }).waitFor();
    // A narrow card hides the count badge, so read the tab's text.
    assert.equal(await result.getByRole("tab", { name: "Changes" }).textContent(), "Changes5");
    // A long branch name ends in an ellipsis inside the card head.
    const clipped = await head.locator(".hm-card-label").evaluate((label) => {
      label.textContent = `branch ${"long-name-".repeat(30)}`;
      const box = label.closest(".hm-card-head");
      return !!box && box.scrollWidth <= box.clientWidth && label.scrollWidth > label.clientWidth;
    });
    assert.ok(clipped);
    assert.equal(await page.getByRole("button", { name: /merge/i }).count(), 0);
    await app.close();
  }
});

async function deliverNotes(t: TestContext, brief: string, note = "") {
  const { profile, project } = gitFixture(t);
  const launched = await launchWorkflow(t, project, profile);
  const { page, button } = launched;
  page.setDefaultTimeout(15000);
  await startFrom(page, button, brief, "claude", "forge");
  await reply(page).fill("Keep the dates");
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await page.getByRole("button", { name: "Approve plan" }).waitFor();
  if (note) await reply(page).fill(note);
  await page.getByRole("button", { name: "Approve plan" }).click();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  const result = page.getByRole("article", { name: / result$/ });
  await result.locator(".hm-card-head", { hasText: /branch notes-/ }).waitFor();
  return { ...launched, project, profile, result };
}

test("desktop: the PR result card walks its tabs and opens the pull request", async (t) => {
  const { app, page, result } = await deliverNotes(t, "Prepare changes [pr]", "keep the old API");
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Object.assign(globalThis, { opened });
    shell.openExternal = async (url: string) => void opened.push(url);
  });
  await result.getByText("Notes keep their dates.").waitFor();
  await result.getByText(/added: keep the old API/).waitFor();
  // Nobody asked GitHub about the report's pull request.
  await result.getByText("PR #19 · as stated").waitFor();
  const alert = result.locator(".hm-alert");
  const [a, b] = [await alert.boundingBox(), await result.locator(".hm-result-body").boundingBox()];
  assert.ok(a && b);
  assert.ok(Math.abs(a.x + a.width / 2 - (b.x + b.width / 2)) < 2, "alert is centred");
  assert.equal(await result.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  const tabs = result.getByRole("tablist");
  assert.equal(await tabs.evaluate((el) => getComputedStyle(el).overflowY), "hidden");
  // Review jumps to Your call, where Reply prefills the card's reply field.
  await alert.getByRole("button", { name: "Review" }).click();
  await result.getByRole("tab", { name: /Your call/, selected: true }).waitFor();
  assert.equal(await result.locator(".hm-calls > li").count(), 2);
  await result.getByRole("button", { name: "Reply" }).nth(1).click();
  assert.equal(await reply(page).inputValue(), "About 2: ");
  await result.getByRole("tab", { name: /Checks/ }).click();
  await result.locator(".hm-step-marks li").first().waitFor();
  await result.getByText("unit tests").waitFor();
  await result.getByRole("tab", { name: /Changes/ }).click();
  await result.locator(".hm-file-rows").first().waitFor();
  await result.getByRole("button", { name: /^Open pull request/ }).click();
  // Opening the link sends nothing: the typed reply stays.
  assert.equal(await reply(page).inputValue(), "About 2: ");
  const link = "https://git.example.invalid/notes/repo/pull/19";
  const opened = () => app.evaluate(() => (globalThis as { opened?: string[] }).opened);
  for (let i = 0; i < 50 && !(await opened())?.length; i++) await page.waitForTimeout(100);
  assert.deepEqual(await opened(), [link]);
  // The record tabs read the same task: delivery on Workflow, nested helpers on Graph.
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Prepare changes/ })
    .click();
  const record = recordOf(page);
  await record.getByRole("button", { name: "Workflow", exact: true }).click();
  await record.getByRole("button", { name: "Show the card" }).waitFor();
  assert.equal(await record.locator(".rec-tiles li").count(), 4);
  assert.equal(await record.locator(".rec-tiles li[data-state=current]").count(), 1);
  await record.locator(".rec-tier .rec-tier-chip").waitFor();
  await record.locator(".rec-bar i").first().waitFor();
  await record.locator(".rec-steps .rec-mark").first().waitFor();
  await record.getByText("Aetheris never merges").waitFor();
  await record.getByText("reported by the worker").waitFor();
  await record.getByRole("button", { name: "Graph", exact: true }).click();
  await record.getByText("Ship Plan", { exact: true }).waitFor();
  assert.ok((await record.locator("ul li ul li").count()) > 0, "helpers nest under the worker");
  await record.locator(".rec-count").waitFor();
  await record.locator(".rec-dot").first().waitFor();
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.deepEqual(
    await record
      .locator(".rec-dot")
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName)),
    await record.locator(".rec-dot").evaluateAll((els) => els.map(() => "none")),
  );
  await app.close();
});

// A [push] task with a `.env` that Git ignores: only the Trash can give it back. `deliver` takes
// another way to the push.
async function pushNotes(
  t: TestContext,
  deliver = (page: Page, button: (name: string | RegExp) => Locator) =>
    startFrom(page, button, "Prepare changes [push]", "claude", "ordinary"),
) {
  const { profile, project } = gitFixture(t);
  const { teammate } = localRemote(project);
  appendFileSync(join(project, ".git/info/exclude"), ".env\n");
  const { app, page, button } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_MERGE_EVERY: "3000",
    AETHERIS_FIXTURE_CLOSE_DELAY: "300",
  });
  page.setDefaultTimeout(20_000);
  await deliver(page, button);
  const result = page.getByRole("article", { name: / result$/ });
  const head = (words: RegExp) => result.locator(".hm-card-head", { hasText: words });
  await head(/pushed · notes-/).waitFor();
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  const worktree = join(profile, "worktrees", task.id);
  writeFileSync(join(worktree, ".env"), "PIN=1234");
  const merge = async () => {
    git(teammate, "fetch", "-q", "origin");
    git(teammate, "merge", "-q", "--no-ff", `origin/notes-${task.id}`);
    git(teammate, "push", "-q", "origin", "main");
    await head(/merged into main/).waitFor();
  };
  // The user goes to the browser.
  const leave = () =>
    app.evaluate(() =>
      (globalThis as unknown as { attention: Attention }).attention.activate(false),
    );
  const trashed = join(profile, "trash", task.id);
  return { app, page, profile, project, task, worktree, trashed, result, merge, leave };
}

test("desktop: a pushed task reads as merged, closes once you leave it and trashes its worktree", async (t) => {
  const { app, page, project, task, worktree, trashed, result, merge, leave } = await pushNotes(t);
  await merge();
  // Ten times the wait: a card on show keeps its task open.
  await page.waitForTimeout(3000);
  const [shown] = await page.evaluate(() => window.aetheris.listTasks());
  assert.notEqual(shown.state, "completed");
  assert.equal(await result.count(), 1);

  await leave();
  await result.waitFor({ state: "detached" });
  await until(page, ([done]) => done.state === "completed" && !!done.removed);
  assert.equal(readFileSync(join(trashed, ".env"), "utf8"), "PIN=1234");
  assert.equal(existsSync(worktree), false);
  assert.equal(git(project, "worktree", "list").includes(task.id), false);
  assert.ok(git(project, "rev-parse", "--verify", `refs/heads/notes-${task.id}`));
  await page.getByText(`${crewNames[task.crew]}'s work was merged`).waitFor();
  await showRecord(page);
  const record = page.getByRole("region", { name: "Task details" });
  await record.getByText("Merged into main.").waitFor();
  await record.getByText(`Its worktree is in the Trash, in the folder ${task.id}.`).waitFor();
  await record.getByRole("button", { name: "Changes", exact: true }).click();
  await record.getByText("notes.txt").first().waitFor();
  const section = record.getByRole("region", { name: "Worktree" });
  await section.getByText("The worktree was removed.").waitFor();
  assert.equal(await section.getByRole("button").count(), 0);
  await app.close();
});

test("desktop: one task is followed, typed to, stopped, answered, merged, closed and trashed", async (t) => {
  const walk = await pushNotes(t, async (page, button) => {
    await startFrom(page, button, "Prepare changes [actions]", "claude", "ordinary");
    await page.getByRole("article").getByText("The notes are updated.").waitFor();
    await settled(page);
    await showRecord(page);
    const record = recordOf(page);
    await record.getByRole("button", { name: "Session", exact: true }).click();
    // Follow.
    const live = record.getByRole("region", { name: "Live session" });
    await live.getByText("npm test").waitFor();
    await capture("walk-follow", page);
    const answer = record.getByLabel("Reply to worker");
    await answer.fill("[helper] Watch the notes");
    await record.getByRole("button", { name: "Send reply" }).click();
    // Type, once taken and once left waiting.
    const box = record.getByLabel("Message the worker");
    // The composer comes with the new turn, and that restarts the half-second guard.
    await box.waitFor();
    await settled(page);
    await box.fill("Check the dates");
    await box.press("Enter");
    await live.getByText("Check the dates", { exact: true }).waitFor();
    // The next line can be typed at once.
    await page.waitForFunction(
      (field) => field === document.activeElement,
      await box.elementHandle(),
    );
    await box.fill("[later] Keep the archive");
    await box.press("Enter");
    await record.getByRole("list", { name: "Waiting lines" }).getByText("[later]").waitFor();
    await capture("walk-type", page);
    // Stop, and reply.
    await record.getByRole("button", { name: "Stop", exact: true }).click();
    await page.waitForFunction(
      (field) => (field as HTMLTextAreaElement).value === "[later] Keep the archive",
      await answer.elementHandle(),
    );
    await capture("walk-stopped", page);
    await answer.fill("[push] Deliver the notes");
    await settled(page);
    await record.getByRole("button", { name: "Send reply" }).click();
    // The turn's end starts the half-second guard again, and that would swallow Hide.
    await record.getByText("The notes are pushed.").waitFor();
    await box.waitFor({ state: "detached" });
    await settled(page);
    // The result waits behind the record.
    await button(/^Hide$/).click();
  });
  const { app, page, task, worktree, trashed, result, merge, leave } = walk;
  await capture("walk-pushed", page);
  await merge();
  await capture("walk-merged", page);
  await leave();
  await result.waitFor({ state: "detached" });
  await until(page, ([done]) => done.state === "completed" && !!done.removed);
  assert.equal(readFileSync(join(trashed, ".env"), "utf8"), "PIN=1234");
  assert.equal(existsSync(worktree), false);
  const record = recordOf(page);
  if (!(await record.isVisible())) await showRecord(page);
  await record.getByRole("button", { name: "Session", exact: true }).click();
  await record.getByText(`Its worktree is in the Trash, in the folder ${task.id}.`).waitFor();
  await capture("walk-closed", page);
  await app.close();
});

test("desktop: a pushed task shows the pull request GitHub reports, and opens it", async (t) => {
  const { app, page, profile, worktree, result } = await pushNotes(t);
  await app.evaluate(({ shell }) => {
    const opened: string[] = [];
    Object.assign(globalThis, { opened });
    shell.openExternal = async (url: string) => void opened.push(url);
  });
  const url = "https://github.com/notes/repo/pull/57";
  const pull = { number: 57, url, state: "open", checks: "failed", review: "changes" };
  // The fixture's GitHub answers only for the commit its file names.
  const tip = git(worktree, "rev-parse", "HEAD");
  const reports = (more: object) =>
    writeFileSync(join(profile, "pull.json"), JSON.stringify({ tip, ...pull, ...more }));
  assert.equal(await result.getByText(/PR #/).count(), 0);

  reports({});
  const head = result.locator(".hm-plan-head");
  await head.getByText("PR #57 open").waitFor();
  await head.getByText("checks failed").waitFor();
  await head.getByText("changes requested").waitFor();
  await page.setViewportSize({ width: 960, height: 640 });
  assert.equal(await result.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await auditControls(page);
  await capture("pull-request", page);

  const opened = async (count: number) => {
    const urls = () => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? []);
    for (let i = 0; i < 50 && (await urls()).length < count; i++) await page.waitForTimeout(100);
    assert.deepEqual(await urls(), Array(count).fill(url));
  };
  await result.getByRole("button", { name: "Open pull request #57" }).click();
  await opened(1);

  reports({ state: "merged", checks: "passed", review: "approved" });
  await head.getByText("PR #57 merged").waitFor();
  await head.getByText("checks passed").waitFor();

  await result.getByRole("button", { name: /^Open task/ }).click();
  const record = page.getByRole("region", { name: "Task details" });
  await record.getByRole("button", { name: "Cards", exact: true }).click();
  await record.getByRole("button", { name: "Open pull request" }).click();
  await opened(2);
  await app.close();
});

test("desktop: a refused Trash keeps the worktree, and Remove worktree moves it later", async (t) => {
  const { app, page, task, worktree, trashed, result, merge, leave } = await pushNotes(t);
  const refuseTrash = (refuse: boolean) =>
    app.evaluate((_, refuse) => {
      (globalThis as unknown as { desktop: Desktop }).desktop.refuseTrash = refuse;
    }, refuse);
  await refuseTrash(true);
  await merge();
  await leave();
  await result.waitFor({ state: "detached" });
  await until(page, ([done]) => !!done.kept);
  assert.equal(readFileSync(join(worktree, ".env"), "utf8"), "PIN=1234");
  await showRecord(page);
  const record = page.getByRole("region", { name: "Task details" });
  const refusal = "The Trash did not take it: The Trash refused.";
  await record.getByText(`Its worktree stays: ${refusal}`).waitFor();

  await page.setViewportSize({ width: 960, height: 640 });
  await record.getByRole("button", { name: "Changes", exact: true }).click();
  const section = record.getByRole("region", { name: "Worktree" });
  const remove = section.getByRole("button", { name: "Remove worktree" });
  const focused = (button: Locator) => button.evaluate((el) => el === document.activeElement);
  const focus = async (button: Locator) => {
    for (let i = 0; i < 100 && !(await focused(button)); i++) await page.waitForTimeout(20);
    assert.equal(await focused(button), true);
  };
  const question = section.getByText("Move this worktree to the Trash?");
  await remove.click();
  await focus(section.getByRole("button", { name: "Keep it" }));
  assert.equal(
    await question.textContent(),
    "Move this worktree to the Trash? Continue will no longer work. The branch stays in your repository.",
  );
  assert.equal(await section.evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await capture("remove-worktree", page);
  await section.getByRole("button", { name: "Keep it" }).click();
  await focus(remove);

  // Refused again: the reason shows in place and the button stays.
  await remove.click();
  await section.getByRole("button", { name: "Move to Trash" }).click();
  await section.getByRole("alert").filter({ hasText: refusal }).waitFor();
  await remove.waitFor();
  assert.equal(existsSync(join(worktree, ".env")), true);

  // A detached worktree has no branch to speak of.
  git(worktree, "checkout", "-q", "--detach");
  await record.getByRole("button", { name: "Cards", exact: true }).click();
  await record.getByRole("button", { name: "Changes", exact: true }).click();
  await remove.click();
  assert.equal(
    await question.textContent(),
    "Move this worktree to the Trash? Continue will no longer work.",
  );

  await refuseTrash(false);
  await section.getByRole("button", { name: "Move to Trash" }).click();
  await section.getByText("The worktree was removed.").waitFor();
  assert.equal(readFileSync(join(trashed, ".env"), "utf8"), "PIN=1234");
  assert.equal(existsSync(worktree), false);
  await record.getByText(`Its worktree is in the Trash, in the folder ${task.id}.`).waitFor();
  assert.equal(await record.getByText("Its worktree stays").count(), 0);
  assert.equal(await section.getByRole("button").count(), 0);
  await app.close();
});

test("desktop: Changes lists every file, and Open in editor remembers the chosen app", async (t) => {
  const { app, page, result, profile, button } = await deliverNotes(t, "Prepare changes");
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  const worktree = join(profile, "worktrees", task.id);
  // Written after the turn's read: only opening Changes finds them.
  for (const name of ["a", "b", "c", "d"]) writeFileSync(join(worktree, `${name}.md`), "x\n");
  const desktop = () => app.evaluate(() => (globalThis as { desktop?: Desktop }).desktop);
  const drive = (next: Partial<Desktop>) =>
    app.evaluate(
      (_, next) => Object.assign((globalThis as { desktop?: Desktop }).desktop as Desktop, next),
      next,
    );
  const setting = () => page.evaluate(() => window.aetheris.getSetting("editor"));

  await result.getByRole("button", { name: "Review changes" }).click();
  const record = recordOf(page);
  await record.getByRole("button", { name: "Changes", pressed: true }).waitFor();
  await record.getByTitle("d.md").waitFor();
  assert.equal(await record.locator(".hm-file-rows li").count(), 5);
  await record.getByText(worktree, { exact: true }).waitFor();
  await page.setViewportSize({ width: 960, height: 640 });
  const fits = (locator: Locator) => locator.evaluate((el) => el.scrollWidth <= el.clientWidth);
  const top = async (name: string) =>
    Math.round((await record.getByRole("button", { name, exact: true }).boundingBox())?.y ?? 0);
  assert.equal(await top("First Mate"), await top("Workflow"), "the views share one row");
  assert.equal(await fits(record.locator(".switcher")), true);
  assert.equal(await fits(record.locator(".hm-frame-body")), true);
  // The paths keep their room beside the counts and buttons.
  assert.ok(((await record.getByTitle("notes.txt").boundingBox())?.width ?? 0) > 150);
  await capture("changes-record", page);

  const open = (name: string) =>
    record.getByRole("button", { name: `Open in editor: ${name}`, exact: true }).click();
  const opened = async (count: number) => {
    for (let i = 0; i < 100 && (await desktop())?.opened.length !== count; i++)
      await page.waitForTimeout(50);
    assert.equal((await desktop())?.opened.length, count);
  };
  await open("notes.txt");
  await opened(1);
  await open("a.md");
  await opened(2);
  const editor = "/Applications/Editor.app";
  assert.deepEqual(await desktop().then((d) => [d?.asked, d?.opened]), [
    1,
    [
      { app: editor, path: join(worktree, "notes.txt") },
      { app: editor, path: join(worktree, "a.md") },
    ],
  ]);
  assert.equal(await setting(), editor);

  // The renderer can read the app, not name it.
  await assert.rejects(
    page.evaluate(() =>
      window.aetheris.setSetting({ key: "editor" as "focus", value: "/tmp/Other.app" }),
    ),
    /Invalid setting/,
  );
  assert.equal(await setting(), editor);

  // An app that cannot open the file is forgotten, and the next click asks again.
  await drive({ broken: true });
  await open("notes.txt");
  await record.getByRole("alert").filter({ hasText: "Editor could not open it." }).waitFor();
  assert.equal(await setting(), null);
  await drive({ broken: false, choice: "" });
  await open("notes.txt");
  for (let i = 0; i < 100 && (await desktop())?.asked !== 2; i++) await page.waitForTimeout(50);
  // A cancelled dialog opens nothing.
  assert.deepEqual(await desktop().then((d) => [d?.asked, d?.opened.length]), [2, 2]);

  await record.getByRole("button", { name: "Copy path: worktree" }).click();
  await record.getByRole("status").filter({ hasText: "Path copied." }).waitFor();
  await rm(join(worktree, "b.md"));
  await record.getByRole("button", { name: "Copy path: b.md" }).click();
  await record.getByRole("alert").filter({ hasText: "This file was deleted." }).waitFor();
  assert.deepEqual((await desktop())?.copied, [worktree]);

  // Hide returns to the card, whose own Changes tab lists the same files.
  await button(/^Hide$/).click();
  await result.getByRole("tab", { name: /Changes/ }).click();
  await result.getByTitle("d.md").waitFor();
  assert.equal(await result.locator(".hm-file-rows li").count(), 5);
  await capture("changes-card", page);

  await drive({ choice: "/Applications/Other.app" });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  await settings.getByText("Asked the first time").waitFor();
  await settings.getByRole("button", { name: "Change editor" }).click();
  await settings.getByText("Other", { exact: true }).waitFor();
  assert.equal(await setting(), "/Applications/Other.app");
  await capture("changes-settings", page);
});

test("desktop: a running task's Session shows the live strip and First Mate answers with chips", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Check the repository", "pi");
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Check the repository/ })
    .click();
  const record = recordOf(page);
  await button(/^Session$/).click();
  await record.locator(".rec-live").waitFor();
  await record.locator(".rec-live .rec-dot").waitFor();
  await record.getByRole("button", { name: "Steer now" }).waitFor();
  await record.getByRole("button", { name: "Queue follow-up" }).waitFor();
  await record.getByRole("button", { name: "First Mate", exact: true }).click();
  await record.getByRole("button", { name: "What needs my attention?" }).click();
  await record.locator(".rec-ask", { hasText: "What needs my attention?" }).waitFor();
  assert.equal(await record.locator(".rec-suggest").count(), 1);
  await record.locator(".rec-reply .rec-xe").first().waitFor();
  await record.getByRole("heading", { name: /^Evidence when you asked/ }).waitFor();
  assert.ok((await record.locator(".rec-answer > p .rec-cite").count()) > 0);
  assert.equal(
    await record.locator(".rec-answer > p .rec-cite").count(),
    await record.locator(".rec-evidence li").count(),
  );
  // Quitting with a running worker asks first and defaults to keeping it.
  await app.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async (...args: unknown[]) => {
      Object.assign(globalThis, { quit: args.at(-1) });
      return { response: 0, checkboxChecked: false };
    };
    app.quit();
  });
  type Quit = { buttons: string[]; defaultId: number; cancelId: number };
  const asked = () => app.evaluate(() => (globalThis as { quit?: Quit }).quit);
  for (let i = 0; i < 50 && !(await asked()); i++) await page.waitForTimeout(100);
  const quit = await asked();
  // The app is still up. Let the next quit through, so a failure below cannot block app.close().
  assert.equal((await page.evaluate(() => window.aetheris.listTasks()))[0]?.state, "active");
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  assert.ok(quit);
  assert.deepEqual([quit.buttons, quit.defaultId, quit.cancelId], [["Keep Running", "Quit"], 0, 0]);
  await app.close();
});

test("desktop: opening a link that is not in the report is refused", async (t) => {
  const { app, page } = await deliverNotes(t, "Prepare changes [pr]");
  await app.evaluate(({ shell }) => {
    shell.openExternal = async () => {
      throw new Error("opened");
    };
  });
  const message = await page.evaluate(async () => {
    const [task] = await window.aetheris.listTasks();
    const taskId = task?.id as string;
    const urls = [
      "https://evil.example.invalid/pull/1",
      "http://git.example.invalid/notes/repo/pull/19",
    ];
    return Promise.all(
      urls.map((url) =>
        window.aetheris.openLink({ taskId, url }).then(
          () => "opened",
          (e: Error) => e.message,
        ),
      ),
    );
  });
  for (const m of message) assert.doesNotMatch(m, /^opened/);
  await app.close();
});

test("desktop: the window never gets smaller than 960x640", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Narrow window", "pi");
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(600, 450));
  const sizes = await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    return [window.getMinimumSize(), window.getSize()];
  });
  assert.deepEqual(sizes, [
    [960, 640],
    [960, 640],
  ]);
  await page.getByRole("region", { name: "Tasks" }).getByText("Narrow window").waitFor();
  await app.close();
});

const draftForm = (page: Page) => page.getByRole("form", { name: "New task" });
const recordOf = (page: Page) => page.getByRole("region", { name: "Task details" });

/** Pictures of the search dialog and the Cards tab, when a folder is named. */
async function capture(name: string, page: Page) {
  const dir = process.env.AETHERIS_SEARCH_CAPTURES;
  if (!dir) return;
  for (const [width, height] of [
    [1440, 900],
    [960, 640],
  ]) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: join(dir, `${name}-${width}x${height}.png`) });
  }
}

async function captureCardFooter(page: Page, label: string) {
  const dir = process.env.AETHERIS_CARD_FOOTER_CAPTURES;
  const size = page.viewportSize();
  if (dir && size)
    await page.screenshot({ path: join(dir, `${label}-${size.width}x${size.height}.png`) });
}

async function hitsInside(page: Page, point: { x: number; y: number }, selector: string) {
  // The guard turns pointer events off, so a fresh card hits nothing.
  await settled(page);
  return page.evaluate(
    ({ x, y, selector }) => !!document.elementFromPoint(x, y)?.closest(selector),
    { ...point, selector },
  );
}
const centre = async (locator: Locator) => {
  const box = await locator.boundingBox();
  assert.ok(box);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("desktop: Home footers stay reachable and Chat fits the available frame", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reachable = async (scope: Locator, name: string) => {
    const footer = scope.locator(".hm-frame-foot");
    const action = footer.getByRole("button", { name, exact: true });
    assert.ok(await hitsInside(page, await centre(action), ".hm-frame-foot button"), name);
    assert.equal(await footer.locator(".hm-cbtn-primary").count(), 1);
    assert.ok(
      await scope.evaluate((el) => el.scrollHeight === el.clientHeight),
      `${name} frame does not scroll`,
    );
    return action;
  };
  const key = await askQuestion(page, button);
  const article = page.getByRole("article", { name: `${key} check-in` });
  const chat = page.locator(".hm-item-tools").getByRole("button", { name: "Chat", exact: true });
  const reader = article.locator(".hm-frame-body");
  const thread = article.getByRole("complementary", { name: /Thread with/ });
  const views = article.getByRole("group", { name: "Card and Chat views" });
  const finish = article.locator(".hm-frame-head").getByRole("button", { name: "Finish task" });
  for (const [width, height] of [
    [960, 640],
    [1100, 760],
    [1800, 1000],
  ] as const) {
    await page.setViewportSize({ width, height });
    await article.waitFor();
    const send = await reachable(article, "Send");
    const replyField = article.getByLabel(/^Reply to /);
    // The draft outlives the New task form that covered this card in the last round.
    assert.equal(await replyField.inputValue(), width === 960 ? "" : "A draft that stays put");
    await replyField.fill("");
    assert.equal(await send.isDisabled(), true);
    assert.equal(await article.locator(".hm-frame-foot button").count(), 1);
    assert.equal(await send.locator('svg[aria-hidden="true"]').count(), 1);
    assert.equal(await finish.locator('svg[aria-hidden="true"]').count(), 1);
    assert.ok(await hitsInside(page, await centre(finish), ".hm-answer-heading button"));
    await replyField.fill("A draft that stays put");
    await replyField.press("Tab");
    assert.ok(await send.evaluate((el) => el.matches(":focus-visible")));
    await captureCardFooter(page, "answer");
    if (width === 960 && process.env.AETHERIS_CARD_FOOTER_CAPTURES) {
      const footer = article.locator(".hm-frame-foot");
      await footer.evaluate((el: HTMLElement) => {
        el.style.filter = "grayscale(1)";
      });
      await captureCardFooter(page, "answer-grayscale");
      await footer.evaluate((el: HTMLElement) => {
        el.style.removeProperty("filter");
      });
    }
    await chat.click();
    await captureCardFooter(page, "chat");
    if (width === 960) {
      assert.equal(await views.isVisible(), true);
      assert.equal(await reader.isVisible(), false);
    }
    if (width === 1800) {
      assert.equal(await views.isVisible(), false);
      const cardBox = await article.boundingBox();
      const threadBox = await thread.boundingBox();
      assert.ok(cardBox && threadBox && threadBox.x > cardBox.x + cardBox.width);
    }
    assert.ok(await hitsInside(page, await centre(finish), ".hm-answer-heading button"));
    await reachable(article, "Send");
    assert.equal(await replyField.inputValue(), "A draft that stays put");
    assert.equal(await thread.isVisible(), true);
    await chat.click();
    await button("New task").click();
    const form = draftForm(page);
    await form.getByLabel("Worker").waitFor();
    const start = await reachable(form, "Start task");
    assert.equal(await start.isDisabled(), true);
    assert.equal(await form.evaluate((el: HTMLFormElement) => el.checkValidity()), false);
    if (width === 960)
      assert.ok(
        await form.locator(".hm-frame-body").evaluate((el) => el.scrollHeight > el.clientHeight),
      );
    await form.getByLabel("Repository").selectOption({ index: 1 });
    await form.getByLabel("Brief").fill("Keep the notes");
    await form.getByRole("button", { name: "Refresh connections" }).press("Tab");
    assert.ok(await start.evaluate((el) => el.matches(":focus-visible")));
    await captureCardFooter(page, "new-task");
    await form.getByRole("button", { name: "Discard" }).click();
    await article.waitFor();
  }
  await page.setViewportSize({ width: 960, height: 640 });
  await reader.focus();
  await page.keyboard.press("PageDown");
  await page.waitForFunction(() => (document.querySelector(".hm-frame-body")?.scrollTop ?? 0) > 0);
  await reader.evaluate((el) => {
    el.scrollTop = 0;
  });
  await reader.hover();
  await page.mouse.wheel(0, 90);
  await page.waitForFunction(() => (document.querySelector(".hm-frame-body")?.scrollTop ?? 0) > 0);
  const gutter = () => reader.evaluate((el) => getComputedStyle(el, "::-webkit-scrollbar").width);
  assert.equal(await gutter(), "6px");
  await reader.evaluate((el) => {
    el.scrollTop = 0;
  });
  const track = await reader.boundingBox();
  assert.ok(track);
  await page.mouse.move(track.x + track.width - 3, track.y + 5);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width - 3, track.y + 52, { steps: 5 });
  await page.mouse.up();
  assert.ok(
    await reader.evaluate((el) => el.scrollTop > 0),
    "dragging the thumb scrolls the reader",
  );
  await page.emulateMedia({ forcedColors: "active" });
  assert.notEqual(await gutter(), "6px");
  await reachable(article, "Send");
  assert.ok(await hitsInside(page, await centre(finish), ".hm-answer-heading button"));
  await captureCardFooter(page, "answer-forced-colors");
});

test("desktop: Stack pager keeps icons centered and controls steady from one to two digits", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await page.setViewportSize({ width: 960, height: 640 });
  await button("New task").waitFor();
  await page.evaluate(async () => {
    const repository = await window.aetheris.registerRepository();
    if (!repository) throw new Error("fixture repository not registered");
    await window.aetheris.discover();
    for (let index = 1; index <= 10; index++) {
      await window.aetheris.startTask({
        repositoryId: repository.id,
        base: "HEAD",
        brief: `Inspect note ${index}`,
        backend: "antigravity",
        account: "fixture",
        provider: "offline",
        model: "demo",
      });
    }
  });
  const count = page.locator(".hm-pagination span");
  await count.filter({ hasText: / \/ 10$/ }).waitFor();
  const prev = button("Previous card");
  const next = button("Next card");
  const close = button("Close cards");
  for (let i = 0; i < 9 && (await prev.isEnabled()); i++) await prev.press("Space");
  await page.getByText("1 / 10", { exact: true }).waitFor();
  assert.equal(await prev.isDisabled(), true);
  const positions = () => Promise.all([prev, count, next, close].map(centre));
  const initial = await positions();
  for (const control of [prev, next, close]) {
    assert.deepEqual(await centre(control.locator("svg")), await centre(control));
  }
  assert.ok(initial.every(({ y }) => y === initial[1].y));
  for (let i = 0; i < 9; i++) await next.press("Space");
  await page.getByText("10 / 10", { exact: true }).waitFor();
  assert.deepEqual(await positions(), initial);
  assert.equal(await next.isDisabled(), true);
  assert.ok(await hitsInside(page, initial[3], ".hm-pager button"));
  await captureCardFooter(page, "pager");
  await page.getByRole("tab", { name: "List" }).click();
  const aside = button("Put every card aside");
  const listClose = await centre(close);
  assert.ok((await centre(aside)).x < listClose.x);
  assert.ok(await hitsInside(page, listClose, ".hm-pager button"));
  await aside.press("Space");
  const restore = button("Bring back cards put aside");
  await restore.waitFor();
  assert.equal(await restore.innerText(), "Put aside · 10");
  await restore.click();
  await count.filter({ hasText: / \/ 10$/ }).waitFor();
});

test("desktop: New task is a stack entry that Esc hides with its brief and Discard removes", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes", "claude", "forge");
  await startFrom(page, button, "Inspect notes", "antigravity");
  await page.getByText(/^\d \/ 2$/).waitFor();
  await button("New task").click();
  await draftForm(page).waitFor();
  await page.getByText("1 / 3", { exact: true }).waitFor();
  // Keyboard-only select: Space opens, ArrowDown moves, Enter chooses, and the picker closes.
  const worker = page.getByLabel("Worker");
  await worker.locator('option[value="pi"]').waitFor({ state: "attached" });
  const before = await worker.inputValue();
  await worker.focus();
  await page.keyboard.press("Space");
  await page.locator("select:open").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator("select:open").waitFor({ state: "hidden" });
  assert.notEqual(await worker.inputValue(), before);
  await page.getByLabel("Brief").fill("Keep this brief");
  // Escape inside an open picker closes the picker only.
  const repository = draftForm(page).getByRole("combobox", { name: "Repository" });
  await repository.focus();
  await page.keyboard.press("Space");
  await page.locator("select:open").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("select:open").waitFor({ state: "hidden" });
  assert.equal(await draftForm(page).count(), 1);
  await checkTextarea(page.getByLabel("Brief"));
  assert.equal(await worker.evaluate((el) => getComputedStyle(el).height), "32px");
  await button("Expand cards").click();
  await button("Restore cards").click();
  // Discard takes no number: ⌘2 to ⌘4 never drop a typed brief.
  for (const digit of [2, 3, 4]) {
    await settled(page);
    await page.keyboard.press(`Meta+${digit}`);
  }
  assert.equal(await page.getByLabel("Brief").inputValue(), "Keep this brief");
  // ⌘2 pressed Refresh, and a card that is still loading ignores Escape.
  await draftForm(page).locator('[aria-label="Refresh connections"]:enabled').waitFor();
  // Escape closes the stack; explicitly opening New task shows the same draft.
  await page.getByLabel("Brief").focus();
  await page.keyboard.press("Escape");
  await draftForm(page).waitFor({ state: "hidden" });
  await button("New task").click();
  await draftForm(page).waitFor();
  assert.equal(await page.getByLabel("Brief").inputValue(), "Keep this brief");
  await button("Discard").click();
  await draftForm(page).waitFor({ state: "hidden" });
  await page.getByText("1 / 2", { exact: true }).waitFor();
  await button("New task").click();
  assert.equal(await page.getByLabel("Brief").inputValue(), "");
});

test("desktop: Esc does nothing while Start task is in flight", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  // shortcut: reaches Electron's private handler table; only delays one call.
  await app.evaluate(({ ipcMain }) =>
    new Function(
      "ipcMain",
      `const handlers = ipcMain._invokeHandlers;
      const original = handlers.get("tasks:start");
      if (!original) throw new Error("tasks:start has no handler");
      const gate = new Promise((resolve) => { globalThis.releaseStart = resolve; });
      handlers.set("tasks:start", async (...args) => { await gate; return original(...args); });`,
    )(ipcMain),
  );
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Slow start");
  await button("Start task").click();
  await draftForm(page).locator("fieldset:disabled").first().waitFor();
  await page.evaluate(() =>
    document
      .querySelector('form[aria-label="New task"] h2')
      ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await page.waitForTimeout(300);
  assert.equal(await draftForm(page).count(), 1);
  await app.evaluate("globalThis.releaseStart()");
  await draftForm(page).waitFor({ state: "hidden" });
});

test("desktop: Hide does nothing while Start task is in flight", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  // shortcut: reaches Electron's private handler table; only delays one call.
  await app.evaluate(({ ipcMain }) =>
    new Function(
      "ipcMain",
      `const handlers = ipcMain._invokeHandlers;
      const original = handlers.get("tasks:start");
      if (!original) throw new Error("tasks:start has no handler");
      globalThis.startCalls = 0;
      const gate = new Promise((resolve) => { globalThis.releaseStart = resolve; });
      handlers.set("tasks:start", async (...args) => { globalThis.startCalls++; await gate; return original(...args); });`,
    )(ipcMain),
  );
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Slow start");
  await button("Start task").click();
  await draftForm(page).locator("fieldset:disabled").first().waitFor();
  await button(/^Hide$/).click();
  await page.waitForTimeout(300);
  assert.equal(await draftForm(page).count(), 1);
  await app.evaluate("globalThis.releaseStart()");
  await draftForm(page).waitFor({ state: "hidden" });
  assert.equal(await app.evaluate("globalThis.startCalls"), 1);
});

test("desktop: a task record opens on top of an empty stack, hit-tests as the top layer and Esc hides it", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Check the repository", "pi");
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Check the repository/ })
    .click();
  const record = recordOf(page);
  await record.waitFor();
  await auditControls(page);
  assert.ok(await hitsInside(page, await centre(record), '[aria-label="Task details"]'));
  await record.getByRole("heading", { name: "Check the repository" }).click();
  await page.keyboard.press("Escape");
  await record.waitFor({ state: "hidden" });
  await page.getByRole("region", { name: "Cards" }).waitFor({ state: "hidden" });
});

const appearances = (locator: Locator) =>
  locator.evaluateAll((els) => els.map((el) => getComputedStyle(el).appearance));

test("desktop: a hidden draft is paged back to, a record sits over it, record tabs switch and every select is glass", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("briefing:models");
    ipcMain.handle("briefing:models", () => [
      { model: "m", account: "fixture", provider: "offline", backend: "claude", label: "m" },
    ]);
  });
  await startFrom(page, button, "Check the repository", "pi");
  await startFrom(page, button, "Inspect notes", "antigravity");
  await page.getByText("1 / 1", { exact: true }).waitFor();
  await button("New task").click();
  await page.getByLabel("Brief").fill("Parked brief");
  const form = draftForm(page);
  const formSelects = await appearances(form.locator("select"));
  assert.ok(formSelects.length >= 3);
  assert.ok(
    formSelects.every((a) => a === "base-select"),
    formSelects.join(),
  );
  await button(/^Hide$/).click();
  await form.waitFor({ state: "hidden" });
  // Paging reaches the hidden draft with its brief.
  await button("Next card").click();
  await form.waitFor();
  assert.equal(await page.getByLabel("Brief").inputValue(), "Parked brief");
  await button("New task").click();
  // A record opened from the Tasks panel sits over the draft; Hide shows the draft again.
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Check the repository/ })
    .click();
  const record = recordOf(page);
  await record.waitFor();
  await record.getByRole("heading", { name: "Check the repository" }).click();
  await button(/^Hide$/).click();
  await record.waitFor({ state: "hidden" });
  await form.waitFor();
  // The same record again: tabs switch inside it, and the First Mate picker is glass.
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Check the repository/ })
    .click();
  await record.waitFor();
  await auditControls(page);
  const total = Number(
    (await page.locator(".hm-pager span:not(.hm-divider)").innerText()).split(" / ")[1],
  );
  assert.ok(total >= 2);
  assert.equal(await page.locator(".hm-peek").count(), Math.min(2, total - 1));
  // No peek edge shows in Expanded display or in List view.
  await button("Expand cards").click();
  assert.equal(await page.locator(".hm-peek:visible").count(), 0);
  await button("Restore cards").click();
  assert.equal(await page.locator(".hm-peek:visible").count(), Math.min(2, total - 1));
  await page.getByRole("tab", { name: "List" }).click();
  await page.getByRole("tab", { name: "List", selected: true }).waitFor();
  assert.equal(await page.locator(".hm-peek:visible").count(), 0);
  await page.getByRole("tab", { name: "Stack" }).click();
  await record.waitFor();
  for (const name of ["Workflow", "Graph", "Session", "Changes", "Cards", "First Mate"]) {
    await record.getByRole("button", { name, exact: true }).click();
    assert.equal(
      await record.getByRole("button", { name, exact: true }).getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await recordOf(page).count(), 1);
  }
  const picker = record.getByRole("combobox", { name: /Account and model/ });
  await picker.waitFor();
  assert.deepEqual(await appearances(picker), ["base-select"]);
  await record.locator(".rec-composer").getByLabel("Ask about this task").waitFor();
});

test("desktop: Esc does nothing while a worker message is being sent", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Check the repository", "pi");
  await app.evaluate(({ ipcMain }) =>
    new Function(
      "ipcMain",
      `const handlers = ipcMain._invokeHandlers;
      const original = handlers.get("tasks:control");
      if (!original) throw new Error("tasks:control has no handler");
      const gate = new Promise((resolve) => { globalThis.releaseControl = resolve; });
      handlers.set("tasks:control", async (...args) => { await gate; return original(...args); });`,
    )(ipcMain),
  );
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Check the repository/ })
    .click();
  await button(/^Session$/).click();
  await page.getByLabel("Message the worker").fill("Keep the notes");
  await button("Steer now").click();
  await button(/^Send to /).click();
  await page.locator("fieldset.controls:disabled").waitFor();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  assert.equal(await recordOf(page).count(), 1);
  await app.evaluate("globalThis.releaseControl()");
  await page.getByText(/steer received: Keep the notes/).waitFor();
});

test("desktop: Settings sits in front of the orbit, switches tabs, persists the First Mate model and Esc returns", async (t) => {
  const { profile, projects } = threeRepositories(t);
  const { app, page } = await launchWorkflow(t, projects[0], profile);
  await page.getByRole("button", { name: "New task" }).waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("briefing:models");
    ipcMain.handle("briefing:models", () =>
      ["claude-a", "claude-b"].map((model) => ({
        model,
        account: "fixture",
        provider: "offline",
        backend: "claude",
        label: model,
      })),
    );
  });
  await page.evaluate(() => window.aetheris.discover());
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  await page.evaluate(
    (repositoryId) =>
      window.aetheris.startTask({
        account: "fixture",
        provider: "offline",
        model: "demo",
        base: "main",
        backend: "pi",
        brief: "Orbiting",
        repositoryId,
      }),
    repository.id,
  );
  const crew = page.locator(".hm-crew-btn").first();
  await crew.waitFor({ state: "attached" });
  const former = await crew.boundingBox();
  assert.ok(former);
  // An entry on the stack, so the card slot is drawn too.
  await page.getByRole("button", { name: "New task" }).click();
  await draftForm(page).waitFor();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  const inside = 'section[aria-label="Settings"]';
  const size = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(await hitsInside(page, { x: size.width / 2, y: size.height / 2 }, inside));
  assert.ok(
    await hitsInside(
      page,
      { x: former.x + former.width / 2, y: former.y + former.height / 2 },
      inside,
    ),
  );
  for (const layer of [".hm-stage-layer", ".hm-card-slot"]) {
    const visibility = await page
      .locator(layer)
      .first()
      .evaluate((el) => getComputedStyle(el).visibility);
    assert.equal(visibility, "hidden", `${layer} stays visible under Settings`);
  }
  for (const name of ["Panels", "Repositories", "Models", "Appearance"]) {
    await settings.getByRole("tab", { name }).click();
    assert.equal(await settings.getByRole("tab", { name }).getAttribute("aria-selected"), "true");
  }
  await settings.getByRole("tab", { name: "Repositories" }).click();
  const heading = await settings
    .getByRole("heading", { name: "Repositories", exact: true })
    .boundingBox();
  const register = await settings.getByRole("button", { name: "Register…" }).boundingBox();
  const content = await settings.locator(".st-main").boundingBox();
  assert.ok(heading && register && content);
  assert.ok(Math.abs(heading.y + heading.height / 2 - register.y - register.height / 2) < 1);
  assert.equal(register.x + register.width, content.x + content.width);
  await settings.getByRole("tab", { name: "Models" }).click();
  const model = settings.getByRole("combobox", { name: "First Mate model" });
  const last = model.locator("option", { hasText: "claude-b" });
  await last.waitFor({ state: "attached" });
  const choice = (await last.getAttribute("value")) as string;
  await model.selectOption(choice);
  await page.waitForFunction(
    async (v) => (await window.aetheris.getSetting("firstMateModel")) === v,
    choice,
  );
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "New task" }).waitFor();
  await app.close();
});

async function openModels(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Models" }).click();
  const settings = page.getByRole("region", { name: "Settings" });
  await settings
    .getByRole("combobox", { name: "Default worker" })
    .locator("option", { hasText: "Automatic" })
    .waitFor({ state: "attached" });
  return settings;
}

async function workerDraft(page: Page, repositoryId: string, brief: string) {
  await page.getByRole("button", { name: "New task" }).click();
  const form = draftForm(page);
  await form.getByLabel("Repository").selectOption(repositoryId);
  await form.getByLabel("Brief").fill(brief);
  return form;
}

async function assertStatusReadable(status: Locator) {
  await status.scrollIntoViewIfNeeded();
  assert.ok(
    await status.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()];
      return (
        lines.length > 0 &&
        lines.every(({ left, right, top, bottom }) => {
          if (left < 0 || right > innerWidth || top < 0 || bottom > innerHeight) return false;
          return [left + 1, right - 1].every((x) =>
            el.contains(document.elementFromPoint(x, (top + bottom) / 2)),
          );
        })
      );
    }),
    `Status is clipped: ${await status.innerText()}`,
  );
}

const piWorker = { backend: "pi", model: "demo", provider: "offline", account: "fixture" } as const;

test("desktop: workerModel persists exact account for Ordinary, Forge and confirmed proposals", {
  timeout: 45000,
}, async (t) => {
  const { profile, project } = gitFixture(t);
  const env = { AETHERIS_FIXTURE_ALTERNATE_WORKER: "1" };
  const first = await launchWorkflow(t, project, profile, env);
  const repository = await first.page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  const settings = await openModels(first.page);
  const firstMate = settings.getByRole("combobox", { name: "First Mate model" });
  const defaultWorker = settings.getByRole("combobox", { name: "Default worker" });
  const firstMateChoice = modelKey({ ...piWorker, backend: "claude" });
  await firstMate.selectOption(firstMateChoice);
  await defaultWorker.selectOption(modelKey(alternateWorker));
  await settings.getByText(alternateWorkerLabel, { exact: true }).last().waitFor();
  assert.deepEqual(
    await first.page.evaluate(() => window.aetheris.getSetting("workerModel")),
    alternateWorker,
  );
  assert.equal((await first.page.evaluate(() => window.aetheris.listTasks())).length, 0);
  await first.app.close();

  const { app, page } = await launchWorkflow(t, project, profile, env);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const size of [homeSizes[0], homeSizes[2]]) {
    await page.setViewportSize(size);
    const models = await openModels(page);
    for (const [name, value] of [
      ["First Mate model", firstMateChoice],
      ["Default worker", modelKey(alternateWorker)],
    ]) {
      const picker = models.getByRole("combobox", { name });
      await page.waitForFunction(
        ([label, key]) =>
          document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)?.value === key,
        [name, value],
      );
      await picker.scrollIntoViewIfNeeded();
      assert.ok(await hitsInside(page, await centre(picker), ".st-model select"));
    }
    const status = models.locator("#default-worker-status");
    assert.equal(await status.textContent(), alternateWorkerLabel);
    await assertStatusReadable(status);
    assert.ok(await models.evaluate((el) => el.scrollWidth <= el.clientWidth));
    await models.getByRole("button", { name: "Back to Home" }).click();
    const mode = size === homeSizes[2] ? "Forge" : "Ordinary";
    const form = await workerDraft(page, repository.id, `Default ${mode}`);
    await form.getByRole("radio", { name: mode }).check();
    const start = form.getByRole("button", { name: "Start task" });
    const feedback = form.getByRole("status").filter({ hasText: alternateWorkerLabel });
    await feedback.waitFor();
    await assertStatusReadable(feedback);
    assert.equal(
      await form.getByLabel("Account and model").inputValue(),
      modelKey(alternateWorker),
    );
    assert.ok(await hitsInside(page, await centre(start), ".hm-frame-foot button"));
    await start.click();
    await form.waitFor({ state: "hidden" });
  }

  const override = await workerDraft(page, repository.id, "Override account");
  await override
    .getByLabel("Account and model")
    .selectOption(modelKey({ ...alternateWorker, account: "fixture" }));
  await override.getByRole("button", { name: "Refresh connections" }).click();
  await override.getByRole("button", { name: "Start task" }).click();
  await override.waitFor({ state: "hidden" });
  assert.deepEqual(
    await page.evaluate(() => window.aetheris.getSetting("workerModel")),
    alternateWorker,
  );

  const nextDraft = await workerDraft(page, repository.id, "Fresh draft after override");
  await nextDraft.getByRole("status").filter({ hasText: alternateWorkerLabel }).waitFor();
  assert.equal(
    await nextDraft.getByLabel("Account and model").inputValue(),
    modelKey(alternateWorker),
  );
  await nextDraft.getByRole("button", { name: "Discard" }).click();

  const chat = page.getByLabel("Message Xenon");
  await chat.fill("Add notes with Forge");
  await chat.press("Enter");
  const proposal = page.getByRole("article", { name: "Proposal from Xenon" });
  // The proposal sorts before the open question card and waits behind it.
  await pageTo(page, proposal, "Previous card");
  const recommendation = proposal.getByRole("status").filter({ hasText: alternateWorkerLabel });
  await recommendation.waitFor();
  for (const size of [homeSizes[0], homeSizes[2]]) {
    await page.setViewportSize(size);
    await assertStatusReadable(recommendation);
  }
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 3);
  await proposal.getByRole("button", { name: "Start", exact: true }).click();
  await proposal.waitFor({ state: "hidden" });
  const tasks = (await page.evaluate(() => window.aetheris.listTasks())).reverse();
  const automatic = await openModels(page);
  await automatic.getByRole("combobox", { name: "Default worker" }).selectOption("");
  await automatic
    .getByRole("status")
    .filter({ hasText: "Uses the first eligible worker" })
    .waitFor();
  assert.equal(await page.evaluate(() => window.aetheris.getSetting("workerModel")), null);
  await automatic.getByRole("button", { name: "Back to Home" }).click();
  const fresh = await workerDraft(page, repository.id, "Automatic choice");
  await fresh.getByRole("status").filter({ hasText: "Fixture · pi" }).waitFor();
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 4);
  await app.close();
  const { TaskStore } = await import("../src/main/storage");
  const store = new TaskStore(profile);
  try {
    assert.deepEqual(
      tasks.map(({ id }) => {
        const task = store.get(id);
        assert.ok(task);
        return [task.brief, task.mode, task.backend, task.provider, task.model, task.account];
      }),
      [
        ["Default Ordinary", "ordinary", "claude", "offline", "demo", alternateWorker.account],
        ["Default Forge", "forge", "claude", "offline", "demo", alternateWorker.account],
        ["Override account", "ordinary", "claude", "offline", "demo", "fixture"],
        ["Add notes with Forge", "forge", "claude", "offline", "demo", alternateWorker.account],
      ],
    );
  } finally {
    store.close();
  }
});

test("desktop: workerModel draft keeps its saved account after discovery fails", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile, {
    AETHERIS_FIXTURE_ALTERNATE_WORKER: "1",
  });
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  const connections = await page.evaluate(() => window.aetheris.discover());
  await page.evaluate(
    (value) => window.aetheris.setSetting({ key: "workerModel", value }),
    alternateWorker,
  );
  await app.evaluate(({ ipcMain }, available) => {
    ipcMain.removeHandler("connections:discover");
    ipcMain.handleOnce("connections:discover", () => {
      throw new Error("Fixture discovery failure");
    });
    ipcMain.once("fixture:restore-discovery", () => {
      ipcMain.handle("connections:discover", () => available);
    });
  }, connections);
  const draft = await workerDraft(page, repository.id, "Keep draft account");
  await draft.getByRole("alert").filter({ hasText: "Could not reach the local worker" }).waitFor();
  await page.evaluate(() => window.aetheris.setSetting({ key: "workerModel", value: null }));
  await app.evaluate(({ ipcMain }) => ipcMain.emit("fixture:restore-discovery"));
  await draft.getByRole("button", { name: "Refresh connections" }).click();
  await draft.getByRole("button", { name: "Start task" }).waitFor();
  await draft.getByRole("status").filter({ hasText: "in a separate worktree" }).waitFor();
  assert.equal(await draft.getByLabel("Account and model").inputValue(), modelKey(alternateWorker));
});

test("desktop: workerModel Automatic keeps Forge eligibility through pending More options", async (t) => {
  const { project, profile } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile);
  assert.ok(await page.evaluate(() => window.aetheris.registerRepository()));
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("settings:get");
    let waitForFirstWorkerRead = true;
    ipcMain.handle("settings:get", (_event, key) => {
      if (key !== "workerModel" || !waitForFirstWorkerRead) return null;
      waitForFirstWorkerRead = false;
      return new Promise((resolve) =>
        ipcMain.once("fixture:release-preference", () => resolve(null)),
      );
    });
  });
  const chat = page.getByLabel("Message Xenon");
  await chat.fill("Add notes with Forge");
  await chat.press("Enter");
  const proposal = page.getByRole("article", { name: "Proposal from Xenon" });
  await proposal.getByRole("status").filter({ hasText: "Checking workers" }).waitFor();
  assert.ok(await proposal.getByRole("button", { name: "Start", exact: true }).isDisabled());
  await proposal.getByRole("button", { name: "More options" }).click();
  const draft = draftForm(page);
  assert.ok(await draft.getByRole("radio", { name: "Forge" }).isChecked());
  await draft.getByLabel("Worker").locator("option[value=claude]").waitFor({ state: "attached" });
  await app.evaluate(({ ipcMain }) => ipcMain.emit("fixture:release-preference"));
  assert.equal(await draft.getByLabel("Worker").inputValue(), "claude");
  assert.ok(await draft.getByRole("button", { name: "Start task" }).isEnabled());
});

test("desktop: workerModel blocks missing, unreadable and Forge-incompatible choices until replacement", {
  timeout: 45000,
}, async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page } = await launchWorkflow(t, project, profile);
  const repository = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repository);
  const missing = { ...alternateWorker, account: alternateWorker.account.repeat(2) };
  await page.evaluate(
    (value) => window.aetheris.setSetting({ key: "workerModel", value }),
    missing,
  );
  const settings = await openModels(page);
  await settings
    .getByRole("status")
    .filter({ hasText: `Unavailable: ${missing.backend}` })
    .waitFor();
  const worker = settings.getByRole("combobox", { name: "Default worker" });
  assert.equal(await worker.inputValue(), "unresolved");
  await settings.getByRole("button", { name: "Back to Home" }).click();
  const form = await workerDraft(page, repository.id, "Unavailable default");
  await form.getByRole("status").filter({ hasText: "Default worker unavailable" }).waitFor();
  assert.equal(await form.getByLabel("Account and model").inputValue(), "");
  assert.ok(await form.getByRole("button", { name: "Start task" }).isDisabled());
  await form.getByRole("button", { name: "Discard" }).click();

  const chat = page.getByLabel("Message Xenon");
  await chat.fill("Add notes with Forge");
  await chat.press("Enter");
  const proposal = page.getByRole("article", { name: "Proposal from Xenon" });
  const direct = proposal.getByRole("button", { name: "Start", exact: true });
  await proposal.getByRole("status").filter({ hasText: "Default worker unavailable" }).waitFor();
  assert.ok(await direct.isDisabled());
  const models = await openModels(page);
  await models.getByRole("combobox", { name: "Default worker" }).selectOption(modelKey(piWorker));
  await models.getByRole("status").filter({ hasText: "Fixture · pi" }).waitFor();
  await models.getByRole("button", { name: "Back to Home" }).click();
  await proposal
    .getByRole("status")
    .filter({ hasText: "Default worker does not support Forge" })
    .waitFor();
  assert.ok(await direct.isDisabled());
  await page.emulateMedia({ reducedMotion: "reduce" });
  const more = proposal.getByRole("button", { name: "More options" });
  for (const size of [homeSizes[0], homeSizes[2]]) {
    await page.setViewportSize(size);
    await assertStatusReadable(
      proposal.getByRole("status").filter({ hasText: "does not support Forge" }),
    );
    assert.ok(await hitsInside(page, await centre(more), ".hm-frame-foot button"));
  }
  await proposal.getByLabel("Proposed work").fill("Keep the edited Forge brief");
  await more.click();
  await form
    .getByRole("status")
    .filter({ hasText: "Default worker does not support Forge" })
    .waitFor();
  const forge = form.getByRole("radio", { name: "Forge" });
  const start = form.getByRole("button", { name: "Start task" });
  assert.ok(await forge.isChecked());
  assert.ok(await start.isDisabled());
  await form.getByLabel("Worker").selectOption("claude");
  assert.ok(await forge.isChecked());
  assert.equal((await page.evaluate(() => window.aetheris.listTasks())).length, 0);
  await start.click();
  await form.waitFor({ state: "hidden" });
  assert.deepEqual(await page.evaluate(() => window.aetheris.getSetting("workerModel")), piWorker);

  const again = await openModels(page);
  await again.getByRole("status").filter({ hasText: "Fixture · pi" }).waitFor();
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("settings:set");
    ipcMain.handle("settings:set", () => {
      throw new Error("Fixture save failure");
    });
  });
  await again.getByRole("combobox", { name: "Default worker" }).selectOption("");
  await again.getByRole("alert").filter({ hasText: "Could not save the default worker" }).waitFor();
  assert.equal(
    await again.getByRole("combobox", { name: "Default worker" }).inputValue(),
    modelKey(piWorker),
  );
  assert.deepEqual(await page.evaluate(() => window.aetheris.getSetting("workerModel")), piWorker);
  await again.getByRole("button", { name: "Back to Home" }).click();

  const firstMate = await page.evaluate(() => window.aetheris.getSetting("firstMateModel"));
  await app.evaluate(({ ipcMain }, storedFirstMate) => {
    ipcMain.removeHandler("settings:get");
    ipcMain.handle("settings:get", (_event, key) => {
      if (key === "workerModel") throw new Error("Fixture read failure");
      return key === "firstMateModel" ? storedFirstMate : null;
    });
  }, firstMate);
  await chat.fill("Add unreadable default recovery");
  await chat.press("Enter");
  await pageTo(page, proposal, "Previous card");
  await proposal
    .getByRole("status")
    .filter({ hasText: "Could not read the default worker" })
    .waitFor();
  assert.ok(await direct.isDisabled());
  await proposal.getByRole("button", { name: "More options" }).click();
  await form.getByRole("status").filter({ hasText: "Could not read the default worker" }).waitFor();
  assert.equal(await form.getByLabel("Worker").inputValue(), "");
  assert.ok(await start.isDisabled());
  await form.getByLabel("Worker").selectOption("pi");
  await start.click();
  await form.waitFor({ state: "hidden" });
  assert.deepEqual(
    (await page.evaluate(() => window.aetheris.listTasks()))
      .reverse()
      .map((task) => [task.backend, task.mode, task.brief]),
    [
      ["claude", "forge", "Keep the edited Forge brief"],
      [
        "pi",
        "ordinary",
        // The brief carries the earlier message of the chat too.
        "Add unreadable default recovery\n\nThe user's own messages, oldest first. The last one is the request:\n\nAdd notes with Forge\n\nAdd unreadable default recovery",
      ],
    ],
  );
});

test("desktop: explicit attachments show in image-only answers, results and persistent records", {
  timeout: 30000,
}, async (t) => {
  const { project, profile } = gitFixture(t);
  const art =
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="360" viewBox="0 0 600 360">
    <rect width="600" height="360" fill="#26314b"/><rect x="25" y="25" width="550" height="310" rx="14" fill="#141c2e"/>
    <rect x="25" y="25" width="550" height="41" rx="14" fill="#354461"/>
    <circle cx="49" cy="46" r="5" fill="#f29183"/><circle cx="68" cy="46" r="5" fill="#f5b34a"/>
    <rect x="55" y="92" width="118" height="210" rx="8" fill="#252f46"/>
    <rect x="190" y="92" width="358" height="125" rx="8" fill="#237ba0"/>
    <rect x="210" y="120" width="112" height="10" rx="5" fill="#d0f2ff"/>
    <rect x="210" y="144" width="80" height="6" rx="3" fill="#b5daed"/>
    <rect x="190" y="236" width="171" height="65" rx="8" fill="#38466c"/>
    <rect x="377" y="236" width="171" height="65" rx="8" fill="#375f63"/>
  </svg>`);
  for (const [name, format] of [
    ["overview.png", "png"],
    ["detail.jpg", "jpeg"],
    ["layout.webp", "webp"],
    ["secondary.png", "png"],
  ] as const)
    await sharp(art).toFormat(format).toFile(join(project, name));
  git(project, "add", "overview.png", "detail.jpg", "layout.webp", "secondary.png");
  git(
    project,
    "commit",
    "-qm",
    "Add screenshot fixtures",
    "--",
    "overview.png",
    "detail.jpg",
    "layout.webp",
    "secondary.png",
  );
  const { app, page } = await launchWorkflow(t, project, profile);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const remote: string[] = [];
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) remote.push(request.url());
  });
  await page.getByRole("button", { name: "New task" }).waitFor();
  await page.evaluate(() => window.aetheris.discover());
  const repo = await page.evaluate(() => window.aetheris.registerRepository());
  assert.ok(repo);
  const start = (brief: string, readOnly: boolean) =>
    page.evaluate((details) => window.aetheris.startTask(details), {
      repositoryId: repo.id,
      base: "main",
      provider: "offline",
      account: "fixture",
      model: "demo",
      backend: readOnly ? "pi" : "claude",
      brief,
      readOnly,
    } as const);
  const read = await start("Image-only notes [attachment fixture]", true);
  const answer = page.getByRole("article", { name: `${read.key} check-in` });
  const gallery = answer.getByRole("region", { name: "Attached images" });
  await gallery.getByRole("button", { name: "Enlarge Layout WebP" }).waitFor();
  await page.waitForFunction(
    () =>
      [
        ...document.querySelectorAll<HTMLImageElement>("article .attachment-gallery figure img"),
      ].filter(({ naturalWidth }) => naturalWidth === 600).length === 4,
  );
  assert.equal(await answer.locator(".answer-markdown").count(), 0);
  const thumbnails = await gallery
    .locator("figure img")
    .evaluateAll((images) => images.map((element) => element.getAttribute("src")?.split(";")[0]));
  assert.deepEqual(thumbnails, [
    "data:image/png",
    "data:image/jpeg",
    "data:image/webp",
    "data:image/png",
  ]);
  const capture = async (label: string, target = page) => {
    const dir = process.env.AETHERIS_ATTACHMENT_CAPTURES;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await target.screenshot({ path: join(dir, `${label}.png`) });
  };
  for (const [width, height] of [
    [1100, 760],
    [960, 640],
  ] as const) {
    await page.setViewportSize({ width, height });
    const body = answer.locator(".hm-frame-body");
    const finish = answer.getByRole("button", { name: "Finish task", exact: true });
    // The gallery fits the card at the smallest window, so shrink the card to make it scroll.
    const grip = page.getByRole("button", { name: "Resize cards" });
    if (width === 960) for (let i = 0; i < 10; i++) await grip.press("ArrowUp");
    const before = await finish.boundingBox();
    assert.ok(before);
    assert.ok(await hitsInside(page, await centre(finish), ".hm-answer-heading button"));
    const send = answer.locator(".hm-frame-foot").getByRole("button", { name: "Send" });
    assert.ok(await hitsInside(page, await centre(send), ".hm-frame-foot button"));
    const thumb = gallery.getByRole("button", { name: "Enlarge Secondary PNG" });
    if (width === 960) {
      await body.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      assert.ok(await body.evaluate((element) => element.scrollTop > 0));
      assert.deepEqual(await finish.boundingBox(), before);
    }
    await capture(`answer-${width}x${height}`);
    const thumbBox = await thumb.locator("img").boundingBox();
    await thumb.focus();
    await thumb.press("Enter");
    const viewer = page.getByRole("dialog", { name: "Secondary PNG" });
    await viewer.waitFor();
    const close = viewer.getByRole("button", { name: "Close image" });
    for (const key of ["Tab", "Shift+Tab"]) {
      assert.ok(await close.evaluate((el) => el === document.activeElement));
      await page.keyboard.press(key);
    }
    assert.ok(await close.evaluate((el) => el === document.activeElement));
    assert.equal(await page.locator("#root").getAttribute("inert"), "");
    const imageBox = await viewer.getByRole("img").boundingBox();
    assert.ok(imageBox && thumbBox && imageBox.width > thumbBox.width);
    await capture(`viewer-${width}x${height}`);
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden" });
    assert.equal(await answer.isVisible(), true);
    assert.ok(await thumb.evaluate((el) => el === document.activeElement));
  }
  await page.getByRole("button", { name: "Resize cards" }).dblclick();

  await page.getByRole("button", { name: "Expand cards" }).click();
  const expandedThumb = gallery.getByRole("button", { name: "Enlarge Detail JPEG" });
  await expandedThumb.click();
  const expandedViewer = page.getByRole("dialog", { name: "Detail JPEG" });
  await expandedViewer.waitFor();
  await page.keyboard.press("Escape");
  await expandedViewer.waitFor({ state: "hidden" });
  assert.ok(await expandedThumb.evaluate((el) => el === document.activeElement));
  await page.getByRole("button", { name: "Restore cards" }).click();

  await answer.getByRole("button", { name: "Finish task", exact: true }).click();
  await answer.waitFor({ state: "hidden" });
  const taskRow = () =>
    page.getByRole("region", { name: "Tasks" }).getByRole("button", { name: /Image-only notes/ });
  await taskRow().click();
  const record = recordOf(page);
  const saved = record.getByRole("button", { name: "Enlarge Overview PNG" });
  await saved.waitFor();
  await saved.click();
  await page.getByRole("dialog", { name: "Overview PNG" }).waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await saved.evaluate((el) => el === document.activeElement));
  await capture("record-960x640");

  const edit = await start("Captioned work [attachment fixture]", false);
  const result = page.getByRole("article", { name: `${edit.key} result` });
  const resultThumb = result.getByRole("button", { name: "Enlarge Updated overview" });
  // The result waits behind the open record.
  await pageTo(page, result);
  await resultThumb.waitFor();
  // Images and no work: there is nothing to review.
  await result.getByRole("button", { name: /^Open task/ }).waitFor();
  assert.ok(await hitsInside(page, await centre(resultThumb), ".attachment-gallery button"));
  await result.getByText(/Screenshot: overview.png. Remote Markdown/).waitFor();
  assert.equal(await result.locator(".answer-markdown img").count(), 0);
  assert.equal(await result.locator("img").count(), 1);
  assert.equal(await result.locator(".answer-markdown [src], .answer-markdown [href]").count(), 0);
  assert.equal(
    await page.evaluate(
      async ({ taskId, foreign }) => {
        const owner = (await window.aetheris.listTasks()).find(({ id }) => id === foreign);
        if (!owner?.attachments?.length) throw new Error("Fixture attachment missing");
        return window.aetheris.readAttachment({ taskId, id: owner.attachments[0].id });
      },
      { taskId: edit.id, foreign: read.id },
    ),
    null,
  );
  await assert.rejects(
    page.evaluate(
      (taskId) => window.aetheris.readAttachment({ taskId, id: "../overview.png" }),
      read.id,
    ),
    /Invalid attachment/,
  );
  assert.deepEqual(remote, []);
  await capture("result-960x640");

  await app.close();
  for (const name of ["overview.png", "detail.jpg", "layout.webp", "secondary.png"])
    await rm(join(profile, "worktrees", read.id, name));
  const reopened = await launchWorkflow(t, project, profile);
  await reopened.page.emulateMedia({ reducedMotion: "reduce" });
  await reopened.page.setViewportSize({ width: 1100, height: 760 });
  await reopened.page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Image-only notes/ })
    .click();
  await recordOf(reopened.page).getByRole("button", { name: "Enlarge Layout WebP" }).waitFor();
  assert.equal(
    await reopened.page.getByRole("article", { name: `${read.key} check-in` }).count(),
    0,
  );
  await capture("record-restarted", reopened.page);
});

/** Quit, counting the confirmations: an app with nothing running asks none. */
async function quitCounting(app: Awaited<ReturnType<typeof electron.launch>>) {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => {
      process.stdout.write("quit-asked\n");
      return { response: 1, checkboxChecked: false };
    };
  });
  let asked = false;
  app.process().stdout?.on("data", (data) => {
    asked ||= String(data).includes("quit-asked");
  });
  await app.close();
  return asked;
}

test("desktop: a delivered task keeps its report after a relaunch, hides to Set aside and closes as done", async (t) => {
  const first = await deliverNotes(t, "Prepare changes [pr]");
  const { project, profile } = first;
  await first.app.close();

  const second = await launchWorkflow(t, project, profile);
  const result = second.page.getByRole("article", { name: / result$/ });
  await result.getByText("Notes keep their dates.").waitFor();
  await result.getByRole("button", { name: "Open pull request #19" }).waitFor();
  await result.getByRole("tab", { name: "Changes" }).click();
  await result.getByText("notes.txt").waitFor();
  const [task] = await second.page.evaluate(() => window.aetheris.listTasks());
  assert.equal(task.generation, 1);
  assert.equal(task.conversation, undefined);
  // Review comments can still reach the worker, and nothing claims the session was lost.
  assert.equal(await reply(second.page).count(), 1);
  assert.equal(await result.getByText("this task cannot continue").count(), 0);
  const group = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
  await group(second.page, "Waiting on you").getByText("Prepare changes").waitFor();
  await second.button("Put aside").click();
  await group(second.page, "Set aside").getByText("Prepare changes").waitFor();
  assert.equal(await group(second.page, "Waiting on you").count(), 0);
  await second.app.close();

  const third = await launchWorkflow(t, project, profile);
  await group(third.page, "Set aside").getByText("Prepare changes").waitFor();
  assert.equal(await third.page.getByRole("article").count(), 0);
  await third.button("Bring back cards put aside").click();
  const card = third.page.getByRole("article", { name: / result$/ });
  await group(third.page, "Waiting on you").getByText("Prepare changes").waitFor();
  await card.getByRole("button", { name: "Close as done" }).click();
  await card.getByText("Close this task as done?").waitFor();
  await card.getByText("Its worktree and changes will be kept.").waitFor();
  await card.getByRole("button", { name: "Confirm close" }).click();
  await card.waitFor({ state: "hidden" });
  await group(third.page, "Done").getByText("Prepare changes").waitFor();
  assert.equal(await third.page.getByRole("article").count(), 0);
  assert.equal(await quitCounting(third.app), false);
});

test("desktop: a turn and a plan cut off by a quit come back as cards that continue", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  await startFrom(first.page, first.button, "Inspect notes", "claude", "ordinary");
  await until(first.page, (all) => all[0]?.state === "active");
  await startFrom(first.page, first.button, "Prepare changes", "claude", "forge");
  await reply(first.page).fill("Keep the dates");
  await first.page.getByRole("button", { name: "Answer", exact: true }).click();
  await first.page.getByRole("button", { name: "Approve plan" }).waitFor();
  // Running work asks before the quit, which also shows that the count can be seen.
  assert.equal(await quitCounting(first.app), true);

  const { app, page } = await launchWorkflow(t, project, profile);
  const waiting = page.getByRole("region", { name: "Waiting on you" });
  await waiting.getByRole("button", { name: /Inspect notes.*Continue or drop/ }).waitFor();
  await waiting.getByRole("button", { name: /Prepare changes.*Review plan/ }).waitFor();
  const cut = page.getByRole("article", { name: / cut off$/ });
  const plan = page.getByRole("article", { name: / decision$/ });
  // Page to a card, whichever side of the front one it is on.
  const show = async (card: Locator) => {
    await page.getByRole("article").first().waitFor();
    if (await card.count()) return;
    const next = page.getByRole("button", { name: "Next card" });
    await ((await next.isEnabled())
      ? next
      : page.getByRole("button", { name: "Previous card" })
    ).click();
    await card.waitFor();
  };
  await show(plan);
  await plan.getByText("Aetheris restarted after this plan was shown.").waitFor();
  assert.equal(await plan.getByRole("button", { name: "Approve plan" }).count(), 0);
  await plan.getByRole("button", { name: "Show the plan again" }).click();
  await until(page, (all) => all.some((t) => t.generation === 2 && !!t.conversation?.reply));
  await show(cut);
  await cut.getByText("This turn was cut off when Aetheris stopped.").waitFor();
  await cut.getByRole("button", { name: "Drop task" }).waitFor();
  await cut.getByRole("button", { name: "Continue" }).click();
  await until(page, (all) => all.every((t) => t.generation === 2));
  await app.close();
});

test("desktop: a refused Continue says its reason once and keeps the words", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  await startFrom(first.page, first.button, "Inspect notes", "claude", "ordinary");
  await until(first.page, (all) => all[0]?.state === "active");
  const [started] = await first.page.evaluate(() => window.aetheris.listTasks());
  await quitCounting(first.app);
  renameSync(join(profile, "worktrees", started.id), join(profile, "moved-away"));

  const { app, page } = await launchWorkflow(t, project, profile);
  const cut = page.getByRole("article", { name: / cut off$/ });
  await reply(page).fill("Please carry on");
  await cut.getByRole("button", { name: "Continue" }).click();
  await cut.getByRole("alert").getByText("Original worktree unavailable.").waitFor();
  // The refusal reaches the task after the alert, and the cause stays beside it.
  await until(page, (all) => !!all[0]?.refusal?.startsWith("Original worktree unavailable."));
  await cut.getByText("This turn was cut off").waitFor();
  assert.equal(await cut.getByText("Original worktree unavailable.").count(), 1);
  assert.equal(await reply(page).inputValue(), "Please carry on");
  await app.close();
});

test("desktop: long Set aside and Done lists scroll and leave Waiting on you in view", async (t) => {
  const { profile, project } = gitFixture(t);
  const { TaskStore } = await import("../src/main/storage");
  const store = new TaskStore(profile);
  const insert = (brief: string, state: "active" | "completed") => {
    const id = crypto.randomUUID();
    store.insert({
      id,
      brief,
      mode: "ordinary",
      readOnly: false,
      project: "/project",
      base: "main",
      worktree: `/worktree-${id}`,
      backend: "pi",
      provider: "example",
      account: "opaque",
      model: "example",
      generation: 1,
      sessionRef: "sensitive",
      state: "active",
    });
    if (state === "completed") store.update(id, 1, { state });
  };
  for (let i = 0; i < 40; i++) insert(`Finished ${i}`, "completed");
  // Rows left running become cut-off cards at startup.
  for (let i = 0; i < 12; i++) insert(`Cut off ${i}`, "active");
  store.close();
  const { app, page } = await launchWorkflow(t, project, profile);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].setContentSize(960, 640);
  });
  await page.evaluate(async () => {
    const tasks = await window.aetheris.listTasks();
    await window.aetheris.hideCards({
      hidden: true,
      cards: tasks
        .flatMap((task) => (task.cards ?? []).map(({ ref }) => ({ taskId: task.id, ref })))
        .slice(1),
    });
  });
  const tasks = page.getByRole("region", { name: "Tasks" });
  const group = (name: string) => tasks.getByRole("region", { name, exact: true });
  await group("Set aside").waitFor();
  assert.equal(await group("Waiting on you").getByRole("button").count(), 1);
  assert.equal(await group("Set aside").getByRole("button").count(), 11);
  assert.equal(await group("Done").getByRole("button").count(), 40);
  const row = await group("Waiting on you").getByRole("button").boundingBox();
  assert.ok(row && row.y >= 0 && row.y + row.height <= 640, JSON.stringify(row));
  for (const name of ["Set aside", "Done"]) {
    const list = await group(name)
      .locator("ul")
      .evaluate((ul) => ({
        shown: ul.clientHeight,
        all: ul.scrollHeight,
        end: ul.getBoundingClientRect().bottom,
      }));
    assert.ok(list.shown > 0 && list.shown <= 196 && list.all > list.shown, JSON.stringify(list));
    assert.ok(list.end <= 640, JSON.stringify(list));
  }
  await app.close();
});

test("desktop: closing a delivered task whose worker still waits leaves no quit warning", async (t) => {
  const { app, page, result } = await deliverNotes(t, "Prepare changes [pr]");
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.ok(task.state === "active" || task.state === "awaiting-input", task.state);
  await result.getByRole("button", { name: "Close as done" }).click();
  await result.getByRole("button", { name: "Confirm close" }).click();
  await result.waitFor({ state: "hidden" });
  await page
    .getByRole("region", { name: "Done", exact: true })
    .getByText("Prepare changes")
    .waitFor();
  // The answered permission card stays as "Sent" for two seconds: wait until no card is left.
  await page.getByRole("article").waitFor({ state: "hidden" });
  assert.equal(await quitCounting(app), false);
});

/** Close the window and open it again: the worker keeps running, the renderer starts empty. */
async function reopenWindow(app: Awaited<ReturnType<typeof electron.launch>>, page: Page) {
  await page.close();
  const opened = app.waitForEvent("window", { timeout: 5000 });
  await app.evaluate(({ app }) => {
    app.emit("activate");
  });
  const next = await opened;
  next.setDefaultTimeout(15000);
  return { page: next, button: (name: string | RegExp) => next.getByRole("button", { name }) };
}

test("desktop: a window reopened during a slow start cannot start the task twice", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  // Git runs a smudge filter on checkout, so this one makes adding a worktree slow.
  git(project, "config", "filter.slow.smudge", "sleep 4; cat");
  writeFileSync(join(project, ".git/info/attributes"), "notes.txt filter=slow\n");
  await button("New task").click();
  await button("Register…").click();
  await page.getByLabel("Brief").fill("Inspect notes");
  await page.getByLabel("Worker").selectOption("claude");
  await button("Start task").click();
  await page.getByText("Creating worktree and starting session…").waitFor();

  const second = await reopenWindow(app, page);
  assert.equal(await second.page.getByLabel("Brief").inputValue(), "Inspect notes");
  assert.equal((await second.page.evaluate(() => window.aetheris.listTasks())).length, 0);
  await second.button("Start task").click();
  await second.page.getByRole("form", { name: "New task" }).waitFor({ state: "hidden" });
  assert.equal((await second.page.evaluate(() => window.aetheris.listTasks())).length, 1);
  assert.deepEqual(await second.page.evaluate(() => window.aetheris.getDrafts()), {});
  await app.close();
});

const cardDrafts = async (page: Page) =>
  Object.keys(await page.evaluate(() => window.aetheris.getDrafts())).filter((key) =>
    key.startsWith("card:"),
  );

test("desktop: a brief, an edited proposal and the chat survive closing the window", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await button("New task").click();
  await button("Register…").click();
  await page.getByRole("form", { name: "New task" }).locator("option:checked").first().waitFor({
    state: "attached",
  });
  await page.getByLabel("Brief").fill("Keep this brief");
  // No wait between the last word and the close: nothing may sit in a timer.
  const second = await reopenWindow(app, page);
  await draftForm(second.page).waitFor();
  assert.equal(await second.page.getByLabel("Brief").inputValue(), "Keep this brief");

  // The save leaves with the keystroke: read the store back before React's next task runs.
  const stored = await second.page.getByLabel("Brief").evaluate(async (field) => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    set?.call(field, "Keep this brief");
    set?.call(field, "Keep this brief.");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
    return window.aetheris.getDrafts();
  });
  assert.match(JSON.stringify(stored.entries), /Keep this brief\./);
  await second.page.getByLabel("Brief").fill("Keep this brief");

  await second.page.getByLabel("Message Xenon").fill("add CSV export");
  await second.button("Send").click();
  const proposal = second.page.getByLabel("Proposal from Xenon");
  // The proposal waits behind the restored draft.
  await pageTo(second.page, proposal);
  await proposal.getByLabel("Proposed work").fill("Only the totals");
  await second.page.getByLabel("Message Xenon").fill("half typed");
  const third = await reopenWindow(app, second.page);
  // The draft stays in front: a restored proposal is not a new arrival.
  assert.equal(await third.page.getByLabel("Brief").inputValue(), "Keep this brief");
  assert.equal(await third.page.getByLabel("Message Xenon").inputValue(), "half typed");
  await third.page.locator(".hm-ask", { hasText: "add CSV export" }).waitFor();
  const edited = third.page.getByLabel("Proposal from Xenon").getByLabel("Proposed work");
  await third.button("Next card").click();
  assert.equal(await edited.inputValue(), "Only the totals");
  // Paging away and back keeps the edit too.
  await edited.fill("Only the totals, by month");
  await third.button("Previous card").click();
  await edited.waitFor({ state: "hidden" });
  await third.button("Next card").click();
  assert.equal(await edited.inputValue(), "Only the totals, by month");
  await app.close();
});

test("desktop: paging and closing the window keep a half-answered question flow", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "Prepare changes [lettered]", "claude", "forge");
  const flow = (page: Page) => page.getByRole("article").filter({ has: page.locator(".hm-qflow") });
  const card = flow(page);
  await card.getByRole("radio", { name: /Question cards only/ }).click();
  await card.getByRole("button", { name: "Next", exact: true }).click();
  await button("New task").click();
  await card.waitFor({ state: "hidden" });
  await button("Next card").click();
  await card.getByText("Question 2 of 3").waitFor();
  await card.getByRole("radio", { name: /Home and Session/ }).click();

  const again = await reopenWindow(app, page);
  const restored = flow(again.page);
  await restored.getByText("Question 2 of 3").waitFor();
  const checked = restored.locator('[aria-checked="true"]');
  assert.match(await checked.innerText(), /Home and Session/);
  await restored.getByRole("button", { name: "Back" }).click();
  assert.match(await checked.innerText(), /Question cards only/);
  await app.close();
});

test("desktop: picks and a plan note survive the window and reach the record", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  const { app } = first;
  await startFrom(first.page, first.button, "Prepare changes [ask]", "claude", "forge");
  await first.page.getByRole("radio", { name: /Drop/ }).click();
  const second = await reopenWindow(app, first.page);
  const picked = second.page.getByRole("radio", { name: /Drop/ });
  assert.equal(await picked.getAttribute("aria-checked"), "true");
  // The record reads the same pick as the words it would send.
  await showRecord(second.page);
  assert.equal(await recordOf(second.page).getByLabel("Your answer").inputValue(), "Drop");
  await second.button("Hide").click();
  await second.page.getByRole("button", { name: "Answer", exact: true }).click();
  await second.page.getByRole("checkbox", { name: /Today/ }).click();
  await second.page.getByRole("button", { name: "Answer", exact: true }).click();
  await second.page.getByRole("button", { name: "Approve plan" }).waitFor();

  await reply(second.page).fill("Keep the headers");
  await showRecord(second.page);
  const note = recordOf(second.page).getByLabel("Reply to worker");
  assert.equal(await note.inputValue(), "Keep the headers");
  // The record's field takes lines, the card's takes one: a line break must not join the words.
  await note.fill("Keep the footers\nand the dates");
  await second.button("Hide").click();
  assert.equal(await reply(second.page).inputValue(), "Keep the footers and the dates");
  const third = await reopenWindow(app, second.page);
  assert.equal(await reply(third.page).inputValue(), "Keep the footers and the dates");
  assert.equal((await cardDrafts(third.page)).length, 1);
  // A decision without a send of the note still drops the draft.
  await third.page.getByRole("button", { name: "Decline" }).click();
  await until(third.page, (all) => !!all[0]?.conversation?.text.includes("I do not approve"));
  // The draft goes once the send returns, which can be after the worker's answer shows.
  for (let i = 0; i < 100 && (await cardDrafts(third.page)).length > 0; i++)
    await third.page.waitForTimeout(50);
  assert.deepEqual(await cardDrafts(third.page), []);
  await app.close();
});

test("desktop: an open question returns after a relaunch with the typed words and sends them", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  await startFrom(first.page, first.button, "Prepare changes", "claude", "forge");
  await reply(first.page).fill("Yes, keep them");
  await first.app.close();

  const { app, page } = await launchWorkflow(t, project, profile);
  assert.equal(await reply(page).inputValue(), "Yes, keep them");
  // A refused Continue (the worktree is gone) keeps the words.
  const worktrees = join(profile, "worktrees");
  const [name] = readdirSync(worktrees);
  renameSync(join(worktrees, name), join(profile, "moved"));
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await page.getByRole("article").getByRole("alert").waitFor();
  assert.equal(await reply(page).inputValue(), "Yes, keep them");
  assert.equal((await cardDrafts(page)).length, 1);
  renameSync(join(profile, "moved"), join(worktrees, name));
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await until(page, (all) => !!all[0]?.conversation?.text.includes("Yes, keep them"));
  assert.deepEqual(await cardDrafts(page), []);
  await app.close();
});

test("desktop: drafts that cannot be read are never overwritten", async (t) => {
  const { profile, project } = gitFixture(t);
  const { app, page, button } = await launchWorkflow(t, project, profile);
  await button("New task").click();
  await page.getByLabel("Brief").fill("Stored brief");
  // shortcut: reaches Electron's private handler table to make one load fail.
  await app.evaluate(({ ipcMain }) => {
    const { _invokeHandlers } = ipcMain as unknown as {
      _invokeHandlers: Map<string, Parameters<typeof ipcMain.handle>[1]>;
    };
    Object.assign(globalThis, { list: _invokeHandlers.get("drafts:list") });
    ipcMain.removeHandler("drafts:list");
    ipcMain.handle("drafts:list", () => {
      throw new Error("unreadable");
    });
  });
  const second = await reopenWindow(app, page);
  await second.button("New task").click();
  await second.page.getByLabel("Brief").fill("Typed over nothing");
  await app.evaluate(({ ipcMain }) => {
    const { list } = globalThis as unknown as { list: Parameters<typeof ipcMain.handle>[1] };
    ipcMain.removeHandler("drafts:list");
    ipcMain.handle("drafts:list", list);
  });
  const third = await reopenWindow(app, second.page);
  assert.equal(await third.page.getByLabel("Brief").inputValue(), "Stored brief");
  await app.close();
});

const recordTab = (page: Page, name: string) =>
  recordOf(page).getByRole("button", { name, exact: true });

async function search(page: Page, words: string) {
  await page.keyboard.press("Meta+k");
  const box = page.getByRole("combobox", { name: "Search tasks, cards and settings" });
  await box.fill(words);
  return box;
}

test("desktop: the Cards tab keeps every card with its answer, masked, and search opens it", async (t) => {
  const secret = `sk-${"a1".repeat(12)}`;
  const delivered = await deliverNotes(t, "Prepare changes [pr]", `use ${secret}`);
  const { app, page } = delivered;
  await app.evaluate(({ shell }) => {
    shell.openExternal = async () => {};
  });
  await showRecord(page);
  await recordTab(page, "Cards").click();
  const history = recordOf(page).getByRole("region", { name: "Card history" });
  await history.getByText("You: Keep the dates").waitFor();
  await history.getByText("You: Approved: use [credential]").waitFor();
  await history.getByText("You: Allowed").waitFor();
  // The report echoes the note, and only the newest report opens the pull request.
  await history.getByText(/added: use \[credential\]/).waitFor();
  await history.getByText("notes.txt").first().waitFor();
  await history.getByRole("button", { name: "Open pull request" }).click();
  assert.equal(await history.getByRole("alert").count(), 0);
  assert.ok(!(await history.textContent())?.includes(secret));
  await capture("cards-tab", page);
  await page.getByRole("button", { name: /^Hide$/ }).click();
  await recordOf(page).waitFor({ state: "hidden" });

  // A card result opens the record on Cards, also when the record is already open elsewhere.
  await showRecord(page);
  await recordTab(page, "Workflow").click();
  const box = await search(page, "Notes keep their dates");
  await page.getByRole("option", { name: /Notes keep their dates/ }).waitFor();
  await capture("search", page);
  await box.press("Enter");
  await recordOf(page).getByRole("region", { name: "Card history" }).waitFor();
  assert.equal(await recordTab(page, "Cards").getAttribute("aria-pressed"), "true");

  const settings = await search(page, "repos");
  await page.getByRole("option", { name: "Repositories" }).waitFor();
  await settings.press("Enter");
  await page.getByRole("tab", { name: "Repositories", selected: true }).waitFor();
  await app.close();
});

test("desktop: search finds tasks that Done and the rail no longer list", async (t) => {
  const { profile, project } = gitFixture(t);
  const { TaskStore } = await import("../src/main/storage");
  const store = new TaskStore(profile);
  const insert = (brief: string, state: "completed" | "failed") => {
    const id = crypto.randomUUID();
    store.insert({
      id,
      brief,
      mode: "ordinary",
      readOnly: false,
      project: "/project",
      base: "main",
      worktree: `/worktree-${id}`,
      backend: "pi",
      provider: "example",
      account: "opaque",
      model: "example",
      generation: 1,
      sessionRef: "sensitive",
      state: "active",
    });
    store.update(id, 1, { state });
    return id;
  };
  const old = insert("Rotate the signing key", "completed");
  for (let i = 0; i < 9; i++) insert(`Finished ${i}`, "completed");
  insert("Migrate the archive", "failed");
  const noisy = insert("Finished 9", "completed");
  for (let i = 1; i <= 21; i++)
    store.cards.sync(noisy, i, {
      offers: [],
      reply: { id: `r${i}`, revision: 1 },
      text: `Common words ${i}`,
    });
  store.cards.close(noisy);
  store.close();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(profile, "tasks", "state.sqlite"));
  const eightDays = Date.now() - 8 * 24 * 60 * 60 * 1000;
  db.prepare("UPDATE tasks SET endedAt = ? WHERE id = ?").run(eightDays, old);
  db.close();

  const { app, page } = await launchWorkflow(t, project, profile);
  const tasks = page.getByRole("region", { name: "Tasks" });
  await tasks.getByRole("button", { name: /Finished 0/ }).waitFor();
  assert.equal(await tasks.getByText("Rotate the signing key").count(), 0);
  assert.equal(await tasks.getByText("Migrate the archive").count(), 0);

  await page.getByRole("button", { name: "Search tasks, cards and settings" }).click();
  const box = page.getByRole("combobox", { name: "Search tasks, cards and settings" });
  await box.fill("signing rotate");
  await page.getByRole("option", { name: /Rotate the signing key/ }).waitFor();
  await box.press("Enter");
  await recordOf(page).getByRole("heading", { name: "Rotate the signing key" }).waitFor();
  assert.equal(await recordTab(page, "Cards").getAttribute("aria-pressed"), "true");
  await recordOf(page).getByText("No saved cards for this task.").waitFor();

  const again = await search(page, "archive");
  await page.getByRole("option", { name: /Migrate the archive/ }).waitFor();
  await again.press("Enter");
  await recordOf(page).getByRole("heading", { name: "Migrate the archive" }).waitFor();

  await search(page, "common words");
  const found = page.getByRole("group", { name: "Cards · newest 20" });
  await found.getByRole("option", { name: /Common words 21/ }).waitFor();
  assert.equal(await found.getByRole("option").count(), 20);
  await page.keyboard.press("Escape");

  await search(page, "nothing has these words");
  await page.getByRole("dialog", { name: "Search" }).getByText("No matches").waitFor();
  await app.close();
});

test("desktop: a saved step question resumes with its question quoted", async (t) => {
  const { profile, project } = gitFixture(t);
  const first = await launchWorkflow(t, project, profile);
  await startFrom(first.page, first.button, "Prepare changes [ask]", "claude", "forge");
  await first.page.getByRole("radio", { name: /Drop/ }).waitFor();
  await first.app.close();
  const { app, page } = await launchWorkflow(t, project, profile);
  await page.getByRole("radio", { name: /Drop/ }).click();
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await until(page, (all) => !!all[0]?.conversation?.text.includes("Drop"));
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.match(task.conversation?.text ?? "", /You asked "Keep the dates\?"\. My answer: Drop/);
  await app.close();
});

const cardFront = (page: Page, text: string) => page.getByRole("article").filter({ hasText: text });

async function launchGated(t: TestContext, env: Record<string, string> = {}) {
  const { profile, project } = gitFixture(t);
  const gate = await mkdtemp(join(tmpdir(), "aetheris-gate-"));
  t.after(() => rm(gate, { recursive: true, force: true }));
  const launched = await launchWorkflow(t, project, profile, {
    ...env,
    AETHERIS_FIXTURE_GATE: gate,
  });
  await launched.page.emulateMedia({ reducedMotion: "reduce" });
  return { ...launched, gate, profile, project };
}

const openOffers = async (page: Page) =>
  (await page.evaluate(() => window.aetheris.listTasks())).flatMap(
    (task) => task.conversation?.offers ?? [],
  ).length;

test("desktop: an arrival waits behind the open card, and Show the card brings back one put aside", async (t) => {
  const { app, page, button, gate } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [gate:late]", "claude");
  await startFrom(page, button, "Inspect notes", "antigravity");
  const open = cardFront(page, "is waiting for you");
  await open.waitFor();
  const field = open.getByLabel(/^Reply to /);
  await field.fill("half a reply");

  // A proposal sorts before the open card, and it still waits behind it.
  const chat = page.getByLabel("Message Xenon");
  await chat.fill("add CSV export");
  await chat.press("Enter");
  await page.getByText("2 / 2", { exact: true }).waitFor();
  writeFileSync(join(gate, "late"), "");
  await page.getByText("2 / 3", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "half a reply");
  assert.equal(await page.getByLabel("Proposal from Xenon").count(), 0);
  assert.ok(await chat.evaluate((el) => el === document.activeElement));

  const late = cardFront(page, "$ echo late");
  await pageTo(page, late);
  await page.getByRole("button", { name: "Put aside", exact: true }).click();
  await late.waitFor({ state: "hidden" });
  // Another card is on show when the put-aside one is asked for.
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /gate:late/ })
    .click();
  await recordOf(page).getByRole("button", { name: "Show the card" }).click();
  await late.waitFor();
  await app.close();
});

/** A task with three commands to allow, the first one's card in front for its half second. */
async function launchPermissions(t: TestContext) {
  const launched = await launchGated(t);
  const { page, button } = launched;
  await startFrom(page, button, "Prepare changes [permissions]", "pi");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  await settled(page);
  return launched;
}

/**
 * Makes the page press ⌘1 the moment `selector` shows, or is gone. Await it before the cause, then
 * await what it returns: that settles once ⌘1 was pressed.
 */
async function armOne(page: Page, selector: string, shows: boolean) {
  const armed = await page.evaluateHandle(
    ([selector, shows]) => ({
      pressed: new Promise<void>((resolve, reject) => {
        setTimeout(() => reject(new Error(`${selector} did not change`)), 10_000);
        new MutationObserver((_, watch) => {
          if (!!document.querySelector(selector) !== shows) return;
          watch.disconnect();
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "1", code: "Digit1", metaKey: true }),
          );
          resolve();
        }).observe(document.body, { subtree: true, childList: true });
      }),
    }),
    [selector, shows] as const,
  );
  return () => armed.evaluate(({ pressed }) => pressed);
}

/**
 * Answers with Allow, then, in the page and `delay` after the next command shows with a button that
 * would take it, clicks Allow or presses ⌘1. Returns how long after the swap that was.
 */
// No named function inside: tsx would wrap it in a helper the page does not have.
const allowTwice = (root: Locator, how: "click" | "key", delay = 0) =>
  root.evaluate(
    (el, { how, delay }) =>
      new Promise<number>((resolve, reject) => {
        // Without the guard everything gets approved and no next command comes: fail, not hang.
        setTimeout(() => reject(new Error("no next command")), 10_000);
        const first = el.querySelector("pre.hm-command")?.textContent;
        let swapped: number | undefined;
        const watch = new MutationObserver(async () => {
          const now = el.querySelector("pre.hm-command")?.textContent;
          if (!now || now === first) return;
          swapped ??= performance.now();
          const button = Array.from(el.querySelectorAll("button")).find(
            (b) => b.textContent === "Allow",
          );
          if (!button || button.disabled) return;
          watch.disconnect();
          if (delay) await new Promise((wait) => setTimeout(wait, delay));
          if (how === "click") button.click();
          else
            window.dispatchEvent(
              new KeyboardEvent("keydown", { key: "1", code: "Digit1", metaKey: true }),
            );
          resolve(performance.now() - swapped);
        });
        watch.observe(el, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        Array.from(el.querySelectorAll("button"))
          .find((b) => b.textContent === "Allow")
          ?.click();
      }),
    { how, delay },
  );

test("desktop: a second click or ⌘1 within half a second approves no command unread", async (t) => {
  const { app, page, button } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [permissions]", "pi");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  const stays = async (open: number) => {
    await page.waitForTimeout(800);
    assert.equal(await openOffers(page), open);
  };

  // On the stack card, the next command takes the place of "Sent".
  await settled(page);
  assert.ok((await allowTwice(page.locator(".hm-card-slot"), "click")) < 500);
  await stays(2);

  // On the record, it takes the place of the command just answered.
  await showRecord(page);
  const record = recordOf(page);
  await record.getByRole("button", { name: "Session", exact: true }).click();
  await settled(page);
  assert.ok((await allowTwice(record, "click")) < 500);
  await stays(1);
  await settled(page);
  assert.ok((await allowTwice(record, "key")) < 500);
  await stays(1);

  // Seen for half a second, the same button works.
  await record.getByRole("button", { name: "Allow", exact: true }).click();
  await until(
    page,
    (all) =>
      all[0]?.conversation?.text === "status allowed, log allowed, list allowed, diff allowed",
  );
  await app.close();
});

test("desktop: a click a quarter of a second after the next command shows approves nothing", async (t) => {
  const { app, page } = await launchPermissions(t);
  const after = await allowTwice(page.locator(".hm-card-slot"), "click", 250);
  assert.ok(after >= 250 && after < 500, `${after} ms`);
  await page.waitForTimeout(800);
  assert.equal(await openOffers(page), 2);
  await app.close();
});

test("desktop: Enter in Why not? denies no command that just came to the front", async (t) => {
  const { app, page } = await launchPermissions(t);
  // Inside the page: a round trip could take longer than the half second.
  await page.locator(".hm-stack").evaluate(
    (el) =>
      new Promise<void>((resolve, reject) => {
        setTimeout(() => reject(new Error("no next command")), 10_000);
        const first = el.querySelector("pre.hm-command")?.textContent;
        new MutationObserver((_, watch) => {
          const now = el.querySelector("pre.hm-command")?.textContent;
          if (!now || now === first) return;
          watch.disconnect();
          const field = el.querySelector<HTMLInputElement>('article input[aria-label^="Reply to"]');
          field?.focus();
          field?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
          resolve();
        }).observe(el, { subtree: true, childList: true, characterData: true });
        el.querySelector<HTMLButtonElement>('[aria-label="Next card"]')?.click();
      }),
  );
  await page.waitForTimeout(800);
  assert.equal(await openOffers(page), 3);
  // Seen for half a second, the same key denies.
  await page.waitForFunction(() => document.activeElement?.matches("article input"));
  await page.keyboard.press("Enter");
  await until(page, (all) => all[0]?.conversation?.offers.length === 2);
  await app.close();
});

test("desktop: ⌘1 answers nothing behind Search, nor as soon as Search closes", async (t) => {
  const { app, page } = await launchPermissions(t);
  await page.keyboard.press("Meta+1");
  await page.keyboard.press("Meta+k");
  await page.getByRole("dialog", { name: "Search" }).waitFor();
  // The next command comes to the front behind Search and has its half second there.
  await page.getByText("$ git log --oneline -1").waitFor();
  await settled(page);
  await page.keyboard.press("Meta+1");
  await page.waitForTimeout(600);
  assert.equal(await openOffers(page), 2);

  const pressed = await armOne(page, "dialog.hm-search", false);
  await page.keyboard.press("Escape");
  await pressed();
  await page.waitForTimeout(800);
  assert.equal(await openOffers(page), 2);
  await page.keyboard.press("Meta+1");
  await until(page, (all) => all[0]?.conversation?.offers.length === 1);
  await app.close();
});

test("desktop: ⌘1 twice on Review answers does not send them unread", async (t) => {
  const { app, page, button } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [lettered]", "claude", "forge");
  const card = page.getByRole("article").filter({ has: page.locator(".hm-qflow") });
  await card.getByRole("radio", { name: /Question cards only/ }).click();
  await page.keyboard.press("Meta+1");
  await card.getByRole("radio", { name: /Home and Session/ }).click();
  await page.keyboard.press("Meta+1");
  await card.getByLabel("Answer to question 3").fill("keep it opaque");

  const pressed = await armOne(page, ".hm-review", true);
  await page.keyboard.press("Meta+1");
  await pressed();
  await page.waitForTimeout(800);
  await card.getByText("Check your answers").waitFor();
  const text = () =>
    page.evaluate(async () => (await window.aetheris.listTasks())[0]?.conversation?.text ?? "");
  assert.doesNotMatch(await text(), /Reply:/);
  // Seen for half a second, the same key sends.
  await page.keyboard.press("Meta+1");
  await until(page, (all) => /Reply: /.test(all[0]?.conversation?.text ?? ""));
  await app.close();
});

test("desktop: a held ⌘1 answers one command only", async (t) => {
  const { app, page } = await launchPermissions(t);
  await page.keyboard.down("Meta");
  // Every `down` after the first is a repeat. Long enough for the next command to take its place.
  for (let held = 0; held < 3500; held += 100) {
    await page.keyboard.down("Digit1");
    await page.waitForTimeout(100);
  }
  await page.keyboard.up("Digit1");
  await page.keyboard.up("Meta");
  assert.equal(await openOffers(page), 2);
  await app.close();
});

test("desktop: a held Enter answers one command only, on the card and in the record", async (t) => {
  const { app, page, button } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [permissions]", "pi");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  // Every `down` after the first is a repeat, as with a key held on the keyboard.
  const hold = async (surface: Locator, ms: number) => {
    await settled(page);
    await surface.getByRole("button", { name: "Allow", exact: true }).focus();
    for (let held = 0; held < ms; held += 100) {
      await page.keyboard.down("Enter");
      await page.waitForTimeout(100);
    }
    await page.keyboard.up("Enter");
  };

  // Long enough for "Sent" to leave and the next command to take the card's place.
  await hold(page.getByRole("article"), 3500);
  await page.getByText("$ git log --oneline -1").waitFor();
  assert.equal(await openOffers(page), 2);

  await showRecord(page);
  const record = recordOf(page);
  await record.getByRole("button", { name: "Session", exact: true }).click();
  await hold(record, 1500);
  assert.equal(await openOffers(page), 1);
  await app.close();
});

test("desktop: a revised plan that appears after Sent cannot be approved unread", async (t) => {
  const { app, page, button } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [pr]", "claude", "forge");
  await settled(page);
  await reply(page).fill("Keep the dates");
  await reply(page).press("Enter");
  await cardFront(page, "Prompt: Keep the dates").waitFor();
  await page.getByRole("button", { name: "Approve plan" }).waitFor();
  await reply(page).fill("Use ISO dates");
  await settled(page);
  await page.locator(".hm-card-slot").evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let gone = false;
        const watch = new MutationObserver(() => {
          const approve = Array.from(el.querySelectorAll("button")).find(
            (b) => b.textContent === "Approve plan",
          );
          if (!approve) gone = true;
          else if (gone && !approve.disabled) {
            watch.disconnect();
            approve.click();
            resolve();
          }
        });
        watch.observe(el, { subtree: true, childList: true, attributes: true });
        Array.from(el.querySelectorAll("button"))
          .find((b) => b.textContent === "Send")
          ?.click();
      }),
  );
  await page.waitForTimeout(800);
  assert.equal(await openOffers(page), 1);
  const [task] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(task.conversation?.offers[0]?.kind, "plan");
  await page.getByRole("button", { name: "Approve plan" }).click();
  await cardFront(page, "Allow Edit?").waitFor();
  await app.close();
});

/** Focus is on the front card's element or in the message box, never on the page or a button. */
const onCardOrBox = (page: Page) =>
  page.waitForFunction(() => document.activeElement?.matches(".hm-stack-card, .hm-input"));
const onCard = (page: Page) =>
  page.waitForFunction(() => document.activeElement?.matches(".hm-stack-card"));

test("desktop: Start, Approve plan and Allow work from the keyboard alone and keep focus", async (t) => {
  const { app, page } = await launchGated(t);
  await page.locator(".hm-input:enabled").waitFor();
  assert.ok(await page.evaluate(() => window.aetheris.registerRepository()));
  await page.keyboard.press("Meta+l");
  await page.waitForFunction(() => document.activeElement?.matches(".hm-input"));
  await page.keyboard.type("Add notes with Forge");
  await page.keyboard.press("Enter");
  await page.getByLabel("Proposal from Xenon").waitFor();

  // Right after launch, focus is on the page.
  const second = await reopenWindow(app, page);
  const view = second.page;
  await view.emulateMedia({ reducedMotion: "reduce" });
  await view
    .getByRole("button", { name: "Start", exact: true })
    .and(view.locator(":enabled"))
    .waitFor();
  await settled(view);
  assert.equal(await view.evaluate(() => document.activeElement === document.body), true);
  await view.keyboard.press("Meta+1");
  await onCardOrBox(view);

  // The worker's question arrives while the cursor is wherever Start left it: Tab back to its field.
  const answer = view.getByRole("article").getByLabel(/^Reply to /);
  await answer.waitFor();
  await onCardOrBox(view);
  for (let i = 0; i < 40 && !(await answer.evaluate((el) => el === document.activeElement)); i++)
    await view.keyboard.press("Shift+Tab");
  await view.keyboard.type("Keep the dates");
  await settled(view);
  await view.keyboard.press("Enter");
  await onCardOrBox(view);

  const approve = view.getByRole("button", { name: "Approve plan" });
  await approve.waitFor();
  await settled(view);
  await view.keyboard.press("Meta+1");
  await onCardOrBox(view);

  const permission = cardFront(view, "Allow Edit?");
  await permission.waitFor();
  await onCardOrBox(view);
  await settled(view);
  // Enter on the card itself approves nothing.
  await view.keyboard.press("Enter");
  assert.equal(await openOffers(view), 1);
  await view.keyboard.press("Meta+1");
  await until(view, (all) => all[0]?.state === "completed");
  await onCardOrBox(view);
  await app.close();
});

test("desktop: shortcuts page, put aside, open Settings and deny without reaching Drop task", async (t) => {
  const { app, page, button } = await launchGated(t);
  await startFrom(page, button, "Prepare changes [permissions]", "pi");
  await until(page, (all) => all[0]?.conversation?.offers.length === 3);
  const at = (text: string) => page.getByText(text, { exact: true }).waitFor();
  await at("1 / 3");
  await settled(page);
  await page.keyboard.press("Meta+Shift+BracketRight");
  await at("2 / 3");
  await settled(page);
  await page.keyboard.press("Meta+Shift+BracketLeft");
  await at("1 / 3");
  await settled(page);
  // No wrap.
  await page.keyboard.press("Meta+Shift+BracketLeft");
  await at("1 / 3");
  await page.keyboard.press("Meta+Shift+m");
  await at("1 / 2");

  // Covered by Settings, no number answers.
  await page.keyboard.press("Meta+,");
  await page.getByRole("tab", { name: "Appearance", selected: true }).waitFor();
  await page.waitForTimeout(600);
  await page.keyboard.press("Meta+1");
  await button("Back to Home").click();
  assert.equal(await openOffers(page), 3);

  // A card asks Enter for nothing, and Enter on the record's Allow leaves focus on the card.
  await showRecord(page);
  const record = recordOf(page);
  await record.getByRole("button", { name: "Session", exact: true }).click();
  await settled(page);
  await record.getByRole("button", { name: "Allow", exact: true }).focus();
  await page.keyboard.press("Enter");
  await until(page, (all) => all[0]?.conversation?.offers.length === 2);
  await onCard(page);
  await settled(page);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  assert.equal(await openOffers(page), 2);

  // ⌘2 is Deny here too: Close as done and Drop task take no number.
  await page.keyboard.press("Meta+2");
  await until(page, (all) => all[0]?.conversation?.offers.length === 1);
  assert.equal(await page.getByText("Drop this task?").count(), 0);
  assert.equal(await page.getByText("Close this task as done?").count(), 0);
  await onCard(page);

  // ⌘3 is Allow all as on the card: Show the card, in between on screen, takes no number.
  await record.getByRole("button", { name: "Show the card" }).waitFor();
  await settled(page);
  await page.keyboard.press("Meta+3");
  await until(page, (all) => /diff allowed$/.test(all[0]?.conversation?.text ?? ""));

  await page.keyboard.press("Meta+l");
  await page.waitForFunction(() => document.activeElement?.matches(".hm-input"));
  await app.close();
});

test("desktop: after Settings, focus is where it was and the card knows that Auto-allow is on", async (t) => {
  const { app, page, button } = await launchPermissions(t);
  const [{ repository }] = await page.evaluate(() => window.aetheris.listTasks());
  const note = `Auto-allow is on for ${repository}. This request came before it, so it still needs your answer.`;
  const card = page.getByRole("article");
  await card.getByRole("button", { name: "Auto-allow", exact: true }).click();
  const mode = page.getByRole("combobox", { name: `Action permissions for ${repository}` });
  await mode.selectOption("auto-allow");
  await button("Enable Auto-allow").click();
  await mode.locator('option:checked[value="auto-allow"]').waitFor({ state: "attached" });
  await button("Back to Home").click();
  await onCard(page);
  await card.getByText(note).waitFor();
  assert.equal(await openOffers(page), 3);

  await page.keyboard.press("Meta+l");
  await page.waitForFunction(() => document.activeElement?.matches(".hm-input"));
  await page.keyboard.press("Meta+,");
  await page.getByRole("tab", { name: "Appearance", selected: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.matches(".hm-input"));

  await showRecord(page);
  await recordOf(page).getByRole("button", { name: "Session", exact: true }).click();
  await recordOf(page).getByText(note).waitFor();
  await app.close();
});

/** What the stand-in for the menu bar and Dock holds. */
const attention = (app: Awaited<ReturnType<typeof electron.launch>>) =>
  app.evaluate(() => {
    const { count, bounces, front } = (globalThis as unknown as { attention: Attention }).attention;
    return { count, bounces, front };
  });

async function attentionIs(
  app: Awaited<ReturnType<typeof electron.launch>>,
  expected: Partial<Awaited<ReturnType<typeof attention>>>,
) {
  let now = await attention(app);
  const met = () =>
    Object.entries(expected).every(([key, value]) => Reflect.get(now, key) === value);
  for (let i = 0; i < 100 && !met(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    now = await attention(app);
  }
  assert.deepEqual(now, { ...now, ...expected });
}

const clickCount = (app: Awaited<ReturnType<typeof electron.launch>>) =>
  app.evaluate(() => (globalThis as unknown as { attention: Attention }).attention.click());

test("desktop: the menu bar counts waiting tasks, the Dock bounces for each, and a click opens the older card", async (t) => {
  const { app, page, button, gate } = await launchGated(t);
  // Started first, asks last: the click goes by the card's age, not the task's.
  await startFrom(page, button, "Prepare changes [gate:younger]", "claude");
  await startFrom(page, button, "Inspect changes [gate:older]", "claude");
  // A proposal is in front of every task's card, and neither counts nor bounces.
  const chat = page.getByLabel("Message Xenon");
  await chat.fill("add CSV export");
  await chat.press("Enter");
  await page.getByLabel("Proposal from Xenon").waitFor();
  await attentionIs(app, { count: 0, bounces: 0, front: true });

  await page.close();
  await attentionIs(app, { front: false });
  writeFileSync(join(gate, "older"), "");
  await attentionIs(app, { count: 1, bounces: 1 });
  writeFileSync(join(gate, "younger"), "");
  await attentionIs(app, { count: 2, bounces: 2 });

  const opened = app.waitForEvent("window", { timeout: 5000 });
  await clickCount(app);
  const next = await opened;
  next.setDefaultTimeout(5000);
  await next.emulateMedia({ reducedMotion: "reduce" });
  const older = cardFront(next, "$ echo older");
  const younger = cardFront(next, "$ echo younger");
  await older.waitFor();
  await attentionIs(app, { count: 2, front: true });

  // With the window open, and Search over it.
  await settled(next);
  await pageTo(next, younger);
  await next.keyboard.press("Meta+k");
  const searchBox = next.getByRole("dialog", { name: "Search" });
  await searchBox.waitFor();
  await clickCount(app);
  await searchBox.waitFor({ state: "hidden" });
  await older.waitFor();

  // With Settings over Home.
  await settled(next);
  await pageTo(next, younger);
  await next.getByRole("button", { name: "Settings", exact: true }).click();
  await next.getByRole("tab", { name: "Panels" }).waitFor();
  await clickCount(app);
  await next.getByRole("tab", { name: "Panels" }).waitFor({ state: "hidden" });
  await older.waitFor();
  assert.equal(await next.locator(".under-settings").count(), 0);

  // An arrival while the app is in front counts and does not bounce.
  await startFrom(
    next,
    (name) => next.getByRole("button", { name }),
    "Review changes [gate:third]",
    "claude",
  );
  writeFileSync(join(gate, "third"), "");
  await attentionIs(app, { count: 3, bounces: 2 });
  await app.close();
});

test("desktop: a click on the menu-bar count closes an image of the card it opens", async (t) => {
  const { app, page, button, project } = await launchGated(t);
  const background = "#237ba0";
  await sharp({ create: { width: 600, height: 360, channels: 3, background } })
    .png()
    .toFile(join(project, "overview.png"));
  git(project, "add", "overview.png");
  git(project, "commit", "-qm", "Add a screenshot", "--", "overview.png");
  await startFrom(page, button, "Captioned work [attachment fixture]", "claude");
  await attentionIs(app, { count: 1 });
  await button("Enlarge Updated overview").click();
  const viewer = page.getByRole("dialog", { name: "Updated overview" });
  await viewer.waitFor();
  await clickCount(app);
  await viewer.waitFor({ state: "hidden" });
  await button("Enlarge Updated overview").waitFor();
  assert.equal(await page.locator("#root[inert]").count(), 0);
  await app.close();
});

test("desktop: a first arrival bounces once, quitting brings the app forward and a relaunch does not bounce", async (t) => {
  const behind = { AETHERIS_FIXTURE_BEHIND: "1" };
  const { app, page, button, gate, profile, project } = await launchGated(t, behind);
  await attentionIs(app, { count: 0, bounces: 0 });
  await startFrom(page, button, "Prepare changes [gate:one]", "claude");
  writeFileSync(join(gate, "one"), "");
  await attentionIs(app, { count: 1, bounces: 1 });

  await page.close();
  const frontAtDialog = await app.evaluate(
    ({ app, dialog }) =>
      new Promise<boolean>((resolve) => {
        dialog.showMessageBox = async () => {
          resolve((globalThis as unknown as { attention: Attention }).attention.front);
          return { response: 0, checkboxChecked: false };
        };
        app.quit();
      }),
  );
  assert.ok(frontAtDialog);
  // Kept running with no window: the app hides again, or nothing would bounce.
  await attentionIs(app, { front: false, count: 1 });
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  await app.close();

  const second = await launchWorkflow(t, project, profile, behind);
  await attentionIs(second.app, { count: 1 });
  await second.page.getByRole("region", { name: "Waiting on you" }).waitFor();
  await second.page.waitForTimeout(500);
  await attentionIs(second.app, { count: 1, bounces: 0, front: false });
});

test("desktop: a running Claude worker reads a typed line, Stop hands a waiting one back and the next message is answered", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "[helper] Watch the notes", "claude");
  const tasks = page.getByRole("region", { name: "Tasks" });
  const open = () => tasks.getByRole("button", { name: /Watch the notes/ }).click();
  await open();
  const record = recordOf(page);
  // The worker has answered, and its helper keeps the turn open.
  await record.getByText("A helper is still checking the notes.").waitFor();
  const [running] = await page.evaluate(() => window.aetheris.listTasks());
  assert.equal(running.state, "active");
  assert.equal(running.conversation?.reply, undefined);

  const box = record.getByLabel("Message the worker");
  await settled(page);
  await box.fill("Check the dates");
  await box.press("Enter");
  await record.getByText(/steer received: Check the dates/).waitFor();
  assert.equal(await box.inputValue(), "");
  // Taken by the worker, so it joins the live list.
  const live = record.getByRole("region", { name: "Live session" });
  await live.getByText("Check the dates", { exact: true }).waitFor();
  await live.getByText("You typed", { exact: true }).waitFor();
  // The fixture never takes a line with this mark.
  await box.fill("[later] Keep the archive");
  await box.press("Enter");
  const waiting = record.getByRole("list", { name: "Waiting lines" });
  await waiting.getByText("[later] Keep the archive").waitFor();
  await waiting.getByText("Waiting", { exact: true }).waitFor();
  await auditControls(page);

  // A refused line goes back in the box.
  await box.fill("/compact");
  await box.press("Enter");
  await record.getByText("Reply in plain text.").waitFor();
  assert.equal(await box.inputValue(), "/compact");
  await box.fill("");

  await record.getByRole("button", { name: "Stop", exact: true }).click();
  const answer = record.getByLabel("Reply to worker");
  await answer.waitFor();
  // The line comes back a moment after the turn ends.
  await page.waitForFunction(
    (field) => (field as HTMLTextAreaElement).value !== "",
    await answer.elementHandle(),
  );
  assert.equal(await answer.inputValue(), "[later] Keep the archive");
  assert.equal(await box.count(), 0);
  assert.equal(await waiting.count(), 0);
  await button(/^Hide$/).click();
  await page.getByRole("article").getByText("Stopped by you").waitFor();
  await tasks.getByRole("button", { name: /Watch the notes.*Say what next/ }).waitFor();

  await open();
  await answer.waitFor();
  await settled(page);
  await record.getByRole("button", { name: "Send reply" }).click();
  await record.getByText("New reply received: [later] Keep the archive").waitFor();
});

test("desktop: waiting lines that are too long together come back whole, and the refusal says why", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "[helper] Watch the notes", "claude");
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Watch the notes/ })
    .click();
  const record = recordOf(page);
  await record.getByText("A helper is still checking the notes.").waitFor();
  const box = record.getByLabel("Message the worker");
  await settled(page);
  const lines = ["a", "b"].map((letter) => `[later] ${letter.repeat(4100)}`);
  const waiting = record.getByRole("list", { name: "Waiting lines" }).getByRole("listitem");
  for (const [index, line] of lines.entries()) {
    await box.fill(line);
    await box.press("Enter");
    await waiting.nth(index).waitFor();
  }
  await record.getByRole("button", { name: "Stop", exact: true }).click();
  const answer = record.getByLabel("Reply to worker");
  await answer.waitFor();
  await page.waitForFunction(
    (field) => (field as HTMLTextAreaElement).value !== "",
    await answer.elementHandle(),
  );
  await settled(page);
  await record.getByRole("button", { name: "Send reply" }).click();
  await record.getByText("This is over 8,000 characters. Shorten it and send it again.").waitFor();
  assert.equal(await answer.inputValue(), lines.join("\n"));
});

test("desktop: the record lists each command and edit with secrets masked, and Home shows no list", async (t) => {
  const { profile, project } = gitFixture(t);
  const { page, button } = await launchWorkflow(t, project, profile);
  await startFrom(page, button, "[actions] Update the notes", "claude");
  // Home: the report's card, and nothing of the list.
  await page.getByRole("article").getByText("The notes are updated.").waitFor();
  const live = page.getByRole("region", { name: "Live session" });
  assert.equal(await live.count(), 0);
  assert.equal(await page.getByText("npm test").count(), 0);
  await settled(page);
  await page.keyboard.press("Escape");
  await page
    .getByRole("region", { name: "Tasks" })
    .getByRole("button", { name: /Update the notes/ })
    .click();

  const entries = live.getByRole("listitem");
  await entries.first().waitFor();
  // Newest first, each with its state as a word.
  assert.deepEqual(
    await entries.evaluateAll((items) =>
      items.map((item) => [
        item.firstElementChild?.textContent,
        item.querySelector(".rec-action-note")?.textContent,
      ]),
    ),
    [
      ["Created config.ts +1 −0", "Done"],
      ["Edited .env", "Done"],
      ["Edited notes.txt +15 −1", "Done"],
      ["Read notes.txt", "Done"],
      ["$ git push https://app:[credential]@example.invalid/notes.git", "Failed"],
      ["$ npm test", "Done"],
    ],
  );
  await live.getByText("Contents hidden: this file can hold credentials.").waitFor();
  await live.getByText('+const key = "[credential]";').waitFor();
  assert.equal(await live.getByText("+line 12").count(), 0);
  await live.getByRole("button", { name: "Show all 16 lines" }).click();
  await live.getByText("+line 15").waitFor();
  await auditControls(page);

  const sent = await page.evaluate(async () => {
    const [task] = await window.aetheris.listTasks();
    return JSON.stringify(await window.aetheris.listActions({ taskId: task.id, since: 0 }));
  });
  assert.match(sent, /npm test/);
  assert.doesNotMatch(sent, /ghp_|PIN|1234|5678/);
});
