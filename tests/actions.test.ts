import assert from "node:assert/strict";
import test from "node:test";
import { ActionLog } from "../src/main/actions";
import { displayPatch, privatePath } from "../src/main/masking";
import type { ActionDetail, SessionEvent } from "../src/shared/session";

const tree = "/work/tree";
const token = `ghp_${"a1".repeat(18)}`;

function log() {
  const actions = new ActionLog();
  const send = (data: SessionEvent["data"]) => actions.receive("task", tree, data);
  return {
    actions,
    send,
    start: (id: string, detail: ActionDetail, helper?: true) =>
      send({ type: "action", id, detail, ...(helper && { helper }) }),
    all: () => actions.since("task", 0).actions,
  };
}
const command = (text: string): ActionDetail => ({ kind: "command", command: text });

test("the list keeps the last 500 entries and answers only what changed", () => {
  const x = log();
  assert.equal(x.actions.rev("task"), undefined);
  for (let i = 0; i < 501; i++) x.start(`call-${i}`, command(`echo ${i}`));
  assert.equal(x.all().length, 500);
  assert.deepEqual(x.all()[0].detail, command("echo 1"));
  const rev = x.actions.rev("task") ?? 0;
  x.send({ type: "action-end", id: "call-9" });
  const next = x.actions.since("task", rev);
  assert.deepEqual(
    next.actions.map(({ id, state }) => [id, state]),
    [[10, "ok"]],
  );
  assert.equal(next.rev, rev + 1);
  assert.deepEqual(x.actions.since("task", next.rev).actions, []);
  assert.deepEqual(x.actions.since("other", 0), { actions: [], rev: 0 });
});

test("text is masked whole, then cut", () => {
  const x = log();
  // Cut first, the token would leave a head that no pattern knows.
  x.start("a", command(`${"x".repeat(3990)} ${token}`));
  x.start("b", { kind: "edit", path: `${tree}/a.ts`, patch: "+x\n".repeat(300).trimEnd() });
  x.start("c", command("echo ok"));
  const [long, edit, short] = x.all();
  assert.ok(long.detail.kind === "command");
  assert.equal(long.detail.command.length, 4000);
  assert.doesNotMatch(long.detail.command, /ghp_/);
  assert.equal(long.cut, true);
  assert.ok(edit.detail.kind === "edit");
  assert.deepEqual(
    [edit.detail.path, edit.detail.patch?.split("\n").length, edit.detail.added, edit.cut],
    ["a.ts", 200, 300, true],
  );
  assert.equal(short.cut, undefined);
});

test("a private file shows its name and never its contents, also after its end", () => {
  for (const path of [
    ".env",
    "@.env",
    "@config/.ENV.local",
    "/home/u/.ssh/config",
    "~/.AWS/config",
    "a/.gnupg/x",
    "server.pem",
    "keys/id_ed25519",
    "credentials.json",
    "a\u00a0b/.npmrc",
    "file:///x/%2Eenv",
  ])
    assert.ok(privatePath(path), path);
  for (const path of ["env.ts", "src/environment.ts", "notes.txt", "id_rsa.pub", ".environment"])
    assert.ok(!privatePath(path), path);
  const x = log();
  x.start("a", { kind: "edit", path: "@.env", patch: "+PIN=1234" });
  x.start("b", { kind: "tool", name: "Read", target: `${tree}/deploy/.ssh/config` });
  x.send({ type: "action-end", id: "a", patch: "@@ -1 +1 @@\n-PIN=1234\n+PIN=5678" });
  const [edit, read] = x.all();
  assert.deepEqual(edit.detail, { kind: "edit", path: ".env", hidden: true });
  assert.deepEqual(read.detail, { kind: "tool", name: "Read", target: "config" });
  assert.doesNotMatch(JSON.stringify(x.all()), /1234|5678/);
});

