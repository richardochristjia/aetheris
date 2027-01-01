import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { serialRead } from "../src/renderer/serial-read";

test("a call during a read asks for one more, and no two run at once", async () => {
  const state = { busy: false, again: false };
  let reads = 0;
  let release = () => {};
  const read = () =>
    new Promise<void>((resolve) => {
      reads++;
      release = resolve;
    });
  const first = serialRead(state, read);
  await serialRead(state, read);
  assert.equal(reads, 1);
  release();
  await setImmediate();
  assert.equal(reads, 2);
  release();
  await first;
});
