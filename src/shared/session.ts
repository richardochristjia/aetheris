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
export type QuestionOption = {
  label: string;
  description?: string;
  preview?: string;
  recommended?: boolean;
};
export type Offer = z.infer<typeof offerKey> &
  (
    | { kind: "permission"; tool: string; detail: string }
    | {
        kind: "question";
        text: string;
        options?: QuestionOption[];
        multiSelect?: boolean;
        step?: { index: number; total: number };
      }
    | { kind: "plan"; text: string }
  );
export const answer = z.discriminatedUnion("kind", [
  offerKey.extend({
    kind: z.literal("permission"),
    allow: z.boolean(),
    message: z.string().trim().min(1).max(2000).optional(),
  }),
  offerKey.extend({ kind: z.literal("question"), text: z.string().trim().min(1).max(8000) }),
  offerKey.extend({ kind: z.literal("plan"), approve: z.boolean() }),
]);
export type Answer = z.infer<typeof answer>;

export type SessionUpdate =
  | { type: "text"; text: string }
  | { type: "activity"; text: string }
  | { type: "approve-plan" }
  | { type: "review"; file: string; url: string }
  | { type: "review-end"; file: string }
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
    | { type: "expired"; id: string; revision: number }
    | { type: "turn-end" };
};
