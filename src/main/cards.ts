import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type CardKind,
  cardKind,
  type CardMatch,
  cardMatchLimit,
  type CardRecord,
  type SavedView,
  type TaskDiff,
  taskDiff,
  type TaskState,
} from "../shared/contracts";
import { attachmentSet, cardRef, offerSchema } from "../shared/session";
import { brief } from "./worktrees";

export const workerFailed =
  "Worker failed. Check the provider connection and inspect the worktree.";
const cutOff = "This turn was cut off when Aetheris stopped.";

// Everything a card holds beyond its own words, which live in `text` where search reads them.
const cardData = z.object({
  offer: z.record(z.string(), z.unknown()).optional(),
  // The worker's last message shown under a request, when it differs from the request's words.
  last: z.string().optional(),
  attachments: attachmentSet.optional(),
  diff: taskDiff.optional(),
  stopped: z.literal(true).optional(),
  // Not `$.files`, the full list of a report's changes: only `changes()` reads that.
});
const cardRow = z.object({
  taskId: z.string(),
  generation: z.int(),
  ref: z.string(),
  kind: cardKind,
  text: z.string(),
  data: z.string(),
  at: z.int(),
  closedAt: z.int().nullable(),
  answer: z.string().nullable(),
  hidden: z.int(),
});

export type StoredCard = CardRecord & { taskId: string; hidden: boolean; last?: string };

// A bad row is skipped, so it can never break the task list.
function parse(row: unknown): StoredCard | undefined {
  try {
    const { data, closedAt, answer, hidden, ...card } = cardRow.parse(row);
    const { offer, ...rest } = cardData.parse(JSON.parse(data));
    const request = card.kind !== "reply" && card.kind !== "end";
    return {
      ...card,
      ...rest,
      // A permission's words are its tool and detail, which its offer keeps apart.
      ...(request && {
        offer: offerSchema.parse(
          card.kind === "permission" ? offer : { ...offer, text: card.text },
        ),
      }),
      ...(closedAt !== null && { closedAt }),
      ...(answer !== null && { answer }),
      hidden: !!hidden,
    };
  } catch {
    return;
  }
}

/** The view a task without a live session shows, from its open cards oldest first. */
export function savedView(cards: readonly StoredCard[]): SavedView | undefined {
  const requests = cards.filter((card) => card.offer);
  const newest = requests.at(-1);
  if (newest?.offer) {
    const { attachments, offer } = newest;
    return {
      offers: requests.flatMap((card) => card.offer ?? []),
      text: newest.last ?? (offer.kind === "permission" ? "" : offer.text),
      ...(attachments && { attachments }),
    };
  }
  const reply = cards.filter((card) => card.kind === "reply").at(-1);
  if (!reply) return;
  const cut = reply.ref.lastIndexOf(":");
  return {
    offers: [],
    reply: { id: reply.ref.slice(0, cut), revision: Number(reply.ref.slice(cut + 1)) },
    text: reply.text,
    ...(reply.attachments && { attachments: reply.attachments }),
    ...(reply.stopped && { stopped: true }),
  };
}

