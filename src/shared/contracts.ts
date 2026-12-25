import { z } from "zod";

import {
  answer,
  backend,
  selection,
  sessionKey,
  offerKey,
  type ImageAttachment,
  type Intervention,
  type Offer,
  type Connection,
  type ModelOption,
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
export const proposalMode = z.enum([...taskMode.options, "question"]);

export const briefingRequest = z.strictObject({
  taskId: z.uuid(),
  generation: z.int().positive(),
  selection: selection.extend({ backend: z.enum(["pi", "claude"]) }),
  question: z.string().trim().min(1).max(1000),
});
export type BriefingRequest = z.infer<typeof briefingRequest>;
export type BriefingModel = BriefingRequest["selection"] & Pick<ModelOption, "label">;
export interface Briefing {
  answer: string;
  citations: { id: string; fact: string }[];
}

export const homeAsk = z.strictObject({
  selection: selection.extend({ backend: z.enum(["pi", "claude"]) }),
  question: z.string().trim().min(1).max(1000),
  // The chat bar's project chip; absent means "Any".
  repositoryId: z.uuid().optional(),
  history: z
    .array(z.strictObject({ ask: z.string().max(1000), answer: z.string().max(1600) }))
    .max(2),
});
export type HomeAsk = z.infer<typeof homeAsk>;
export interface HomeBriefing extends Briefing {
  proposal?: {
    repositoryId: string;
    repository: string;
    brief: string;
    mode: z.infer<typeof proposalMode>;
  };
}

export type HomeReplyFailure =
  | "invalid-reply"
  | "invalid-route"
  | "unresolved-repository"
  | "unknown-citation"
  | "missing-evidence";
export type HomeReply = HomeBriefing | { recovery: HomeReplyFailure };

export const resumeRequest = z.strictObject({
  taskId: z.uuid(),
  generation: z.int().positive(),
  text: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .refine((text) => !text.startsWith("/"), "Reply in plain text.")
    .optional(),
});
export type ResumeRequest = z.infer<typeof resumeRequest>;
export const closeRequest = z.strictObject({
  taskId: z.uuid(),
  generation: z.int().positive(),
  outcome: z.enum(["done", "drop"]),
});
export type CloseRequest = z.infer<typeof closeRequest>;

export const response = z.strictObject({ session: sessionKey, answer });
export type Response = z.infer<typeof response>;
export const reviewRequest = z.strictObject({ session: sessionKey, review: offerKey });
export type ReviewRequest = z.infer<typeof reviewRequest>;

export const linkRequest = z.strictObject({ taskId: z.uuid(), url: z.string().url().max(2000) });
export type LinkRequest = z.infer<typeof linkRequest>;

export const attachmentRequest = z.strictObject({ taskId: z.uuid(), id: z.uuid() });
export type AttachmentRequest = z.infer<typeof attachmentRequest>;

export const controlRequest = z.discriminatedUnion("action", [
  z.strictObject({ session: sessionKey, action: z.literal("stop") }),
  z.strictObject({
    session: sessionKey,
    action: z.enum(["steer", "follow-up"]),
    text: z.string().trim().min(1).max(8000),
  }),
]);
export type ControlRequest = z.infer<typeof controlRequest>;

export interface ConversationView {
  controls?: { interventions: readonly Intervention[] };
  session: SessionKey;
  offers: Offer[];
  review?: ReviewRequest["review"];
  // An idle turn without a recognized decision can be answered in Session only.
  reply?: z.infer<typeof offerKey>;
  text: string;
  attachments?: ImageAttachment[];
  checkSession: boolean;
}

// Project only structured evidence. Raw tool payloads, native task IDs and
// checkpoint outcomes (which may contain secrets) stay out of the renderer.
export const workflowView = z.strictObject({
  saved: z.boolean().optional(),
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

export type Crew = "he" | "ne" | "ar" | "kr" | "rn";
export const crewNames: Record<Crew, string> = {
  he: "Helium",
  ne: "Neon",
  ar: "Argon",
  kr: "Krypton",
  rn: "Radon",
};
export const actionPermissionMode = z.enum(["ask", "auto-allow"]);
export type ActionPermissionMode = z.infer<typeof actionPermissionMode>;

export interface Repository {
  id: string;
  name: string;
  path: string;
  prefix: string;
  tasks: number;
  actionPermissionMode: ActionPermissionMode;
}

export interface TaskDiff {
  files: { path: string; added: number; removed: number }[];
  more: number;
  /** Totals over every changed file, not only the listed ones. */
  added: number;
  removed: number;
  git: { branch?: string; ahead: boolean; dirty: boolean; pushed: boolean };
}

export interface TaskOverlap {
  key: string;
  files: string[];
  more: number;
}

export interface TaskSummary {
  readOnly: boolean;
  projectName: string;
  key: string;
  repository: string;
  crew: Crew;
  modelLabel: string;
  originTaskId?: string;
  findings?: { repositoryId: string; base: string; selection: z.infer<typeof selection> };
  workflow?: WorkflowView;
  conversation?: ConversationView;
  diff?: TaskDiff;
  overlaps?: TaskOverlap[];
  recovery?: "try-resume" | "missing-reference";
  answer?: string;
  answerHasAttachments?: true;
  attachments?: ImageAttachment[];
  /** Milliseconds since the epoch; absent on tasks made before store v7. */
  createdAt?: number;
  answeredAt?: number;
  mode: z.infer<typeof taskMode>;
  id: string;
  brief: string;
  backend: SessionBackend;
  generation: number;
  state: TaskState;
  issue?: string;
}

const findingsSource = z.strictObject({ taskId: z.uuid(), generation: z.int().positive() });
export type FindingsSource = z.infer<typeof findingsSource>;
export const taskBriefLimit = 8000;

export const newTask = selection.extend({
  mode: taskMode.optional(),
  readOnly: z.boolean().optional(),
  source: findingsSource.optional(),
  repositoryId: z.uuid(),
  base: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^-\s][^\s]*$/)
    .refine((value) => !value.includes("\0")),
  brief: z.string().trim().min(1).max(taskBriefLimit),
});
export type NewTask = z.infer<typeof newTask>;

export const repositoryId = z.uuid();
export const renamePrefixRequest = z.strictObject({
  id: repositoryId,
  prefix: z.string().regex(/^[A-Z][A-Z0-9]{2}$/),
});
export type RenamePrefixRequest = z.infer<typeof renamePrefixRequest>;
export const repositoryActionPermissionWrite = z.strictObject({
  id: repositoryId,
  mode: actionPermissionMode,
});
export type RepositoryActionPermissionWrite = z.infer<typeof repositoryActionPermissionWrite>;

const generalSettingKey = z.enum(["focus", "crewLabels", "panels", "firstMateModel", "cardSize"]);
export const settingKey = z.enum([...generalSettingKey.options, "workerModel"]);
export type SettingKey = z.infer<typeof settingKey>;
export const workerModelSetting = selection.nullable();
export const settingWrite = z.discriminatedUnion("key", [
  z.strictObject({
    key: generalSettingKey,
    value: z.json().refine((value) => JSON.stringify(value).length <= 16_384),
  }),
  z.strictObject({ key: z.literal("workerModel"), value: workerModelSetting }),
]);
export type SettingWrite = z.infer<typeof settingWrite>;

export interface DesktopBridge {
  listRepositories(): Promise<Repository[]>;
  // Opens the folder dialog; null when it is cancelled.
  registerRepository(): Promise<Repository | null>;
  renamePrefix(input: RenamePrefixRequest): Promise<void>;
  setRepositoryActionPermission(input: RepositoryActionPermissionWrite): Promise<void>;
  removeRepository(id: string): Promise<void>;
  getSetting(key: SettingKey): Promise<unknown>;
  setSetting(input: SettingWrite): Promise<void>;
  discover(): Promise<Connection[]>;
  briefingModels(): Promise<BriefingModel[]>;
  askFirstMate(input: BriefingRequest): Promise<Briefing>;
  askHome(input: HomeAsk): Promise<HomeReply>;
  startTask(details: NewTask): Promise<TaskSummary>;
  onTasksChanged(listener: () => void): () => void;
  listTasks(): Promise<TaskSummary[]>;
  readAttachment(input: AttachmentRequest): Promise<string | null>;
  resume(input: ResumeRequest): Promise<void>;
  closeTask(input: CloseRequest): Promise<void>;
  control(input: ControlRequest): Promise<void>;
  respond(input: Response): Promise<void>;
  openReview(request: ReviewRequest): Promise<void>;
  openLink(request: LinkRequest): Promise<void>;
}

declare global {
  interface Window {
    aetheris: DesktopBridge;
  }
}
