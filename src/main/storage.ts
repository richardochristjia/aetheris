import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { EvidenceBaseline } from "./evidence";
import {
  backend,
  taskMode,
  taskState,
  workflowView,
  type WorkflowView,
  type TaskSummary,
} from "../shared/contracts";

const task = z.strictObject({
  id: z.uuid(),
  brief: z.string().min(1),
  project: z.string().min(1),
  base: z.string().min(1),
  worktree: z.string().min(1),
  mode: taskMode,
  backend,
  provider: z.string().min(1),
  model: z.string().min(1),
  account: z.string().min(1),
  generation: z.int().positive(),
  sessionRef: z.string().min(1).nullable(),
  state: taskState,
});
export type Task = z.infer<typeof task>;

// Only the utility process opens this database. A complete task is one atomic row.
export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(profile: string) {
    const directory = join(profile, "tasks");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const path = join(directory, "state.sqlite");
    this.db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          CREATE TABLE tasks (
            id TEXT PRIMARY KEY, brief TEXT NOT NULL, project TEXT NOT NULL,
            base TEXT NOT NULL, worktree TEXT UNIQUE NOT NULL, backend TEXT NOT NULL,
            provider TEXT NOT NULL, model TEXT NOT NULL, account TEXT NOT NULL,
            generation INTEGER NOT NULL, sessionRef TEXT, state TEXT NOT NULL
          ) STRICT;
          PRAGMA user_version = 1;
          COMMIT;
        `);
      }
      if (version === 0 || version === 1) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'ordinary'
            CHECK (mode IN ('ordinary', 'forge'));
          ALTER TABLE tasks ADD COLUMN baseline TEXT;
          PRAGMA user_version = 2;
          COMMIT;
        `);
      }
      if (version === 0 || version === 1 || version === 2) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE tasks ADD COLUMN workflow TEXT;
          PRAGMA user_version = 3;
          COMMIT;
        `);
      } else if (version !== 3) {
        throw new Error("This task store needs a newer version of Aetheris.");
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  insert(record: Task) {
    this.db
      .prepare(`INSERT INTO tasks
      (id, brief, project, base, worktree, backend, provider, model, account, generation, sessionRef, state, mode)
      VALUES ($id, $brief, $project, $base, $worktree, $backend, $provider, $model, $account, $generation, $sessionRef, $state, $mode)`)
      .run(task.parse(record));
  }

  get(id: string): Task | undefined {
    const row = this.db
      .prepare(`SELECT id, brief, project, base, worktree, backend, provider,
      model, account, generation, sessionRef, state, mode FROM tasks WHERE id = ?`)
      .get(id);
    return row && task.parse(row);
  }

  saveBaseline(id: string, generation: number, revisions: EvidenceBaseline) {
    const result = this.db
      .prepare(`UPDATE tasks SET baseline = ?
      WHERE id = ? AND generation = ? AND mode = 'forge' AND baseline IS NULL`)
      .run(JSON.stringify(revisions), id, generation);
    if (result.changes !== 1) throw new Error("Stale workflow baseline");
  }

  baseline(id: string): EvidenceBaseline | undefined {
    const value = this.db.prepare("SELECT baseline FROM tasks WHERE id = ?").get(id)?.baseline;
    if (typeof value !== "string") return;
    return z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)).parse(JSON.parse(value));
  }

  saveWorkflow(id: string, generation: number, view: WorkflowView) {
    this.db
      .prepare("UPDATE tasks SET workflow = ? WHERE id = ? AND generation = ?")
      .run(JSON.stringify(view), id, generation);
  }

  list(): TaskSummary[] {
    return this.db
      .prepare(
        "SELECT id, brief, backend, mode, generation, state, workflow FROM tasks ORDER BY rowid DESC",
      )
      .all()
      .map(({ workflow, ...row }) => {
        const result: TaskSummary = summary.parse(row);
        if (typeof workflow === "string")
          result.workflow = workflowView.parse(JSON.parse(workflow));
        return result;
      });
  }

  update(
    id: string,
    expectedGeneration: number,
    changes: Partial<Pick<Task, "state" | "sessionRef" | "generation">>,
  ) {
    const current = this.get(id);
    if (!current || current.generation !== expectedGeneration) throw new Error("Stale task");
    const next = task.parse({ ...current, ...changes });
    if (next.generation < expectedGeneration) throw new Error("Stale task");
    const result = this.db
      .prepare(`UPDATE tasks SET state = ?, sessionRef = ?, generation = ?
      WHERE id = ? AND generation = ?`)
      .run(next.state, next.sessionRef, next.generation, id, expectedGeneration);
    if (result.changes !== 1) throw new Error("Stale task");
  }

  interruptRunning() {
    this.db.exec(
      "UPDATE tasks SET state = 'interrupted' WHERE state IN ('starting','active','awaiting-input')",
    );
  }

  close() {
    this.db.close();
  }
}

const summary = task.pick({
  mode: true,
  id: true,
  brief: true,
  backend: true,
  generation: true,
  state: true,
});