// Every read and write of the `cards` and `drafts` tables. Callers pass masked text.
export class CardStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(work: () => T) => T,
  ) {
    // SQLite's own LIKE and lower() ignore case for ASCII letters only.
    db.function("holds", { deterministic: true }, (text, needle) =>
      Number(typeof text === "string" && text.toLowerCase().includes(String(needle))),
    );
  }

  private insert(
    taskId: string,
    generation: number,
    ref: string,
    kind: CardKind,
    text: string,
    data: z.input<typeof cardData> = {},
  ) {
    // A closed card stays closed when the session's last event names it again.
    this.db
      .prepare(`INSERT INTO cards (taskId, generation, ref, kind, text, data, at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(taskId, generation, ref, kind, text, JSON.stringify(data), Date.now());
  }

  /** Makes this generation's open cards match what the session shows now. `held` stays open. */
  sync(taskId: string, generation: number, live: SavedView, held?: string) {
    const { attachments, stopped } = live;
    this.transaction(() => {
      const refs = held ? [held] : [];
      for (const offer of live.offers) {
        const ref = cardRef(offer);
        refs.push(ref);
        if (offer.kind === "permission")
          this.insert(taskId, generation, ref, offer.kind, `${offer.tool}: ${offer.detail}`, {
            offer,
            last: live.text,
            attachments,
          });
        else {
          const { text, ...rest } = offer;
          this.insert(taskId, generation, ref, offer.kind, text, {
            offer: rest,
            last: live.text === text ? undefined : live.text,
            attachments,
          });
        }
      }
      if (live.reply) {
        const ref = cardRef(live.reply);
        refs.push(ref);
        this.insert(taskId, generation, ref, "reply", live.text, { attachments, stopped });
        // A longer turn keeps the card's ref, so its words can change. New words show the card
        // again and make it the newest report, also within the same millisecond.
        this.db
          .prepare(`UPDATE cards SET
              at = CASE WHEN text IS ?1 THEN at
                ELSE max(?2, (SELECT max(at) + 1 FROM cards WHERE taskId = ?3)) END,
              hidden = CASE WHEN text IS ?1 THEN hidden ELSE 0 END,
              text = ?1,
              data = json_patch(data, ?4)
            WHERE taskId = ?3 AND generation = ?5 AND ref = ?6 AND closedAt IS NULL
              AND json_valid(data)`)
          .run(
            live.text,
            Date.now(),
            taskId,
            // json_patch removes a key that is null.
            JSON.stringify({ attachments: attachments ?? null, stopped: stopped ?? null }),
            generation,
            ref,
          );
      }
      this.db
        .prepare(`UPDATE cards SET closedAt = ? WHERE taskId = ? AND generation = ?
          AND closedAt IS NULL AND kind != 'end' AND ref NOT IN (SELECT value FROM json_each(?))`)
        .run(Date.now(), taskId, generation, JSON.stringify(refs));
    });
  }

  /** An answer the turn went on from: a closed reply card with the line typed after it. */
  said(taskId: string, generation: number, text: string, answer?: string) {
    const at = Date.now();
    this.db
      .prepare(`INSERT INTO cards (taskId, generation, ref, kind, text, data, at, closedAt, answer)
        VALUES (?, ?, ?, 'reply', ?, '{}', ?, ?, ?)`)
      .run(taskId, generation, `${randomUUID()}:1`, text, at, at, answer ?? null);
  }

  /** A run ended, or failed before it started. Other states change nothing. */
  settle(taskId: string, generation: number, state: TaskState, cause?: string) {
    // Only the user's Stop, Close or Drop stops a task.
    if (state === "stopped") return this.close(taskId);
    if (state === "completed") {
      // The worker ended by itself: its requests died with it, its report stays.
      this.db
        .prepare(`UPDATE cards SET closedAt = ? WHERE taskId = ? AND generation = ?
          AND closedAt IS NULL AND kind NOT IN ('reply', 'end')`)
        .run(Date.now(), taskId, generation);
      return;
    }
    if (state !== "failed" && state !== "interrupted") return;
    this.transaction(() => {
      let tool: unknown;
      if (state === "failed")
        // Not `end`: the real cause arrives after the state, and its card keeps its ref.
        this.db
          .prepare(`UPDATE cards SET closedAt = ? WHERE taskId = ? AND generation = ?
            AND closedAt IS NULL AND kind != 'end'`)
          .run(Date.now(), taskId, generation);
      // Older generations stay: a refused Continue must keep the card and the words.
      else
        tool = this.db
          .prepare(`UPDATE cards SET closedAt = ? WHERE taskId = ? AND closedAt IS NULL
            AND kind = 'permission'
            RETURNING CASE WHEN json_valid(data) THEN json_extract(data, '$.offer.tool') END AS tool`)
          .all(Date.now(), taskId)[0]?.tool;
      if (
        this.db.prepare("SELECT 1 FROM cards WHERE taskId = ? AND closedAt IS NULL").get(taskId)
      ) {
        // Only this run's card: a refused Continue must not replace why the task failed before.
        if (cause)
          this.db
            .prepare(`UPDATE cards SET text = ? WHERE taskId = ? AND generation = ?
              AND kind = 'end' AND closedAt IS NULL`)
            .run(cause, taskId, generation);
        return;
      }
      let text = cause ?? (state === "failed" ? workerFailed : cutOff);
      if (typeof tool === "string") text += ` It was waiting for your permission to use ${tool}.`;
      this.insert(taskId, generation, `end:${generation}`, "end", text);
    });
  }

  /** The generation matters: this also reaches a just-closed card, and request ids repeat. */
  answer(taskId: string, generation: number, ref: string, answer: string) {
    this.db
      .prepare(`UPDATE cards SET closedAt = coalesce(closedAt, ?), answer = coalesce(answer, ?)
        WHERE taskId = ? AND generation = ? AND ref = ?`)
      .run(Date.now(), answer, taskId, generation, ref);
  }

  /** Closes every open card; the answer goes on `ref`, else on the newest one. */
  close(taskId: string, answer?: string, ref?: string) {
    this.transaction(() => {
      if (answer)
        this.db
          .prepare(`UPDATE cards SET answer = ? WHERE rowid = (SELECT rowid FROM cards
            WHERE taskId = ? AND closedAt IS NULL ORDER BY ref IS ? DESC, at DESC, rowid DESC LIMIT 1)`)
          .run(answer, taskId, ref ?? null);
      this.db
        .prepare("UPDATE cards SET closedAt = ? WHERE taskId = ? AND closedAt IS NULL")
        .run(Date.now(), taskId);
    });
  }

  hide(cards: readonly { taskId: string; ref: string }[], hidden: boolean) {
    const update = this.db.prepare(
      "UPDATE cards SET hidden = ? WHERE taskId = ? AND ref = ? AND closedAt IS NULL",
    );
    this.transaction(() => {
      for (const { taskId, ref } of cards) update.run(Number(hidden), taskId, ref);
    });
  }

  /** All open cards by task, oldest first. */
  open() {
    const tasks = new Map<string, StoredCard[]>();
    for (const row of this.db
      .prepare("SELECT * FROM cards WHERE closedAt IS NULL ORDER BY at, rowid")
      .all()) {
      const card = parse(row);
      if (!card) continue;
      const cards = tasks.get(card.taskId);
      if (cards) cards.push(card);
      else tasks.set(card.taskId, [card]);
    }
    return tasks;
  }

  /** Every card of a task, newest first. */
  all(taskId: string): CardRecord[] {
    return this.db
      .prepare("SELECT * FROM cards WHERE taskId = ? ORDER BY at DESC, rowid DESC")
      .all(taskId)
      .flatMap((row) => {
        const card = parse(row);
        if (!card) return [];
        const { taskId: _task, hidden: _hidden, last: _last, ...record } = card;
        return record;
      });
  }

  find(query: string): CardMatch[] {
    const needle = query.toLowerCase();
    return this.db
      .prepare(`SELECT taskId, ref, text, answer FROM cards
        WHERE holds(text, ?1) OR holds(answer, ?1)
        ORDER BY at DESC, rowid DESC LIMIT ${cardMatchLimit}`)
      .all(needle)
      .map((row) => {
        const { taskId, ref, text, answer } = cardRow
          .pick({ taskId: true, ref: true, text: true, answer: true })
          .parse(row);
        const lines = `${text}\n${answer ?? ""}`.split("\n");
        const line = lines.find((l) => l.toLowerCase().includes(needle)) ?? lines[0];
        return { taskId, ref, line: line.slice(0, 160) };
      });
  }

  saveDiff(taskId: string, diff: TaskDiff) {
    const { files, more } = diff;
    this.db
      .prepare(`UPDATE cards SET data = json_set(data, '$.diff', json(?), '$.files', json(?))
        WHERE taskId = ? AND kind = 'reply' AND closedAt IS NULL AND json_valid(data)`)
      .run(JSON.stringify(brief(diff)), JSON.stringify({ files, more }), taskId);
  }

  /** The newest report with a full list of changes, else the newest with totals. */
  changes(taskId: string, open = false): TaskDiff | undefined {
    const row = this.db
      .prepare(`SELECT json_extract(data, '$.diff') AS diff, json_extract(data, '$.files') AS full
        FROM cards WHERE taskId = ?1 AND kind = 'reply' AND (?2 = 0 OR closedAt IS NULL)
          AND CASE WHEN json_valid(data) THEN json_extract(data, '$.diff') IS NOT NULL END
        ORDER BY full IS NULL, at DESC, rowid DESC LIMIT 1`)
      .get(taskId, Number(open));
    if (!row) return;
    try {
      const full = typeof row.full === "string" ? JSON.parse(row.full) : {};
      return taskDiff.parse({ ...JSON.parse(String(row.diff)), ...full });
    } catch {
      return;
    }
  }

  /** The newest report's words, open or closed. */
  lastReply(taskId: string): string | undefined {
    const text = this.db
      .prepare(`SELECT text FROM cards WHERE taskId = ? AND kind = 'reply'
        ORDER BY at DESC, rowid DESC LIMIT 1`)
      .get(taskId)?.text;
    return typeof text === "string" ? text : undefined;
  }

  drafts(): Record<string, unknown> {
    return Object.fromEntries(
      this.db
        .prepare("SELECT key, value FROM drafts")
        .all()
        .flatMap(({ key, value }) => {
          try {
            return [[String(key), JSON.parse(String(value))]];
          } catch {
            return [];
          }
        }),
    );
  }

  saveDraft(key: string, json: string | null) {
    if (json === null) this.db.prepare("DELETE FROM drafts WHERE key = ?").run(key);
    else
      this.db
        .prepare(
          "INSERT INTO drafts (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .run(key, json);
  }

  // Card refs hold `:`, so the keys are built from the open cards, never split.
  sweepDrafts() {
    this.db.exec(`DELETE FROM drafts WHERE key LIKE 'card:%' AND key NOT IN
      (SELECT 'card:' || taskId || ':' || ref FROM cards WHERE closedAt IS NULL)`);
  }
}
