import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { git, gitFixture } from "../.harness/fixture";
import { githubRepository, pullRequest } from "../src/main/github";

test("only a remote on github.com itself names a repository", () => {
  for (const url of [
    "https://github.com/o/r",
    "https://github.com/o/r.git",
    "https://user@github.com/o/r/",
    "git@github.com:o/r.git",
    "github.com:o/r",
    "ssh://git@github.com/o/r.git",
    "ssh://git@GitHub.com:22/o/r",
  ])
    assert.equal(githubRepository(url), "o/r", url);
  for (const url of [
    "https://github.com.evil.example/o/r",
    "https://github.com@evil.example/o/r",
    "https://evil.example/github.com/o/r",
    "http://github.com/o/r",
    "git@notgithub.com:o/r",
    "git@github.example.com:o/r",
    "github.com-work:o/r",
    "https://github.com/o",
    "https://github.com/o/r/extra",
    "/tmp/github.com/o/r.git",
  ])
    assert.equal(githubRepository(url), undefined, url);
});

const tip = "a".repeat(40);
const found = (number: number, more: object = {}) => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  state: "OPEN",
  isDraft: false,
  headRefOid: tip,
  reviewDecision: "",
  statusCheckRollup: [],
  ...more,
});

/** A repository on github.com and a stand-in for `gh`, which records its call. */
function gitHub(t: TestContext) {
  const { project, profile } = gitFixture(t);
  git(project, "remote", "add", "origin", "git@github.com:o/r.git");
  const client = join(profile, "gh-stand-in");
  const answer = join(profile, "answer.json");
  const called = join(profile, "called");
  writeFileSync(
    client,
    `#!/bin/sh\n{ printf '%s\\n' "$@"; env; } > '${called}'\nexec cat '${answer}'\n`,
    { mode: 0o755 },
  );
  const input = { project, remote: "origin", branch: "notes", tip };
  return {
    project,
    input,
    called: () => readFileSync(called, "utf8").split("\n"),
    ask(answers: unknown, find: () => Promise<string | undefined> = async () => client) {
      writeFileSync(answer, JSON.stringify(answers));
      return pullRequest(input, new AbortController().signal, find);
    },
  };
}

test("asks github.com about the branch, with no prompt and no Git variables", async (t) => {
  const { ask, called } = gitHub(t);
  process.env.GIT_DIR_STAND_IN = "1";
  process.env.GIT_TRACE_STAND_IN = "1";
  t.after(() => {
    delete process.env.GIT_DIR_STAND_IN;
    delete process.env.GIT_TRACE_STAND_IN;
  });
  assert.deepEqual(await ask([found(7)]), {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "open",
    checks: "none",
  });
  const call = called();
  assert.deepEqual(call.slice(0, 10), [
    "pr",
    "list",
    "-R",
    "github.com/o/r",
    "--head",
    "notes",
    "--state",
    "all",
    "--json",
    "number,url,state,headRefOid,reviewDecision,statusCheckRollup,isDraft",
  ]);
  for (const line of ["GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1"])
    assert.ok(call.includes(line), line);
  assert.ok(!call.some((line) => line.startsWith("GIT_")));
});

test("takes the pull request of the commit, an open one first and then the newest", async (t) => {
  const { ask } = gitHub(t);
  const other = found(9, { headRefOid: "b".repeat(40) });
  assert.equal(await ask([other]), undefined);
  assert.equal(await ask([]), undefined);
  assert.equal((await ask([other, found(3), found(5, { state: "CLOSED" })]))?.number, 3);
  assert.equal(
    (await ask([found(3, { state: "MERGED" }), found(5, { state: "CLOSED" })]))?.number,
    5,
  );
  const states = [
    [{ state: "OPEN", isDraft: true }, "draft"],
    [{ state: "MERGED" }, "merged"],
    [{ state: "CLOSED", isDraft: true }, "closed"],
  ] as const;
  for (const [more, state] of states) assert.equal((await ask([found(1, more)]))?.state, state);
  const reviews = [
    ["APPROVED", "approved"],
    ["CHANGES_REQUESTED", "changes"],
    ["REVIEW_REQUIRED", "needed"],
    ["", undefined],
  ] as const;
  for (const [reviewDecision, review] of reviews)
    assert.equal((await ask([found(1, { reviewDecision })]))?.review, review);
});

test("checks pass only when every run and status is a success, a skip or neutral", async (t) => {
  const { ask } = gitHub(t);
  const run = (conclusion: string, status = "COMPLETED") => ({ status, conclusion });
  const checks = async (...statusCheckRollup: object[]) =>
    (await ask([found(1, { statusCheckRollup })]))?.checks;
  assert.equal(await checks(), "none");
  assert.equal(
    await checks(run("SUCCESS"), run("SKIPPED"), run("NEUTRAL"), { state: "SUCCESS" }),
    "passed",
  );
  for (const conclusion of [
    "FAILURE",
    "TIMED_OUT",
    "CANCELLED",
    "ACTION_REQUIRED",
    "STARTUP_FAILURE",
    "STALE",
    "",
  ])
    assert.equal(await checks(run("SUCCESS"), run(conclusion)), "failed", conclusion);
  for (const state of ["FAILURE", "ERROR"]) assert.equal(await checks({ state }), "failed", state);
  for (const state of ["PENDING", "EXPECTED"])
    assert.equal(await checks(run("SUCCESS"), { state }), "running", state);
  assert.equal(await checks(run("", "IN_PROGRESS")), "running");
  assert.equal(await checks(run("", "QUEUED"), run("FAILURE")), "failed");
});

test("asks nothing without gh or off GitHub, and throws on an answer it cannot read", async (t) => {
  const { ask, project, input } = gitHub(t);
  assert.equal(await ask([found(1)], async () => undefined), undefined);
  await assert.rejects(ask([found(1, { url: "https://evil.example/o/r/pull/1" })]));
  await assert.rejects(ask({ message: "Not signed in" }));
  await assert.rejects(ask([found(1)], async () => join(project, "no-such-client")));
  git(project, "remote", "set-url", "origin", "https://git.example.invalid/o/r.git");
  let looked = false;
  const answer = await pullRequest(input, new AbortController().signal, async () => {
    looked = true;
    return undefined;
  });
  assert.equal(answer, undefined);
  assert.equal(looked, false);
});