test("a patch is masked as the file text on each side of the change", () => {
  // Without the marks the value follows its key, and both sides of the change have one.
  assert.equal(
    displayPatch("@@ -1,2 +1,2 @@\n password:\n-  hunter1\n+  hunter2"),
    "@@ -1,2 +1,2 @@\n password:\n-  [masked]\n+  [masked]",
  );
  assert.equal(displayPatch("+password:\n+  hunter2"), "+password:\n+  [masked]");
  assert.equal(
    displayPatch("-STRIPE_SECRET_KEY=abc\n+SECRET_KEY = 'def'"),
    "-STRIPE_SECRET_KEY=[masked]\n+SECRET_KEY = [masked]",
  );
  // The two sides mask a shared line differently: neither brings the other's words back.
  assert.equal(
    displayPatch("-label:\n+password:\n   hunter2 token=abc"),
    "-label:\n+password:\n   [masked] token=[masked]",
  );
  assert.equal(displayPatch("-token =\n-hunter1\n+token =\n+hunter2")?.includes("hunter"), false);
  assert.equal(
    displayPatch(`+const a = "${token}";\n\\ No newline at end of file`),
    '+const a = "[credential]";\n\\ No newline at end of file',
  );
  // A mask that takes lines along cannot be put back by index.
  assert.equal(
    displayPatch("+-----BEGIN PRIVATE KEY-----\n+abc\n+-----END PRIVATE KEY-----"),
    undefined,
  );
  assert.equal(
    displayPatch(" dist\n+/.env\n+node_modules"),
    " dist\n+[private path]\n+node_modules",
  );

  const x = log();
  x.start("a", { kind: "edit", path: "a.ts", write: true, patch: '+password: "a\n+b"' });
  assert.deepEqual(x.all()[0].detail, {
    kind: "edit",
    path: "a.ts",
    write: true,
    added: 2,
    removed: 0,
    hidden: true,
  });
});

test("an end decides how an entry reads, and a Stop how an open one does", () => {
  const x = log();
  for (const id of ["ok", "failed", "stopped", "open", "late"]) x.start(id, command(id));
  x.send({ type: "action-end", id: "ok", stopped: true });
  x.send({ type: "action-end", id: "failed", failed: true });
  x.send({ type: "action-end", id: "stopped", failed: true, stopped: true });
  x.send({ type: "turn-end", stopped: true });
  assert.deepEqual(
    x.all().map((action) => action.state),
    ["ok", "failed", "stopped", "stopped", "stopped"],
  );
  // The Stop is over by now, so this end carries no mark.
  x.send({ type: "action-end", id: "late", failed: true });
  assert.equal(x.all()[4].state, "stopped");

  // A turn can end before a helper's own helper does: its word wins.
  x.start("nested", command("nested"), true);
  x.send({ type: "turn-end" });
  assert.equal(x.all()[5].state, "ok");
  x.send({ type: "action-end", id: "nested", failed: true });
  assert.deepEqual([x.all()[5].state, x.all()[5].helper], ["failed", true]);

  // Ids repeat: an end belongs to the newest call of that id.
  x.start("ok", command("again"));
  x.send({ type: "action-end", id: "ok", failed: true });
  assert.deepEqual([x.all()[0].state, x.all()[6].state], ["ok", "failed"]);

  x.start("last", command("last"));
  x.actions.end("task");
  assert.equal(x.all()[7].state, "stopped");
});

test("a new file is created only when its end says so", () => {
  const x = log();
  x.start("w", { kind: "edit", path: `${tree}/new.ts`, write: true, patch: "+a" });
  x.send({ type: "action-end", id: "w", created: true });
  assert.deepEqual(x.all()[0].detail, {
    kind: "edit",
    path: "new.ts",
    write: true,
    created: true,
    added: 1,
    removed: 0,
    patch: "+a",
  });
});

test("a typed line is listed once the worker takes it", () => {
  const x = log();
  x.send({ type: "line", id: "1", state: "waiting", text: `use ${token}` });
  x.send({ type: "line", id: "2", state: "waiting", text: "never mind" });
  assert.deepEqual(x.all(), []);
  x.send({ type: "line", id: "2", state: "cancelled" });
  x.send({ type: "line", id: "2", state: "taken" });
  x.send({ type: "line", id: "1", state: "taken" });
  assert.deepEqual(
    x.all().map(({ state, detail }) => [state, detail]),
    [["ok", { kind: "line", text: "use [credential]" }]],
  );
});

// The worker has one thread: an input built to make a pattern backtrack must not hold it.
test("a long input is masked in a moment", () => {
  const x = log();
  const started = performance.now();
  for (const part of ["=/", '"', "password='", "://a:", "a/", " /"])
    x.start(part, command(part.repeat(200_000 / part.length)));
  assert.ok(performance.now() - started < 5000);
});
