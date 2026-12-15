import { z } from "zod";

import {
  answer,
  backend,
  selection,
  sessionKey,
  offerKey,
  type Offer,
  type Connection,
  type SessionKey,
} from "./session";
export { backend };
export type SessionBackend = z.infer<typeof backend>;
export const taskState = z.enum([
  "prepared",
  "starting",
  "active",
  "awaiting-input",
  "completed",
  "stopped",
  "interrupted",
  "failed",
]);
export type TaskState = z.infer<typeof taskState>;
export function isRunning(state: TaskState) {
  return state === "starting" || state === "active" || state === "awaiting-input";
}

export const taskMode = z.enum(["ordinary", "forge"]);

export const response = z.strictObject({ session: sessionKey, answer });
export type Response = z.infer<typeof response>;
export const reviewRequest = z.strictObject({ session: sessionKey, review: offerKey });
export type ReviewRequest = z.infer<typeof reviewRequest>;

export interface ConversationView {
  session: SessionKey;
  offers: Offer[];
  review?: ReviewRequest["review"];
  // An idle turn without a recognized decision can be answered in Session only.
  reply?: z.infer<typeof offerKey>;
  text: string;
  checkSession: boolean;
}

// Project only structured evidence. Raw tool payloads, native task IDs and
// checkpoint outcomes (which may contain secrets) stay out of the renderer.
export const workflowView = z.strictObject({
  phase: z.enum(["ordinary", "forge", "approve-plan", "ship-plan"]),
  helpers: z.array(
    z.strictObject({
      id: z.number(),
      parentId: z.number().optional(),
      name: z.string(),
      state: z.enum(["running", "completed", "failed", "stopped", "interrupted"]),
    }),
  ),
  tier: z.enum(["S", "M", "L"]).optional(),
  loop: z.enum(["micro", "simple", "phased"]).optional(),
  steps: z.array(
    z.strictObject({
      name: z.string(),
      status: z.enum(["done", "failed", "skipped", "incomplete"]),
    }),
  ),
  delivery: z
    .strictObject({
      mode: z.enum(["local", "push", "pr", "draft-pr"]),
      status: z.enum(["planned", "reported", "verified"]),
    })
    .optional(),
  issue: z.string().optional(),
});
export type WorkflowView = z.infer<typeof workflowView>;

export interface TaskSummary {
  workflow?: WorkflowView;
  conversation?: ConversationView;
  mode: z.infer<typeof taskMode>;
  id: string;
  brief: string;
  backend: SessionBackend;
  generation: number;
  state: TaskState;
  issue?: string;
}

export const newTask = selection.extend({
  mode: taskMode.optional(),
  projectToken: z.uuid(),
  base: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^-\s][^\s]*$/)
    .refine((value) => !value.includes("\0")),
  brief: z.string().trim().min(1).max(8000),
});
export type NewTask = z.infer<typeof newTask>;
export interface SelectedProject {
  token: string;
  name: string;
}

export interface DesktopBridge {
  pickRepository(): Promise<SelectedProject | null>;
  discover(): Promise<Connection[]>;
  startTask(details: NewTask): Promise<TaskSummary[]>;
  onTasksChanged(listener: () => void): () => void;
  listTasks(): Promise<TaskSummary[]>;
  respond(input: Response): Promise<void>;
  openReview(request: ReviewRequest): Promise<void>;
}

declare global {
  interface Window {
    aetheris: DesktopBridge;
  }
}
