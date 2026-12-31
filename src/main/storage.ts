import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type ActionPermissionMode,
  actionPermissionMode,
  backend,
  type Crew,
  type FindingsSource,
  isRunning,
  type Repository,
  type TaskSummary,
  taskMode,
  taskState,
  type WorkflowView,
  workflowView,
} from "../shared/contracts";
import { attachmentLimits, attachmentSet } from "../shared/session";
import type { ImageSnapshot } from "./attachments";
import { CardStore } from "./cards";
import type { EvidenceBaseline } from "./evidence";
import { displayName, folderOf, prefixFor, shortBranch } from "./repositories";

import { sessionResume } from "./session/manager";

const startSource = z.enum(["fetched", "last-fetched", "local"]);
const task = z.strictObject({
  id: z.uuid(),
  brief: z.string().min(1),
  project: z.string().min(1),
  base: z.string().min(1),
  worktree: z.string().min(1),
  mode: taskMode,
  readOnly: z.boolean(),
  backend,
  provider: z.string().min(1),
  model: z.string().min(1),
  account: z.string().min(1),
  generation: z.int().positive(),
  sessionRef: z.string().min(1).nullable(),
  state: taskState,
  /** The full ref the work is delivered to; absent on tasks made before store v11. */
  target: z.string().min(1).nullish(),
  startedFrom: startSource.nullish(),
});
export type Task = z.infer<typeof task>;
const storedTask = task.extend({ readOnly: z.literal([0, 1]).transform(Boolean) });
/** What became of a task's work. Not part of `Task`: only the merge checks and the Trash read it. */
const delivery = z.strictObject({
  tip: z.string().min(1).optional(),
  mergedAt: z.int().optional(),
  worktreeState: z.enum(["removing", "removed"]).optional(),
  kept: z.string().optional(),
});
export type Delivery = z.infer<typeof delivery>;

export function canRecover(state: Task["state"]) {
  return state === "interrupted" || state === "failed" || state === "stopped";
}

export function reference(value: unknown, backend: Task["backend"]) {
  if (typeof value !== "string") return;
  try {
    const ref = sessionResume.parse(JSON.parse(value));
    if (ref.backend === backend) return ref;
  } catch {
    // Invalid or legacy references can be inspected, never replaced with a new session.
  }
}

// Only the utility process opens this database. A complete task is one atomic row.
export class TaskStore {
  private readonly db: DatabaseSync;
  readonly cards: CardStore;

