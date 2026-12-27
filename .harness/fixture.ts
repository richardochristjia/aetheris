import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { rm } from "node:fs/promises";

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trimEnd();
}

/** A multi-line ticket of over 5,000 characters, with a link and an absolute path. */
export const longTicket = [
  "/src/api/client.ts returns 500 for <button>",
  "See https://tickets.example.com/browse/PAY-1204 and @src/export.ts",
  "",
  ...Array.from({ length: 120 }, (_, i) => `Step ${i}: open the report and export it.`),
  "The last line.",
].join("\n");

export function gitFixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aetheris-fixture-")));
  // Hooks run in order, so a runner's Git can still write here: retry a folder that fills up again.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = join(root, "Sample project");
  const profile = join(root, "profile");
  mkdirSync(profile);
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "Fixture");
  git(project, "config", "user.email", "fixture@example.invalid");
  // Real repositories ignore .plans/, so plan files never read as uncommitted work.
  mkdirSync(join(project, ".git/info"), { recursive: true });
  appendFileSync(join(project, ".git/info/exclude"), ".plans/\n");
  const file = join(project, "notes.txt");
  writeFileSync(file, "initial");
  git(project, "add", "notes.txt");
  git(project, "commit", "-qm", "Initial");
  git(project, "tag", "baseline");
  writeFileSync(file, "committed");
  git(project, "commit", "-qam", "Second");
  writeFileSync(file, "staged");
  git(project, "add", "notes.txt");
  writeFileSync(file, "local");
  writeFileSync(join(project, "untracked"), "untracked");
  return { project, profile, file };
}

/**
 * A bare repository beside the project as its `origin`, with `main` pushed, and a teammate's clone.
 * Renaming the bare repository takes the network away.
 */
export function localRemote(project: string) {
  const remote = `${project}.git`;
  const teammate = `${project} teammate`;
  // Without `-b`, its HEAD can name a `master` that nobody pushes.
  git(dirname(project), "init", "-q", "--bare", "-b", "main", remote);
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "-q", "origin", "main");
  git(dirname(project), "clone", "-q", remote, teammate);
  git(teammate, "config", "user.name", "Teammate");
  git(teammate, "config", "user.email", "teammate@example.invalid");
  return { remote, teammate };
}

/** Three small repositories (alpha, beta, gamma) for tests that need a populated Home. */
export function threeRepositories(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aetheris-fixture-")));
  // As in gitFixture: the app is still open when this hook runs.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const profile = join(root, "profile");
  mkdirSync(profile);
  const projects = ["alpha", "beta", "gamma"].map((name) => {
    const project = join(root, name);
    mkdirSync(project);
    git(project, "init", "-q", "-b", "main");
    git(project, "config", "user.name", "Fixture");
    git(project, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(project, "notes.txt"), name);
    git(project, "add", "notes.txt");
    git(project, "commit", "-qm", "Initial");
    return project;
  });
  return { profile, projects };
}
