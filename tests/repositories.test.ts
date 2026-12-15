import assert from "node:assert/strict";
import test from "node:test";
import { displayName, prefixFor } from "../src/main/repositories";

test("a prefix is the first three letters of the last name segment, padded with X", () => {
  assert.equal(prefixFor("xenon", new Set()), "XEN");
  assert.equal(prefixFor("billing/payroll-app", new Set()), "PAY");
  assert.equal(prefixFor("a1", new Set()), "AXX");
  assert.equal(prefixFor("123", new Set()), "XXX");
});

test("a clash replaces the third character with later letters, then A-Z, then 0-9", () => {
  assert.equal(prefixFor("payroll", new Set(["PAY"])), "PAR");
  assert.equal(prefixFor("payroll", new Set(["PAY", "PAR"])), "PAO");
  assert.equal(prefixFor("web/api", new Set(["API"])), "APA");
  assert.equal(
    prefixFor(
      "api",
      new Set(["API", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => `AP${c}`)]),
    ),
    "AP0",
  );
});

test("when every third character clashes, the second and third vary as a pair", () => {
  const taken = new Set<string>();
  for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") taken.add(`AP${c}`);
  assert.equal(prefixFor("api", taken), "AAA");
  assert.throws(() => {
    const all = new Set<string>();
    for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
      for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") all.add(`A${b}${c}`);
    prefixFor("api", all);
  }, /No repository prefix is free/);
});

test("200 random names get distinct prefixes that fit the table constraint", () => {
  let seed = 7;
  const next = (limit: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % limit;
  };
  // A three-letter alphabet forces constant clashes.
  const word = () => Array.from({ length: 1 + next(6) }, () => "abc1"[next(4)]).join("");
  const taken = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const prefix = prefixFor(`${word()}/${word()}`, taken);
    assert.match(prefix, /^[A-Z][A-Z0-9]{2}$/);
    assert.ok(!taken.has(prefix), `${prefix} was handed out twice`);
    taken.add(prefix);
  }
  assert.equal(taken.size, 200);
});

test("a display name falls back from folder to parent/folder to a numbered name", () => {
  const taken = new Set<string>();
  const names = [
    "/work/billing/api",
    "/work/web/api",
    "/other/web/api",
    "/third/web/api",
    "/api",
  ].map((path) => {
    const name = displayName(path, taken);
    taken.add(name);
    return name;
  });
  assert.deepEqual(names, ["api", "web/api", "web/api 2", "web/api 3", "api 2"]);
});
