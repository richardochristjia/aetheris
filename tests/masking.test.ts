import assert from "node:assert/strict";
import test from "node:test";
import { displayText, mask, maskCredentialFields } from "../src/main/masking";

// The rules as they were before their patterns were bounded: the output must not change.
const before = (text: string) =>
  maskCredentialFields(text.replace(/-----BEGIN [^-]+-----[\s\S]*/gi, "[masked]"))
    .replace(
      /\b(?:[\w.-]*(?:password|token|api[_-]?key|secret)|authorization)\s*[:=]\s*[^\n]*/gi,
      "[masked]",
    )
    .replace(
      /\b(?:bearer\s+\S+|sk-[\w-]+|gh[pousr]_\w+|github_pat_\w+|AKIA[A-Z0-9]+|[\w-]{32,})/gi,
      "[masked]",
    )
    .replace(/(?:[a-z][\w+.-]*:\/\/|www\.|(?:^|\s)[~/])\S+/gi, "[masked]")
    .replace(/\S+@\S+\.\S+/g, "[masked]");

test("masking removes secrets, links, paths and mail addresses, and keeps the words", () => {
  for (const [input, output] of [
    ["fix the header", "fix the header"],
    ["token: abc def", "[masked]"],
    ["my.api_key = abc", "[masked]"],
    ["..secret=abc", "..[masked]"],
    ["Authorization: Basic abc\nnext", "[masked]\nnext"],
    ["use sk-abc123 now", "use [masked] now"],
    ["see https://example.invalid/a?b=1 now", "see [masked] now"],
    ["1.git+ssh://host/x", "1.[masked]"],
    ["open /src/a.ts and ~/b or www.example.invalid", "open[masked] and[masked] or [masked]"],
    ["mail a.b@example.invalid, not @home or a@b", "mail [masked] not @home or a@b"],
    [`id ${"a".repeat(32)}`, "id [masked]"],
    ["-----BEGIN KEY-----\nabc", "[masked]"],
  ]) {
    assert.equal(mask(input), output, input);
    assert.equal(before(input), output, input);
  }
});

test("the bounded patterns mask the same as the old ones on random text", () => {
  const parts = [
    ..."a b . - _ + @ / ~ : = \n 1 \" ' , {".split(" "),
    " ",
    "token",
    "secret",
    "api_key",
    "password",
    "authorization",
    "bearer ",
    "sk-",
    "ghp_",
    "://",
    "www.",
    "-----BEGIN x-----",
    "abcdefghijklmnop",
  ];
  let seed = 1;
  const next = (max: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  let masked = 0;
  for (let run = 0; run < 20_000; run++) {
    const text = Array.from({ length: 1 + next(14) }, () => parts[next(parts.length)]).join("");
    const expected = before(text);
    assert.equal(mask(text), expected, JSON.stringify(text));
    if (expected !== text) masked++;
  }
  assert.ok(masked > 4000, `only ${masked} samples were masked`);
});

test("masking a 40,000 character paste stays fast", () => {
  for (const unit of ["a.", "ab-", "a@", "/a ", "a:/"]) {
    const text = unit.repeat(Math.ceil(40_000 / unit.length)).slice(0, 40_000);
    const start = performance.now();
    mask(text);
    const took = performance.now() - start;
    assert.ok(took < 200, `${unit} took ${took} ms`);
  }
});

test("shown text hides AWS keys, the password of a URL and a secret access key", () => {
  const id = `AKIA${"A1".repeat(8)}`;
  for (const [input, output] of [
    [`aws login ${id}`, "aws login [credential]"],
    [`ASIA${"Z9".repeat(8)}.`, "[credential]."],
    ["AKIA and akiai are words", "AKIA and akiai are words"],
    ["psql postgres://app:p4ss@db:5432/x", "psql postgres://app:[credential]@db:5432/x"],
    ["redis://:p@ss@cache", "redis://:[credential]@cache"],
    ["http://host:8080/@types/node", "http://host:8080/@types/node"],
    ["git@github.com:o/r.git", "git@github.com:o/r.git"],
    ["AWS_SECRET_ACCESS_KEY=abc/def aws s3 ls", "AWS_SECRET_ACCESS_KEY=[masked] aws s3 ls"],
    ['{"SecretAccessKey": "abc"}', '{"SecretAccessKey": [masked]}'],
    ["STRIPE_SECRET_KEY=abc npm start", "STRIPE_SECRET_KEY=[masked] npm start"],
    ["SECRET_KEY = 'django-abc'", "SECRET_KEY = [masked]"],
    ['{"client_secret_key": "abc"}', '{"client_secret_key": [masked]}'],
    ["secretKeyRef: app", "secretKeyRef: app"],
    ['-H "Authorization: Basic dXNlcjpwYXNz" x', '-H "Authorization: [masked] [credential]" x'],
    ["authorization: token 0pa-que", "authorization: [masked] [credential]"],
    ["basic usage of a token file", "basic usage of a token file"],
  ])
    assert.equal(displayText(input), output, input);
});

test("the mask of a URL password or a header value never hides a shell command", () => {
  for (const part of [";id;", "|id|", "&id&", "<id", ">id", "$(id)", "$IFS$9id", "`id`"]) {
    const url = `curl https://a:x${part}@b`;
    assert.equal(displayText(url), url);
    const header = displayText(`curl -H "Authorization: Basic abc${part}"`);
    assert.equal(header, `curl -H "Authorization: [masked] [credential]${part}"`);
  }
});
