import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gitFixture, git } from "../.harness/fixture";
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

test("desktop: worker keeps its SQLite tasks after closing the last window and checks before quitting", async (t) => {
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
      backend: "pi",
      generation: 1,
      state: "active",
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
  const message = await instance.evaluate(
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
  await instance.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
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
  await page.getByText("No tasks yet.").waitFor();
  const selected = await page.evaluate(() => window.aetheris.pickRepository());
  assert.ok(selected);
  assert.deepEqual(Object.keys(selected).sort(), ["name", "token"]);
  const unsupported = {
    projectToken: crypto.randomUUID(),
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
    await page.getByRole("button", { name: "Choose repository" }).click();
    await page.getByText("Sample project").waitFor();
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
    await page.getByRole("button", { name: "New task" }).waitFor();
    await page.getByText(brief, { exact: false }).waitFor();
  }
  await assert.rejects(
    page.evaluate((details) => window.aetheris.startTask(details), {
      ...unsupported,
      projectToken: selected.token,
    }),
    /Select the repository again/,
  );
  const tasks = await page.evaluate(() => window.aetheris.listTasks());
  assert.deepEqual(
    tasks.map((task) => task.backend),
    ["claude", "pi"],
  );
  assert.deepEqual(
    tasks.map((task) => task.mode),
    ["forge", "ordinary"],
  );
  assert.ok(tasks.every((task) => task.state === "active"));
  assert.equal(git(project, "worktree", "list").split("\n").length, 3);
  assert.equal(git(project, "status", "--porcelain"), before);
  await page.close();
  const opened = app.waitForEvent("window", { timeout: 5000 });
  await app.evaluate(({ app }) => {
    app.emit("activate");
  });
  const second = await opened;
  await second.getByText("Update notes", { exact: false }).waitFor({ timeout: 5000 });
  assert.deepEqual(await second.evaluate(() => window.aetheris.listTasks()), tasks);
});
