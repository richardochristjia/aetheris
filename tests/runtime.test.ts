import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

test("the host SQLite runtime supports transactional migrations", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("BEGIN; PRAGMA user_version = 1; ROLLBACK;");
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
  } finally {
    db.close();
  }
});