  constructor(profile: string) {
    const directory = join(profile, "tasks");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const path = join(directory, "state.sqlite");
    this.db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
      // Drafts are stored as typed, keys included: deleting one must also clear its bytes.
      this.db.exec("PRAGMA secure_delete = ON");
      const version = z
        .int()
        .min(0)
        .parse(this.db.prepare("PRAGMA user_version").get()?.user_version);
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
      if (version <= 2) {
        this.db.exec(`
          BEGIN IMMEDIATE;
          ALTER TABLE tasks ADD COLUMN workflow TEXT;
          PRAGMA user_version = 3;
          COMMIT;
        `);
      } else if (version > 12) {
        throw new Error("This task store needs a newer version of Aetheris.");
      }
      if (version <= 3) this.transaction(() => this.migrateToRepositories());
      if (version <= 4) {
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE tasks ADD COLUMN readOnly INTEGER NOT NULL DEFAULT 0 CHECK (readOnly IN (0, 1));
          PRAGMA user_version = 5;
        `),
        );
      }
      if (version <= 5)
        this.transaction(() =>
          this.db.exec("ALTER TABLE tasks ADD COLUMN answer TEXT; PRAGMA user_version = 6;"),
        );
      if (version <= 6)
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE tasks ADD COLUMN createdAt INTEGER;
          ALTER TABLE tasks ADD COLUMN answeredAt INTEGER;
          PRAGMA user_version = 7;
        `),
        );
      if (version <= 7)
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE tasks ADD COLUMN answerAttachmentId TEXT;
          CREATE TABLE attachments (
            taskId TEXT NOT NULL REFERENCES tasks(id), id TEXT NOT NULL,
            position INTEGER NOT NULL CHECK (position >= 0 AND position < ${attachmentLimits.count}),
            metadata TEXT NOT NULL, bytes BLOB NOT NULL
              CHECK (length(bytes) BETWEEN 1 AND ${attachmentLimits.bytes}),
            PRIMARY KEY (taskId, id), UNIQUE (taskId, position)
          ) STRICT;
          PRAGMA user_version = 8;
        `),
        );
      if (version <= 8)
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE tasks ADD COLUMN originTaskId TEXT REFERENCES tasks(id);
          PRAGMA user_version = 9;
        `),
        );
      // Tasks left running by an older version count as interrupted before cards existed, so
      // they get none. Stored answers become closed cards, which wait on nobody.
      if (version <= 9)
        this.transaction(() =>
          this.db.exec(`
          UPDATE tasks SET state = 'interrupted' WHERE state IN ('starting','active','awaiting-input');
          ALTER TABLE tasks ADD COLUMN endedAt INTEGER;
          UPDATE tasks SET endedAt = coalesce(answeredAt, createdAt);
          CREATE TABLE cards (
            taskId TEXT NOT NULL REFERENCES tasks(id), generation INTEGER NOT NULL, ref TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('permission','question','plan','reply','end')),
            text TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL,
            closedAt INTEGER, answer TEXT, hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
            PRIMARY KEY (taskId, generation, ref)
          ) STRICT;
          CREATE INDEX cards_open ON cards(taskId) WHERE closedAt IS NULL;
          CREATE TABLE drafts (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
          INSERT INTO cards (taskId, generation, ref, kind, text, at, closedAt)
            SELECT id, generation, 'answer:1', 'reply', answer,
              coalesce(answeredAt, createdAt, 0), coalesce(answeredAt, createdAt, 0)
            FROM tasks WHERE readOnly = 1 AND length(trim(answer)) > 0;
          PRAGMA user_version = 10;
        `),
        );
      // A stored `HEAD` base was the old default, so those drafts now follow the working branch.
      // Quotes inside a brief are stored escaped, so the replace cannot reach one.
      if (version <= 10)
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE repositories ADD COLUMN branch TEXT;
          ALTER TABLE tasks ADD COLUMN target TEXT;
          ALTER TABLE tasks ADD COLUMN startedFrom TEXT
            CHECK (startedFrom IN ('fetched','last-fetched','local'));
          UPDATE drafts SET value = replace(value, ',"base":"HEAD"', '') WHERE key = 'entries';
          PRAGMA user_version = 11;
        `),
        );
      if (version <= 11)
        this.transaction(() =>
          this.db.exec(`
          ALTER TABLE tasks ADD COLUMN tip TEXT;
          ALTER TABLE tasks ADD COLUMN mergedAt INTEGER;
          ALTER TABLE tasks ADD COLUMN worktreeState TEXT
            CHECK (worktreeState IN ('removing','removed'));
          ALTER TABLE tasks ADD COLUMN kept TEXT;
          PRAGMA user_version = 12;
        `),
        );
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.cards = new CardStore(this.db, (work) => this.transaction(work));
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateToRepositories() {
    this.db.exec(`
      CREATE TABLE repositories (
        id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, path TEXT UNIQUE NOT NULL,
        prefix TEXT UNIQUE NOT NULL CHECK (prefix GLOB '[A-Z][A-Z0-9][A-Z0-9]'),
        next INTEGER NOT NULL CHECK (next > 0)
      ) STRICT;
      ALTER TABLE tasks ADD COLUMN repositoryId TEXT REFERENCES repositories(id);
      ALTER TABLE tasks ADD COLUMN number INTEGER;
      ALTER TABLE tasks ADD COLUMN crew INTEGER CHECK (crew BETWEEN 0 AND 4);
      CREATE UNIQUE INDEX tasks_key ON tasks(repositoryId, number);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    `);
    // Paths are stored as-is: a folder that no longer exists must not fail the upgrade.
    const rows = z
      .array(z.object({ rowid: z.int(), project: z.string() }))
      .parse(this.db.prepare("SELECT rowid, project FROM tasks ORDER BY rowid").all());
    const folders = [...new Set(rows.map((row) => row.project))];
    for (const path of folders)
      this.ensureRepository(
        path,
        folders.some((other) => other !== path && folderOf(other) === folderOf(path)),
      );
    const counts = new Map<string, number>();
    const update = this.db.prepare(
      "UPDATE tasks SET repositoryId = ?, number = ?, crew = ? WHERE rowid = ?",
    );
    rows.forEach(({ rowid, project }, index) => {
      const id = this.ensureRepository(project);
      const number = (counts.get(id) ?? 0) + 1;
      counts.set(id, number);
      update.run(id, number, index % 5, rowid);
    });
    for (const [id, count] of counts)
      this.db.prepare("UPDATE repositories SET next = ? WHERE id = ?").run(count + 1, id);
    this.db.exec("PRAGMA user_version = 4");
  }

  // `qualify` forces parent/folder when another folder shares this basename.
  // Returns only the id: the v4 migration calls this before later columns exist.
  private ensureRepository(path: string, qualify = false): string {
    const found = this.db.prepare("SELECT id FROM repositories WHERE path = ?").get(path)?.id;
    if (typeof found === "string") return found;
    const rows = z
      .array(z.object({ name: z.string(), prefix: z.string() }))
      .parse(this.db.prepare("SELECT name, prefix FROM repositories").all());
    const names = new Set(rows.map((row) => row.name));
    if (qualify) names.add(folderOf(path));
    const name = displayName(path, names);
    const prefix = prefixFor(name, new Set(rows.map((row) => row.prefix)));
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO repositories (id, name, path, prefix, next) VALUES (?, ?, ?, ?, 1)")
      .run(id, name, path, prefix);
    return id;
  }

  private projectRepository(row: unknown): Repository {
    const result = repositoryRow.parse(row);
    return { ...result, actionPermissionMode: this.actionPermissionMode(result.id) };
  }

  private findRepository(id: string): Repository | undefined {
    const row = this.db.prepare(`${repositorySelect} WHERE r.id = ?`).get(id);
    return row && this.projectRepository(row);
  }

  repositories(): Repository[] {
    return this.db
      .prepare(`${repositorySelect} ORDER BY r.rowid`)
      .all()
      .map((row) => this.projectRepository(row));
  }

  registerRepository(path: string): Repository {
    const found = this.transaction(() => this.findRepository(this.ensureRepository(path)));
    if (!found) throw new Error("Repository was not saved");
    return found;
  }

  /** The short name new tasks start from, or null to have it detected again. */
  setRepositoryBranch(id: string, branch: string | null) {
    const result = this.db
      .prepare("UPDATE repositories SET branch = ? WHERE id = ?")
      .run(branch, id);
    if (result.changes !== 1) throw new Error("Unknown repository");
  }

  // Keys stay stable: a repository with tasks keeps its prefix and cannot be removed.
  private idleRepository(id: string) {
    const found = this.findRepository(id);
    if (!found) throw new Error("Unknown repository");
    if (found.tasks > 0) throw new Error("Repository has tasks");
  }

  renamePrefix(id: string, prefix: string) {
    this.transaction(() => {
      this.idleRepository(id);
      try {
        this.db.prepare("UPDATE repositories SET prefix = ? WHERE id = ?").run(prefix, id);
      } catch (error) {
        if (error instanceof Error && /UNIQUE/.test(error.message))
          throw new Error("Prefix is taken");
        throw error;
      }
    });
  }

  setRepositoryActionPermission(id: string, mode: ActionPermissionMode) {
    this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM repositories WHERE id = ?").get(id))
        throw new Error("Unknown repository");
      this.setSetting(actionPermissionKey(id), JSON.stringify(mode));
    });
  }

  private actionPermissionMode(id: string): ActionPermissionMode {
    try {
      const json = this.getSetting(actionPermissionKey(id));
      return json === undefined ? "ask" : actionPermissionMode.parse(JSON.parse(json));
    } catch {
      return "ask";
    }
  }

  taskActionPermissionMode(id: string, generation: number): ActionPermissionMode {
    const repositoryId = this.db
      .prepare(`SELECT r.id FROM tasks t JOIN repositories r ON r.id = t.repositoryId
        WHERE t.id = ? AND t.generation = ? AND t.readOnly = 0
        AND t.state IN ('starting', 'active', 'awaiting-input')`)
      .get(id, generation)?.id;
    return typeof repositoryId === "string" ? this.actionPermissionMode(repositoryId) : "ask";
  }

  removeRepository(id: string) {
    this.transaction(() => {
      this.idleRepository(id);
      this.db.prepare("DELETE FROM repositories WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(actionPermissionKey(id));
    });
  }

  getSetting(key: string): string | undefined {
    const value = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key)?.value;
    return typeof value === "string" ? value : undefined;
  }

  setSetting(key: string, json: string) {
    this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, json);
  }

  findingsSource({ taskId, generation }: FindingsSource) {
    const row = this.db
      .prepare(`SELECT t.repositoryId, t.base, t.backend, t.provider, t.account, t.model, t.answer, t.state
      FROM tasks t JOIN repositories r ON r.id = t.repositoryId
      WHERE t.id = ? AND t.generation = ? AND t.readOnly = 1 AND t.state IN ('active', 'awaiting-input', 'interrupted', 'failed')
        AND t.worktreeState IS NULL
        AND length(trim(t.answer)) > 0`)
      .get(taskId, generation);
    const source = row && findingsRow.parse(row);
    return source?.answer.trim() ? source : undefined;
  }

  insert(record: Task) {
    const row = task.parse(record);
    // One transaction: a failed insert burns no number and registers no repository.
    this.transaction(() => {
      const repositoryId = this.ensureRepository(row.project);
      const number = z
        .int()
        .parse(
          this.db
            .prepare("UPDATE repositories SET next = next + 1 WHERE id = ? RETURNING next - 1 AS n")
            .get(repositoryId)?.n,
        );
      this.db
        .prepare(`INSERT INTO tasks
      (id, brief, project, base, worktree, backend, provider, model, account, generation, sessionRef, state, mode,
       repositoryId, number, crew, readOnly, createdAt, target, startedFrom)
      VALUES ($id, $brief, $project, $base, $worktree, $backend, $provider, $model, $account, $generation, $sessionRef, $state, $mode,
       $repositoryId, $number, (SELECT COUNT(*) FROM tasks WHERE originTaskId IS NULL) % 5, $readOnly, $createdAt, $target, $startedFrom)`)
        .run({
          ...row,
          readOnly: Number(row.readOnly),
          repositoryId,
          number,
          createdAt: Date.now(),
          target: row.target ?? null,
          startedFrom: row.startedFrom ?? null,
        });
    });
  }

  // Turns an answered read-only task into an editing one in place; the guard makes a second call fail.
  promote(
    id: string,
    expectedGeneration: number,
    changes: Pick<Task, "brief" | "mode" | "backend" | "provider" | "account" | "model">,
  ) {
    const current = this.get(id);
    if (!current) throw new Error(unavailable);
    const next = task.parse({ ...current, ...changes });
    this.transaction(() => {
      const result = this.db
        .prepare(`UPDATE tasks SET readOnly = 0, brief = $brief, mode = $mode, backend = $backend,
        provider = $provider, account = $account, model = $model, generation = generation + 1,
        sessionRef = NULL, workflow = NULL, answerAttachmentId = NULL, state = 'starting',
        endedAt = NULL, kept = NULL
        WHERE id = $id AND generation = $expected AND readOnly = 1 AND worktreeState IS NULL
          AND state IN ('active', 'awaiting-input', 'interrupted', 'failed', 'stopped')
          AND length(trim(answer)) > 0`)
        .run({
          id,
          expected: expectedGeneration,
          brief: next.brief,
          mode: next.mode,
          backend: next.backend,
          provider: next.provider,
          account: next.account,
          model: next.model,
        });
      if (result.changes !== 1) throw new Error(unavailable);
      // The question's images belong to its answer, not to the editing run.
      this.db.prepare("DELETE FROM attachments WHERE taskId = ?").run(id);
    });
    const promoted = this.get(id);
    if (!promoted) throw new Error(unavailable);
    return promoted;
  }

  get(id: string): Task | undefined {
    const row = this.db
      .prepare(`SELECT id, brief, project, base, worktree, backend, provider,
      model, account, generation, sessionRef, state, mode, readOnly, target, startedFrom
      FROM tasks WHERE id = ?`)
      .get(id);
    if (!row) return;
    const { target, startedFrom, ...rest } = row;
    return storedTask.parse({
      ...rest,
      ...(target && { target }),
      ...(startedFrom && { startedFrom }),
    });
  }

  delivery(id: string): Delivery {
    const row = this.db
      .prepare("SELECT tip, mergedAt, worktreeState, kept FROM tasks WHERE id = ?")
      .get(id);
    return delivery.parse(
      Object.fromEntries(Object.entries(row ?? {}).filter(([, value]) => value !== null)),
    );
  }

  /** A new tip is not merged yet. Says whether it was new. */
  saveTip(id: string, tip: string) {
    const result = this.db
      .prepare("UPDATE tasks SET tip = ?1, mergedAt = NULL WHERE id = ?2 AND tip IS NOT ?1")
      .run(tip, id);
    return result.changes === 1;
  }

  /** Marks `tip` as merged, only while it is still the task's tip. Says whether it did. */
  saveMerged(id: string, tip: string) {
    const result = this.db
      .prepare("UPDATE tasks SET mergedAt = ? WHERE id = ? AND tip = ? AND mergedAt IS NULL")
      .run(Date.now(), id, tip);
    return result.changes === 1;
  }

  /** Where the worktree is on its way to the Trash, and why it stayed. */
  saveRemoval(id: string, state: Delivery["worktreeState"] | null, kept: string | null = null) {
    this.db
      .prepare("UPDATE tasks SET worktreeState = ?, kept = ? WHERE id = ?")
      .run(state ?? null, kept, id);
  }

  /** The tasks whose removal a quit or a crash cut off. */
  removing(): string[] {
    return this.db
      .prepare("SELECT id FROM tasks WHERE worktreeState = 'removing'")
      .all()
      .map((row) => z.uuid().parse(row.id));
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

  saveAnswer(id: string, generation: number, text: string, answerAttachmentId?: string) {
    this.db
      .prepare(
        "UPDATE tasks SET answer = ?, answeredAt = ?, answerAttachmentId = ? WHERE id = ? AND generation = ?",
      )
      .run(text, Date.now(), answerAttachmentId ?? null, id, generation);
  }

  saveAttachments(id: string, generation: number, snapshots: readonly ImageSnapshot[]) {
    const images = attachmentSet.min(1).parse(snapshots.map(({ image }) => image));
    return this.transaction(() => {
      if (
        !this.db
          .prepare(`SELECT 1 FROM tasks WHERE id = ? AND generation = ?
        AND state IN ('active', 'awaiting-input')`)
          .get(id, generation)
      )
        return;
      this.db.prepare("DELETE FROM attachments WHERE taskId = ?").run(id);
      const insert = this.db.prepare("INSERT INTO attachments VALUES (?, ?, ?, ?, ?)");
      images.forEach((image, position) => {
        insert.run(id, image.id, position, JSON.stringify(image), snapshots[position].bytes);
      });
      return images;
    });
  }

  attachment(taskId: string, id: string): Uint8Array | null {
    const bytes = this.db
      .prepare(`SELECT bytes FROM attachments WHERE taskId = ? AND id = ?
      AND length(bytes) BETWEEN 1 AND ?`)
      .get(taskId, id, attachmentLimits.bytes)?.bytes;
    return bytes instanceof Uint8Array ? bytes : null;
  }

  workflow(id: string): WorkflowView | undefined {
    const value = this.db.prepare("SELECT workflow FROM tasks WHERE id = ?").get(id)?.workflow;
    if (typeof value === "string") return workflowView.parse(JSON.parse(value));
  }

  list(): TaskSummary[] {
    return this.db
      .prepare(
        `SELECT t.id, t.brief, t.backend, t.mode, t.readOnly, t.generation, t.state, t.workflow, t.sessionRef, t.answer,
        t.createdAt, t.answeredAt, t.endedAt, t.answerAttachmentId, t.originTaskId, t.target, t.startedFrom, t.mergedAt, t.worktreeState,
        t.kept,
        (SELECT json_group_array(json(a.metadata) ORDER BY a.position)
          FROM attachments a WHERE a.taskId = t.id) AS attachments,
        t.model AS modelLabel, t.crew, t.number, r.name AS repository, r.prefix
        FROM tasks t JOIN repositories r ON r.id = t.repositoryId ORDER BY t.rowid DESC`,
      )
      .all()
      .map(
        ({
          workflow,
          sessionRef,
          answer,
          createdAt,
          answeredAt,
          endedAt,
          attachments,
          answerAttachmentId,
          originTaskId,
          target,
          startedFrom,
          mergedAt,
          worktreeState,
          kept,
          ...row
        }) => {
          const result: TaskSummary = summary.parse(row);
          if (typeof originTaskId === "string") result.originTaskId = originTaskId;
          if (typeof attachments === "string" && attachments !== "[]")
            result.attachments = attachmentSet.parse(JSON.parse(attachments));
          // A worktree on its way to the Trash, or in it, is nothing to continue in.
          if (canRecover(result.state) && !worktreeState)
            result.recovery = reference(sessionRef, result.backend)
              ? "try-resume"
              : "missing-reference";
          if (
            typeof answerAttachmentId === "string" &&
            result.attachments?.[0]?.id === answerAttachmentId
          )
            result.answerHasAttachments = true;
          if (typeof answer === "string" && answer) result.answer = answer;
          if (typeof createdAt === "number") result.createdAt = createdAt;
          if (typeof answeredAt === "number" && (result.answer || result.answerHasAttachments))
            result.answeredAt = answeredAt;
          if (typeof endedAt === "number") result.endedAt = endedAt;
          // A typed base has a target but no start to report.
          if (typeof target === "string" && typeof startedFrom === "string")
            result.start = {
              branch: shortBranch(target),
              from: startSource.parse(startedFrom),
            };
          if (typeof mergedAt === "number" && typeof target === "string")
            result.merged = shortBranch(target);
          if (worktreeState === "removed") result.removed = true;
          if (typeof kept === "string") result.kept = kept;
          if (typeof workflow === "string")
            result.workflow = workflowView.parse(JSON.parse(workflow));
          return result;
        },
      );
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
      .prepare(`UPDATE tasks SET state = ?1, sessionRef = ?2, generation = ?3,
      endedAt = CASE WHEN ?1 IN ('completed', 'stopped') THEN coalesce(endedAt, ?4) END
      WHERE id = ?5 AND generation = ?6`)
      .run(next.state, next.sessionRef, next.generation, Date.now(), id, expectedGeneration);
    if (result.changes !== 1) throw new Error("Stale task");
  }

  interruptRunning() {
    // Also repair helpers after a crash between writing the terminal state
    // and closing its observer. A saved checkpoint never proves liveness.
    for (const { id, generation, state, workflow } of this.list()) {
      // A crash leaves no last event, so the cards are settled here.
      if (isRunning(state)) this.cards.settle(id, generation, "interrupted");
      if (!workflow || (workflow.saved && !workflow.helpers.some((h) => h.state === "running")))
        continue;
      for (const helper of workflow.helpers)
        if (helper.state === "running") helper.state = "interrupted";
      this.saveWorkflow(id, generation, { ...workflow, saved: true });
    }
    this.db.exec(
      "UPDATE tasks SET state = 'interrupted' WHERE state IN ('starting','active','awaiting-input')",
    );
  }

  close() {
    this.db.close();
  }
}

const repositorySelect = `SELECT r.id, r.name, r.path, r.prefix,
  (SELECT COUNT(*) FROM tasks t WHERE t.repositoryId = r.id) AS tasks, r.branch FROM repositories r`;
const repositoryRow = z.strictObject({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  prefix: z.string(),
  tasks: z.int(),
  branch: z.string().nullable(),
});

const unavailable = "Findings source is no longer available.";

const actionPermissionKey = (id: string) => `repository:${id}:action-permission`;

const crews = { 0: "he", 1: "ne", 2: "ar", 3: "kr", 4: "rn" } as const satisfies Record<
  number,
  Crew
>;
const findingsRow = task
  .pick({ base: true, backend: true, provider: true, account: true, model: true, state: true })
  .extend({ repositoryId: z.uuid(), answer: z.string() });
const summary = storedTask
  .pick({
    readOnly: true,
    mode: true,
    id: true,
    brief: true,
    backend: true,
    generation: true,
    state: true,
  })
  .extend({
    modelLabel: z.string(),
    crew: z.literal([0, 1, 2, 3, 4]),
    number: z.int(),
    prefix: z.string(),
    repository: z.string(),
  })
  .transform(({ crew, number, prefix, repository, ...fields }) => ({
    ...fields,
    repository,
    projectName: repository,
    key: `${prefix}-${number}`,
    crew: crews[crew],
  }));
