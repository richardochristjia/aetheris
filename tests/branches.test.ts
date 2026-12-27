import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { git, gitFixture, localRemote } from "../.harness/fixture";
import { checkBranch, detectBranch, startPoint } from "../src/main/branches";
import { remoteGit } from "../src/main/worktrees";

function commit(cwd: string, file: string) {
  writeFileSync(join(cwd, file), file);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", file);
  return git(cwd, "rev-parse", "HEAD");
}
const refs = (project: string) =>
  git(project, "for-each-ref", "--format=%(refname) %(objectname)").split("\n");

function remoteFixture(t: TestContext) {
  const fixture = gitFixture(t);
  return { ...fixture, ...localRemote(fixture.project) };
}

test("a fetch moves only the working branch's tracking ref and leaves the checkout alone", async (t) => {
  const { project, teammate } = remoteFixture(t);
  git(project, "switch", "-qc", "wip/other-ticket");
  // A mirror refspec would otherwise update other refs too.
  git(project, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/mirror/*");
  const pushed = commit(teammate, "teammate.txt");
  git(teammate, "push", "-q", "origin", "main");
  git(teammate, "push", "-q", "origin", "main:another");
  git(teammate, "tag", "v1");
  git(teammate, "push", "-q", "origin", "v1");
  const before = [refs(project), git(project, "status", "--porcelain")];

  assert.deepEqual(await startPoint(project, "main"), {
    ref: "refs/remotes/origin/main",
    from: "fetched",
  });
  assert.equal(git(project, "rev-parse", "refs/remotes/origin/main"), pushed);
  const other = (all: string[]) => all.filter((r) => !r.startsWith("refs/remotes/origin/main "));
  assert.deepEqual(other(refs(project)), other(before[0] as string[]));
  assert.equal(git(project, "status", "--porcelain"), before[1]);
  assert.equal(existsSync(join(project, ".git/FETCH_HEAD")), false);
  // The fetch must not start naming a default the clone never had.
  assert.throws(() => git(project, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"));
});

test("a start without the network, or without the branch on the remote, says where it is from", async (t) => {
  const { project, remote } = remoteFixture(t);
  git(project, "branch", "unpushed");
  assert.deepEqual(await startPoint(project, "unpushed"), {
    ref: "refs/heads/unpushed",
    from: "local",
  });
  await assert.rejects(startPoint(project, "nowhere"), /"nowhere" no longer exists on origin/);

  git(remote, "branch", "-m", "main", "renamed");
  await assert.rejects(startPoint(project, "main"), /"main" no longer exists on origin/);

  renameSync(remote, `${remote}.off`);
  assert.deepEqual(await startPoint(project, "main"), {
    ref: "refs/remotes/origin/main",
    from: "last-fetched",
  });
  await assert.rejects(startPoint(project, "unpushed"), /was never fetched/);
});

test("without a remote a start takes the local branch", async (t) => {
  const { project } = gitFixture(t);
  assert.deepEqual(await startPoint(project, "main"), { ref: "refs/heads/main", from: "local" });
  await assert.rejects(startPoint(project, "gone"), /There is no branch "gone"/);
});

test("the default branch comes from the remote and never from the open checkout", async (t) => {
  const { project, remote, teammate } = remoteFixture(t);
  git(teammate, "push", "-q", "origin", "main:development");
  git(remote, "symbolic-ref", "HEAD", "refs/heads/development");
  git(project, "switch", "-qc", "wip/other-ticket");
  assert.equal(await detectBranch(project, { network: false }), null);
  assert.equal(await detectBranch(project), "development");

  // The remote names a branch it does not have: an existing main or master, else nothing.
  git(remote, "symbolic-ref", "HEAD", "refs/heads/missing");
  assert.equal(await detectBranch(project), "main");
  git(project, "update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(await detectBranch(project), null);

  git(project, "update-ref", "refs/remotes/origin/trunk", "HEAD");
  git(project, "remote", "set-head", "origin", "trunk");
  renameSync(remote, `${remote}.off`);
  assert.equal(await detectBranch(project), "trunk");
  git(project, "remote", "set-head", "origin", "--delete");
  // Not the local main either: the stored value stays until the remote answers.
  assert.equal(await detectBranch(project), null);
});

test("an empty remote, or none, leaves the local branches to choose from", async (t) => {
  const { project } = gitFixture(t);
  git(project, "switch", "-qc", "wip");
  assert.equal(await detectBranch(project), "main");
  git(project, "branch", "-m", "main", "master");
  assert.equal(await detectBranch(project), "master");
  git(project, "branch", "-D", "-q", "master");
  assert.equal(await detectBranch(project), "wip");

  const empty = `${project}.empty`;
  git(project, "init", "-q", "--bare", empty);
  git(project, "remote", "add", "origin", empty);
  assert.equal(await detectBranch(project), "wip");
  git(project, "switch", "-q", "--detach");
  assert.equal(await detectBranch(project), null);

  const unborn = `${project}.unborn`;
  git(project, "init", "-q", "-b", "trunk", unborn);
  assert.equal(await detectBranch(unborn), "trunk");
});

test("a typed working branch must exist here or on the remote", async (t) => {
  const { project, remote, teammate } = remoteFixture(t);
  git(teammate, "push", "-q", "origin", "main:development", "main:x/release");
  git(project, "branch", "local-only");
  assert.equal(await checkBranch(project, "origin/main"), "main");
  assert.equal(await checkBranch(project, "local-only"), "local-only");
  assert.equal(await checkBranch(project, "development"), "development");
  for (const name of ["release", "nowhere", "@{-1}", "a b", "-x", "HEAD"])
    await assert.rejects(
      checkBranch(project, name),
      { message: `There is no branch "${name}" in this repository or on origin.` },
      name,
    );
  renameSync(remote, `${remote}.off`);
  await assert.rejects(checkBranch(project, "development"), {
    message: 'Could not reach origin to check "development". Connect and try again.',
  });
});

async function listen(t: TestContext, server: Server) {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

// The synchronous `git()` must not talk to a server in this process: it would never answer.
test("a remote that wants a password is given up without asking", async (t) => {
  const { project, profile } = gitFixture(t);
  let requests = 0;
  const port = await listen(
    t,
    httpServer((_request, response) => {
      requests++;
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="x"' }).end();
    }),
  );
  const asked = join(profile, "asked");
  const askpass = join(profile, "askpass.sh");
  writeFileSync(askpass, `#!/bin/sh\necho "$1" >> '${asked}'\necho secret\n`, { mode: 0o755 });
  git(project, "config", "core.askPass", askpass);
  // Never the user's own keychain.
  git(project, "config", "credential.helper", "");
  git(project, "remote", "add", "origin", `http://127.0.0.1:${port}/repo.git`);
  await assert.rejects(startPoint(project, "main"), /Could not reach origin/);
  assert.ok(requests > 0);
  assert.equal(existsSync(asked) ? readFileSync(asked, "utf8") : "", "");
});

test("a silent remote is given up at the limit or on abort, with nothing left running", async (t) => {
  const { project } = gitFixture(t);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => sockets.add(socket));
  const port = await listen(t, server);
  t.after(() => {
    for (const socket of sockets) socket.destroy();
  });
  git(project, "remote", "add", "origin", `http://127.0.0.1:${port}/repo.git`);
  const left = () =>
    execFileSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).includes(
      `127.0.0.1:${port}/`,
    );
  const gone = async () => {
    for (let tries = 0; left() && tries < 40; tries++)
      await new Promise((done) => setTimeout(done, 50));
    assert.equal(left(), false);
  };

  const started = Date.now();
  await assert.rejects(startPoint(project, "main", { timeout: 500 }), /Could not reach origin/);
  assert.ok(Date.now() - started < 5000);
  await gone();

  // An abort is not an unreachable remote: quitting must not turn into an older start.
  const quit = new AbortController();
  const fetching = remoteGit(project, ["ls-remote", "origin"], { signal: quit.signal });
  setTimeout(() => quit.abort(), 300);
  await assert.rejects(fetching, { name: "AbortError" });
  await gone();
});

test("a helper that ignores the first signal is gone when an aborted call returns", async (t) => {
  const { project, profile } = gitFixture(t);
  const pid = join(profile, "pid");
  const ssh = join(profile, "ssh.sh");
  writeFileSync(ssh, `#!/bin/sh\ntrap "" TERM\necho $$ > '${pid}'\nwhile :; do sleep 1; done\n`, {
    mode: 0o755,
  });
  git(project, "config", "core.sshCommand", `'${ssh}'`);
  git(project, "remote", "add", "origin", "ssh://git@127.0.0.1:1/x.git");
  const quit = new AbortController();
  const fetching = remoteGit(project, ["ls-remote", "origin"], { signal: quit.signal });
  const refused = assert.rejects(fetching, { name: "AbortError" });
  const started = () => existsSync(pid) && readFileSync(pid, "utf8").trim();
  for (let i = 0; i < 100 && !started(); i++) await new Promise((done) => setTimeout(done, 20));
  const helper = Number(started());
  assert.ok(helper);
  quit.abort();
  await refused;
  // The kernel may need a moment, but less than the one second the call used to leave behind.
  await new Promise((done) => setTimeout(done, 100));
  assert.throws(() => process.kill(helper, 0), { code: "ESRCH" });
});
