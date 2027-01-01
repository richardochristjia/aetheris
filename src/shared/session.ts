import { z } from "zod";
import type { TaskState } from "./contracts";

export const backend = z.enum(["pi", "claude", "antigravity"]);

const identifier = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}]+$/u);
export const selection = z.strictObject({
  backend,
  provider: identifier,
  account: identifier,
  model: identifier,
});
export type Selection = z.infer<typeof selection>;
export type Role = "worker" | "first-mate";
export type Intervention = "steer" | "follow-up";

// One published set per task; all limits also apply before raster decode.
export const attachmentLimits = { count: 4, bytes: 10 * 1024 * 1024, pixels: 24_000_000 } as const;
export const attachmentInput = z.strictObject({
  path: z.string().min(1).max(1024).describe("Relative path inside this task's worktree"),
  caption: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .regex(/^[^\p{Cc}]+$/u)
    .optional(),
});
export type AttachmentReceipt = { ok: true } | { ok: false; error: string };

export const imageAttachment = z
  .strictObject({
    kind: z.literal("image"),
    id: z.uuid(),
    format: z.enum(["png", "jpeg", "webp"]),
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]+$/u),
    caption: attachmentInput.shape.caption,
    width: z.int().positive().max(attachmentLimits.pixels),
    height: z.int().positive().max(attachmentLimits.pixels),
  })
  .refine(({ width, height }) => width * height <= attachmentLimits.pixels);
export type ImageAttachment = z.infer<typeof imageAttachment>;
export const attachmentSet = z.array(imageAttachment).max(attachmentLimits.count);

export interface ModelOption extends Selection {
  label: string;
  roles: readonly Role[];
  interventions: readonly Intervention[];
  resume: boolean;
  workflow: boolean;
}

export interface Connection {
  backend: Selection["backend"];
  options: ModelOption[];
  issue?: string;
  workflowIssue?: string;
}

// This session ID belongs to the app. Native resume handles stay in the worker.
export const sessionKey = z.strictObject({
  taskId: identifier,
  backend,
  sessionId: z.uuid(),
  generation: z.int().positive(),
});
export type SessionKey = z.infer<typeof sessionKey>;

export const offerKey = z.strictObject({ id: identifier, revision: z.int().positive() });
const questionOption = z.strictObject({
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type QuestionOption = z.infer<typeof questionOption>;
// A schema, not only a type: the store reads saved offers back.
export const offerSchema = z.discriminatedUnion("kind", [
  offerKey.extend({ kind: z.literal("permission"), tool: z.string(), detail: z.string() }),
  offerKey.extend({
    kind: z.literal("question"),
    text: z.string(),
    options: z.array(questionOption).optional(),
    multiSelect: z.boolean().optional(),
    step: z.strictObject({ index: z.int(), total: z.int() }).optional(),
  }),
  offerKey.extend({ kind: z.literal("plan"), text: z.string() }),
]);
export type Offer = z.infer<typeof offerSchema>;
/** Names a card; request ids repeat across revisions. */
export const cardRef = ({ id, revision }: z.infer<typeof offerKey>) => `${id}:${revision}`;
/** Names one card's draft. With an empty ref it is the prefix of all of a task's. */
export const cardKey = (taskId: string, ref: string) => `card:${taskId}:${ref}`;
export const answer = z.discriminatedUnion("kind", [
  offerKey
    .extend({
      kind: z.literal("permission"),
      allow: z.boolean(),
      // Allow all for this task: this request and every later permission of the session.
      all: z.boolean().optional(),
      message: z.string().trim().min(1).max(2000).optional(),
    })
    .refine(({ allow, all }) => allow || !all),
  offerKey.extend({ kind: z.literal("question"), text: z.string().trim().min(1).max(8000) }),
  offerKey.extend({
    kind: z.literal("plan"),
    approve: z.boolean(),
    message: z.string().trim().min(1).max(8000).optional(),
  }),
]);
export type Answer = z.infer<typeof answer>;

export type ActionDetail =
  | { kind: "command"; command: string }
  // `write` replaces the whole file. Its end says whether the file is new: `created`.
  | { kind: "edit"; path: string; write?: true; created?: true; patch?: string }
  | { kind: "tool"; name: string; target?: string };

export type SessionUpdate =
  | { type: "text"; text: string }
  | { type: "activity"; text: string }
  | { type: "approve-plan" }
  | { type: "review"; file: string; url: string }
  | { type: "review-end"; file: string }
  | { type: "action"; id: string; helper?: true; detail: ActionDetail }
  // `stopped`: the manager saw it end while a Stop was under way.
  | {
      type: "action-end";
      id: string;
      failed?: true;
      patch?: string;
      created?: true;
      stopped?: true;
    }
  // A model turn ended inside a longer turn.
  | { type: "answered" }
  | { type: "line"; id: string; state: "taken" }
  | {
      type: "helper";
      id: string;
      name: string;
      state: "running" | "completed" | "failed" | "stopped";
      runId?: string;
      shipPlan?: string;
      parentId?: string;
    }
  | { type: "end"; state: "completed" | "interrupted" | "failed"; reason?: string };
export type SessionEvent = SessionKey & {
  eventId: string;
  data:
    | SessionUpdate
    | { type: "state"; state: Exclude<TaskState, "prepared"> }
    | { type: "offer"; offer: Offer }
    // `ended`: the session is closing, so nobody answered or withdrew the request.
    | { type: "expired"; id: string; revision: number; ended?: true }
    // Only for a turn that nobody prompted.
    | { type: "turn-start" }
    | { type: "line"; id: string; state: "waiting"; text: string }
    | { type: "line"; id: string; state: "cancelled" }
    | { type: "turn-end"; attachments?: ImageAttachment[]; stopped?: true };
};
