import { z } from "zod";

import {
  type ActionDetail,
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

/** The longest chat message: a pasted ticket goes whole. */
export const messageLimit = 40_000;

export const homeAsk = z.strictObject({
  selection: selection.extend({ backend: z.enum(["pi", "claude"]) }),
  question: z.string().trim().min(1).max(messageLimit),
  // The chat bar's project chip; absent means "Any".
  repositoryId: z.uuid().optional(),
  history: z
    .array(z.strictObject({ ask: z.string().max(messageLimit), answer: z.string().max(1600) }))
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
  // The saved card the words answer.
  card: z.string().min(1).max(600).optional(),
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
  controls?: { interventions: readonly Intervention[]; stop?: "turn" | "session" };
  session: SessionKey;
  /** For the permission card only: it shows paths inside the worktree without it. */
  worktree?: string;
  offers: Offer[];
  review?: ReviewRequest["review"];
  // An idle turn without a recognized decision can be answered in Session only.
  reply?: z.infer<typeof offerKey>;
  text: string;
  attachments?: ImageAttachment[];
  checkSession: boolean;
  /** The user stopped the last turn. */
  stopped?: true;
  /** Typed lines the worker has not taken yet, masked. */
  lines?: string[];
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
  /** Where new tasks start from and deliver to; null when it could not be found yet. */
  branch: string | null;
  actionPermissionMode: ActionPermissionMode;
}

// A schema, not only a type: a saved card keeps its diff in the store.
export const taskDiff = z.strictObject({
  files: z.array(z.strictObject({ path: z.string(), added: z.number(), removed: z.number() })),
  more: z.number(),
  /** Totals over every changed file, not only the listed ones. */
  added: z.number(),
  removed: z.number(),
  git: z.strictObject({
    branch: z.string().optional(),
    ahead: z.boolean(),
    dirty: z.boolean(),
    pushed: z.boolean(),
  }),
});
export type TaskDiff = z.infer<typeof taskDiff>;

export const changesRequest = z.strictObject({
  taskId: z.uuid(),
  /** Set when Changes is opened: only that reads Git again. */
  opened: z.boolean().optional(),
});
export type ChangesRequest = z.infer<typeof changesRequest>;
export interface ChangesReply extends Pick<TaskDiff, "files" | "more" | "added" | "removed"> {
  worktree: {
    path: string;
    state: "here" | "missing" | "removed";
    /** Only an ended task's worktree can be. */
    removable: boolean;
    /** Why an ended task's worktree cannot be removed. */
    why?: string;
    /** It can be removed, and a branch of it stays. */
    branch?: true;
  };
}
export const changeRequest = z.strictObject({
  taskId: z.uuid(),
  /** A file of the task's list; absent means the worktree itself. */
  path: z.string().min(1).max(4096).optional(),
});
export type ChangeRequest = z.infer<typeof changeRequest>;

export const cardKind = z.enum(["permission", "question", "plan", "reply", "end"]);
export type CardKind = z.infer<typeof cardKind>;

/** A card the user has not answered or closed. `end` is a failed or cut-off turn. */
export interface OpenCard {
  ref: string;
  kind: CardKind;
  hidden: boolean;
  at: number;
}

/** What the user last saw on a task without a live session, rebuilt from its open cards. */
export type SavedView = Pick<
  ConversationView,
  "offers" | "reply" | "text" | "attachments" | "stopped"
>;

/** One entry of the Cards tab. Every text is masked. */
export interface CardRecord {
  ref: string;
  generation: number;
  kind: CardKind;
  at: number;
  closedAt?: number;
  text: string;
  offer?: Offer;
  attachments?: ImageAttachment[];
  diff?: TaskDiff;
  answer?: string;
  /** The user stopped the turn that left this reply. */
  stopped?: true;
}
/** Card search returns this many matches at most, the newest. */
export const cardMatchLimit = 20;
/** The newest actions of a task that the live list keeps. */
export const liveActionLimit = 500;
export interface CardMatch {
  taskId: string;
  ref: string;
  line: string;
}

export const cardTask = z.uuid();
export const hideRequest = z.strictObject({
  cards: z
    .array(z.strictObject({ taskId: z.uuid(), ref: z.string().min(1).max(600) }))
    .min(1)
    .max(500),
  hidden: z.boolean(),
});
export type HideRequest = z.infer<typeof hideRequest>;
export const cardQuery = z.string().trim().min(1).max(200);

// Drafts are stored as typed, not masked: they must come back word for word.
export const draftWrite = z.strictObject({
  key: z
    .string()
    .max(700)
    .regex(/^(entries|proposals|turns|ask|card:.+)$/),
  // null deletes the draft.
  value: z.json().refine((value) => JSON.stringify(value).length <= 10_000_000),
});
export type DraftWrite = z.infer<typeof draftWrite>;

export interface TaskOverlap {
  key: string;
  files: string[];
  more: number;
}

export const actionsRequest = z.strictObject({
  taskId: z.uuid(),
  since: z.int().nonnegative(),
});
export type ActionsRequest = z.infer<typeof actionsRequest>;
export type LiveDetail =
  | Exclude<ActionDetail, { kind: "edit" }>
  // `hidden` shows no contents; the counts are of the whole change, before any cut.
  | (Extract<ActionDetail, { kind: "edit" }> & {
      hidden?: true;
      added?: number;
      removed?: number;
    })
  | { kind: "line"; text: string };
/** One entry of a task's live session: masked, and kept in memory only. */
export interface LiveAction {
  id: number;
  /** Counts up with every change, so a read asks only for what is new. */
  rev: number;
  at: number;
  helper?: true;
  state: "running" | "ok" | "failed" | "stopped";
  cut?: true;
  detail: LiveDetail;
}
export interface ActionsReply {
  actions: LiveAction[];
  rev: number;
}

/** What GitHub says about the pull request of a task's pushed commit. */
export interface PullRequest {
  number: number;
  url: string;
  state: "open" | "draft" | "merged" | "closed";
  checks: "passed" | "failed" | "running" | "none";
  review?: "approved" | "changes" | "needed";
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
  /** The live list's revision, once it has an entry. */
  actions?: number;
  /** Counts up when the full list of changed files changes. */
  changes?: number;
  diff?: TaskDiff;
  cards?: OpenCard[];
  saved?: SavedView;
  /** The branch it started from, and how fresh that was. Absent for a base the user typed. */
  start?: { branch: string; from: "fetched" | "last-fetched" | "local" };
  /** The branch its work was merged into. */
  merged?: string;
  /** Its worktree is in the Trash. */
  removed?: true;
  /** Why the worktree stayed after a merge. */
  kept?: string;
  /** Kept in memory only, and dropped when a turn ends or the commit changes. */
  pull?: PullRequest;
  /** When the task was closed as done or dropped. */
  endedAt?: number;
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
  /** Why the last Continue was refused, beside `issue`. Gone after a restart. */
  refusal?: string;
}

export const findingsSource = z.strictObject({ taskId: z.uuid(), generation: z.int().positive() });
export type FindingsSource = z.infer<typeof findingsSource>;
/** Three whole messages and a summary. */
export const taskBriefLimit = 130_000;

export const newTask = selection.extend({
  mode: taskMode.optional(),
  readOnly: z.boolean().optional(),
  source: findingsSource.optional(),
  /** The New task entry or proposal it starts from, whose stored draft then goes. */
  draftId: z.union([z.string().min(1).max(100), z.int()]).optional(),
  repositoryId: z.uuid(),
  base: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .regex(/^[^-\s][^\s]*$/)
    .refine((value) => !value.includes("\0"))
    // Absent means the repository's working branch.
    .optional(),
  brief: z.string().trim().min(1).max(taskBriefLimit),
});
export type NewTask = z.infer<typeof newTask>;

export const repositoryId = z.uuid();
export const renamePrefixRequest = z.strictObject({
  id: repositoryId,
  prefix: z.string().regex(/^[A-Z][A-Z0-9]{2}$/),
});
export type RenamePrefixRequest = z.infer<typeof renamePrefixRequest>;
export const repositoryBranchWrite = z.strictObject({
  id: repositoryId,
  /** Null detects the default again. */
  branch: z.string().trim().min(1).max(255).nullable(),
});
export type RepositoryBranchWrite = z.infer<typeof repositoryBranchWrite>;
export const repositoryActionPermissionWrite = z.strictObject({
  id: repositoryId,
  mode: actionPermissionMode,
});
export type RepositoryActionPermissionWrite = z.infer<typeof repositoryActionPermissionWrite>;

const generalSettingKey = z.enum(["focus", "crewLabels", "panels", "firstMateModel", "cardSize"]);
// `editor` is read here, but only the main process writes it: it names an app that gets started.
export const settingKey = z.enum([...generalSettingKey.options, "workerModel", "editor"]);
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
  setRepositoryBranch(input: RepositoryBranchWrite): Promise<void>;
  removeRepository(id: string): Promise<void>;
  getSetting(key: SettingKey): Promise<unknown>;
  setSetting(input: SettingWrite): Promise<void>;
  discover(): Promise<Connection[]>;
  briefingModels(): Promise<BriefingModel[]>;
  askFirstMate(input: BriefingRequest): Promise<Briefing>;
  askHome(input: HomeAsk): Promise<HomeReply>;
  startTask(details: NewTask): Promise<TaskSummary>;
  onTasksChanged(listener: () => void): () => void;
  /** The menu-bar count was clicked. */
  onShowWaiting(listener: () => void): () => void;
  /** Whether a click waits to be shown; asking takes it. */
  takeShowWaiting(): Promise<boolean>;
  /** The task whose card or record Home has on show, or null. */
  viewTask(taskId: string | null): Promise<void>;
  listTasks(): Promise<TaskSummary[]>;
  readAttachment(input: AttachmentRequest): Promise<string | null>;
  resume(input: ResumeRequest): Promise<void>;
  closeTask(input: CloseRequest): Promise<void>;
  /** Stop answers the lines it cancelled; nothing else answers any. */
  control(input: ControlRequest): Promise<string[]>;
  respond(input: Response): Promise<void>;
  openReview(request: ReviewRequest): Promise<void>;
  openLink(request: LinkRequest): Promise<void>;
  hideCards(input: HideRequest): Promise<void>;
  listCards(taskId: string): Promise<CardRecord[]>;
  listActions(input: ActionsRequest): Promise<ActionsReply>;
  listChanges(input: ChangesRequest): Promise<ChangesReply>;
  /** Moves an ended task's worktree to the Trash. Answers why it stayed, or nothing. */
  removeWorktree(taskId: string): Promise<string | undefined>;
  /** The first time it asks which app to use. */
  openChange(input: ChangeRequest): Promise<void>;
  copyChange(input: ChangeRequest): Promise<void>;
  /** Null when the dialog is cancelled. */
  chooseEditor(): Promise<string | null>;
  findCards(query: string): Promise<CardMatch[]>;
  getDrafts(): Promise<Record<string, unknown>>;
  saveDraft(input: DraftWrite): Promise<void>;
}

declare global {
  interface Window {
    aetheris: DesktopBridge;
  }
}
