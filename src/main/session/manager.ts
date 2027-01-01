import { randomUUID, type UUID } from "node:crypto";
import { z } from "zod";
import type { ActionPermissionMode, BriefingModel, SessionBackend } from "../../shared/contracts";
import {
  type ActionDetail,
  answer,
  attachmentLimits,
  type Answer,
  type AttachmentReceipt,
  type ImageAttachment,
  type Connection,
  type Intervention,
  type ModelOption,
  type Offer,
  selection,
  type Selection,
  type SessionEvent,
  sessionKey,
  type SessionKey,
  type SessionUpdate,
} from "../../shared/session";
import { AttachmentError, type ImageSnapshot, attachmentSource } from "../attachments";
import type { EvidenceBaseline } from "../evidence";
import type { Workflow } from "../skills";

const handle = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\0"));
export const sessionResume = z.discriminatedUnion("backend", [
  z.strictObject({ backend: z.literal("pi"), sessionFile: handle }),
  z.strictObject({ backend: z.literal("claude"), sessionId: handle }),
  z.strictObject({ backend: z.literal("antigravity"), sessionId: handle }),
]);
export type SessionResume = z.infer<typeof sessionResume>;

/** What an editing worker is told about where its work goes. */
export interface Delivery {
  /** The short name of the target branch. */
  target: string;
  remote: boolean;
  /** The worktree's own branch, for ordinary tasks. */
  branch?: string;
}

export type SessionSpec = {
  taskId: string;
  generation: number;
  selection: Selection;
} & (
  | {
      role: "worker";
      worktree: string;
      readOnly?: boolean;
      delivery?: Delivery;
      workflow?: {
        skillRoots: readonly string[];
        commands?: Workflow["commands"];
        baseline?: EvidenceBaseline;
      };
    }
  | { role: "first-mate"; worktree?: never; workflow?: never; readOnly?: never }
);

export interface SessionContext {
  signal: AbortSignal;
  emit(data: SessionUpdate, eventId?: string): void;
  reference(ref: SessionResume): void;
  // Undefined means withdrawn, superseded or closed. Adapters must deny in that case.
  request(offer: Offer): Promise<Answer | undefined>;
  // False until a resumed session gets its first new prompt. A call that asks nothing checks this.
  ready(): boolean;
  withdraw(id: string, revision: number): void;
  // The client started a turn by itself. `work` runs at once and ends with that turn.
  turn(work: () => Promise<void>): void;
  attachImage?(input: unknown, signal?: AbortSignal): Promise<AttachmentReceipt>;
}
export const ATTACH_IMAGE_TOOL = "attach_image";
export const ATTACH_IMAGE_DESCRIPTION =
  "Show an existing PNG, JPEG or WebP from this task's worktree in the answer. Use a relative path and optional short caption; do not send image bytes or a URL.";
export const WORKER_ATTACHMENT_RULE =
  "To show an image in your answer, use the Attach image tool with a relative path to an existing PNG, JPEG or WebP in this task’s worktree. Markdown images and paths in replies do not load. This tool does not take screenshots or grant write access.";
export function attachmentReceiptText(receipt: AttachmentReceipt) {
  return receipt.ok ? "Image staged for this answer." : receipt.error;
}
// Appended to editing workers' system prompts so a delivery catches up with its target branch.
export const WORKER_DELIVERY_RULE =
  "Before you push or open a pull request, fetch the branch it targets, merge it into your work, rerun the project's tests and resolve any conflicts. Merge; never rebase or force-push a branch that is already pushed. If a conflict is not yours to settle, stop and name the files.";
export function deliveryRule(delivery?: Delivery) {
  if (!delivery) return WORKER_DELIVERY_RULE;
  const { target, remote, branch } = delivery;
  // Conditional, so it never reads as an order to push or to open a pull request.
  const aim = remote
    ? `This task's target branch is "${target}". If you push or open a pull request, target it, and use it wherever a workflow asks for a base branch.`
    : `This task's target branch is the local branch "${target}". Use it wherever a workflow asks for a base branch.`;
  const own = branch
    ? `You are already on the branch "${branch}", made for this task. Use it and do not create another one.`
    : "";
  return [aim, own, WORKER_DELIVERY_RULE].filter(Boolean).join(" ");
}
// Appended to editing workers' system prompts so questions and plans land on Aetheris cards, not Lavish pages.
export const WORKER_CARD_RULE =
  "You run inside Aetheris, which shows your questions and plans on its own cards. Ask the user with AskUserQuestion and put plans in chat as markdown. Never open lavish pages for questions or plans. Lavish is only for visual mocks such as screenshots.";
export const PI_WORKER_CARD_RULE =
  "You run inside Aetheris, which shows your questions and plans on its own cards. Ask the user in chat, ending with a question mark, and put plans in chat as markdown. Never open lavish pages for questions or plans. Lavish is only for visual mocks such as screenshots.";

/** A tool input is parsed JSON of any shape: its text fields by name. */
export function toolInput(input: unknown) {
  const args = z.record(z.string(), z.unknown()).safeParse(input).data ?? {};
  return (key: string) => {
    const value = args[key];
    return typeof value === "string" ? value : undefined;
  };
}
/** The live list's entry for a tool that is neither a command nor an edit. */
export function toolAction(name: string, input: unknown): ActionDetail {
  const field = toolInput(input);
  const target = field("file_path") ?? field("path") ?? field("pattern") ?? field("description");
  return { kind: "tool", name, ...(target !== undefined && { target }) };
}
/** One side of an input's change, as lines of a patch. */
function patchLines(mark: "+" | "-", text = "") {
  if (!text) return [];
  return text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => mark + line);
}

/** One replacement: what went, then what came. */
export const changeLines = (from?: string, to?: string) => [
  ...patchLines("-", from),
  ...patchLines("+", to),
];

export const writeAction = (path: string, content?: string): ActionDetail => ({
  kind: "edit",
  path,
  write: true,
  patch: patchLines("+", content).join("\n"),
});

export type WorkflowInvocation =
  { kind: "forge"; brief: string } | { kind: "approvePlan"; note?: string };
/** The words typed beside Approve plan, as both workers receive them. */
export const approvalNote = (note: string) => `The user approved the plan and added: ${note}`;

export interface ModelSession {
  prompt(text: string): Promise<void>;
  invokeWorkflow?(invocation: WorkflowInvocation): Promise<void>;
  intervene?(action: Intervention, text: string, id: UUID): Promise<void>;
  // Ends the turn and keeps the session. Answers the ids of the lines it cancelled.
  interrupt?(): Promise<string[]>;
  stop(): Promise<void>;
  close(): Promise<void>;
}
export interface SessionAdapter {
  readonly backend: SessionBackend;
  discover(): Promise<Connection>;
  preflightWorkflow?(): Promise<Workflow>;
  open(spec: SessionSpec, context: SessionContext, resume?: SessionResume): Promise<ModelSession>;
}

// Only errors designed for display should cross the worker boundary.
export class SessionError extends Error {}

type Pending = { offer: Offer; resolve: (answer?: Answer) => void };
type AttachmentTurn = { images: ImageSnapshot[]; pending: number };
type Run = {
  key: SessionKey;
  spec: SessionSpec;
  controller: AbortController;
  option?: ModelOption;
  session?: ModelSession;
  busy: boolean;
  awaitingFreshPrompt: boolean;
  workflowInvoked: boolean;
  workflowApproved: boolean;
  approvingWorkflow: boolean;
  ended: boolean;
  seen: Set<string>;
  revisions: Map<string, number>;
  pending: Map<string, Pending>;
  // Typed lines the worker has not taken yet, as typed.
  lines: Map<string, string>;
  // Set while a Stop is under way. Called when its turn is over.
  stopping?: () => void;
  // Allow all for this task. Lives and dies with the run: nothing stores it.
  allowAll: boolean;
  attachmentEnabled: boolean;
  attachmentSource?: ReturnType<typeof attachmentSource>;
  attachmentTurn?: AttachmentTurn;
};

function workerPrompt(spec: SessionSpec, text: string) {
  if (!spec.readOnly) return text;
  return `This task is read-only. Answer by reading files inside this worktree. Never change files. If asked to make changes, decline and suggest asking Xenon to start a work task. Explain when evidence is unavailable.\n\n${text}`;
}

export class SessionManager {
  private readonly runs = new Map<string, Run>();
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly adapters: readonly SessionAdapter[],
    private readonly onEvent: (event: SessionEvent, spec: SessionSpec) => void,
    private readonly onReference: (key: SessionKey, ref: SessionResume) => void = () => {},
    private readonly onAttachments?: (
      key: SessionKey,
      images: ImageSnapshot[],
    ) => ImageAttachment[] | undefined,
    private readonly actionPermissionMode?: (key: SessionKey) => ActionPermissionMode | undefined,
  ) {}

  private autoAllowsPermission(key: SessionKey) {
    try {
      return this.actionPermissionMode?.(key) === "auto-allow";
    } catch {
      return false;
    }
  }

  private async discoverOne(adapter: SessionAdapter): Promise<Connection> {
    try {
      const result = await adapter.discover();
      if (result.backend !== adapter.backend) throw new Error();
      return {
        ...result,
        options: result.options
          .filter((o) => o.backend === adapter.backend)
          .map((o) =>
            o.backend === "antigravity"
              ? { ...o, roles: o.roles.filter((r) => r === "worker") }
              : o,
          ),
      };
    } catch (error) {
      return {
        backend: adapter.backend,
        options: [],
        issue:
          error instanceof SessionError
            ? error.message
            : "Check the client installation and sign-in.",
      };
    }
  }

  async briefingModels(): Promise<BriefingModel[]> {
    // No workflow probes, plugin staging or worker-only clients for a question.
    const connections = await Promise.all(
      this.adapters.filter((a) => a.backend !== "antigravity").map((a) => this.discoverOne(a)),
    );
    return connections.flatMap((connection) =>
      connection.options.flatMap(({ roles, backend, account, provider, model, label }) =>
        backend !== "antigravity" && roles.includes("first-mate")
          ? [{ backend, provider, account, model, label }]
          : [],
      ),
    );
  }

  async workerOption(chosen: Selection) {
    const adapter = this.adapters.find((candidate) => candidate.backend === chosen.backend);
    if (!adapter) return;
    const connection = await this.discoverOne(adapter);
    return connection.options.find(
      (option) =>
        option.roles.includes("worker") &&
        option.account === chosen.account &&
        option.provider === chosen.provider &&
        option.model === chosen.model,
    );
  }

  async preflightWorkflow(backend: SessionBackend) {
    const adapter = this.adapters.find((a) => a.backend === backend);
    if (!adapter?.preflightWorkflow)
      throw new SessionError("Workflow skills are unavailable. Choose an ordinary session.");
    return adapter.preflightWorkflow();
  }

  discover() {
    return Promise.all(
      this.adapters.map(async (adapter) => {
        const connection = await this.discoverOne(adapter);
        if (!connection.options.some((o) => o.workflow)) return connection;
        try {
          await this.preflightWorkflow(adapter.backend);
          return connection;
        } catch (error) {
          return {
            ...connection,
            options: connection.options.map((o) => ({ ...o, workflow: false })),
            workflowIssue:
              error instanceof SessionError
                ? error.message
                : "Check the workflow skills and refresh connections.",
          };
        }
      }),
    );
  }

  private send(run: Run, data: SessionEvent["data"], eventId: string = randomUUID()) {
    this.onEvent({ ...run.key, eventId, data }, run.spec);
  }

  private resolve(run: Run, id: string, revision: number, reply?: Answer) {
    const pending = run.pending.get(id);
    if (pending?.offer.revision !== revision) return;
    run.pending.delete(id);
    pending.resolve(reply);
    this.send(run, { type: "expired", id, revision, ...(run.ended && { ended: true }) });
    if (!run.ended && !run.pending.size) this.send(run, { type: "state", state: "active" });
  }

  private end(run: Run, state: "completed" | "interrupted" | "failed" | "stopped") {
    if (run.ended) return;
    run.ended = true;
    run.attachmentTurn = undefined;
    for (const { offer } of run.pending.values()) this.resolve(run, offer.id, offer.revision);
    run.controller.abort();
    this.send(run, { type: "state", state });
  }

  private async attachImage(
    run: Run,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AttachmentReceipt> {
    const turn = run.attachmentTurn;
    const current = () =>
      !run.ended &&
      !signal?.aborted &&
      !!turn &&
      run.attachmentTurn === turn &&
      this.runs.get(run.key.taskId) === run;
    const expired = { ok: false, error: "No active turn for this attachment." } as const;
    if (!turn || !current()) return expired;
    if (!run.attachmentSource)
      return { ok: false, error: "The task worktree could not be verified." };
    if (turn.images.length + turn.pending >= attachmentLimits.count)
      return { ok: false, error: `Attach at most ${attachmentLimits.count} images per turn.` };
    turn.pending++;
    try {
      const image = await run.attachmentSource(input);
      if (!current()) return expired;
      turn.images.push(image);
      return { ok: true };
    } catch (error) {
      if (!current()) return expired;
      return {
        ok: false,
        error: error instanceof AttachmentError ? error.message : "Could not attach this image.",
      };
    } finally {
      turn.pending--;
    }
  }

  private context(run: Run): SessionContext {
    const current = () =>
      !run.ended && !run.controller.signal.aborted && this.runs.get(run.key.taskId) === run;
    return {
      signal: run.controller.signal,
      ready: () => !run.awaitingFreshPrompt,
      ...(run.attachmentEnabled && {
        attachImage: (input, signal) => this.attachImage(run, input, signal),
      }),
      emit: (data, eventId) => {
        if (
          run.ended ||
          (run.awaitingFreshPrompt && data.type !== "end") ||
          (eventId !== undefined && run.seen.has(eventId))
        )
          return;
        if (eventId !== undefined) run.seen.add(eventId);
        if (data.type === "line") run.lines.delete(data.id);
        // Only here is a Stop known: what fails now failed because of it.
        if (data.type === "action-end" && run.stopping) data = { ...data, stopped: true };
        // The approved plan's first answer is out, so the user can type again.
        if (data.type === "answered") run.approvingWorkflow = false;
        this.send(run, data, eventId);
        if (data.type === "end") this.end(run, data.state);
      },
      reference: (ref) => {
        if (run.ended || run.spec.role !== "worker") return;
        const parsed = sessionResume.parse(ref);
        if (parsed.backend !== run.key.backend) throw new SessionError("Wrong resume backend.");
        this.onReference({ ...run.key }, parsed);
      },
      request: async (offer) => {
        if (
          !current() ||
          run.stopping ||
          run.awaitingFreshPrompt ||
          run.spec.role !== "worker" ||
          run.spec.readOnly ||
          !Number.isSafeInteger(offer.revision) ||
          offer.revision <= (run.revisions.get(offer.id) ?? 0)
        )
          return;
        run.revisions.set(offer.id, offer.revision);
        if (offer.kind === "plan") {
          for (const { offer: old } of run.pending.values()) {
            if (old.kind === "plan") this.resolve(run, old.id, old.revision);
          }
        }
        const previous = run.pending.get(offer.id);
        if (previous) this.resolve(run, offer.id, previous.offer.revision);
        if (!current() || run.revisions.get(offer.id) !== offer.revision) return;
        if (offer.kind === "permission" && (run.allowAll || this.autoAllowsPermission(run.key)))
          return { kind: "permission", id: offer.id, revision: offer.revision, allow: true };
        return new Promise((resolve) => {
          run.pending.set(offer.id, { offer, resolve });
          this.send(run, { type: "state", state: "awaiting-input" });
          this.send(run, { type: "offer", offer });
        });
      },
      withdraw: (id, revision) => this.resolve(run, id, revision),
      turn: (work) => {
        if (!current() || run.busy || run.awaitingFreshPrompt) return;
        // Nothing awaits this turn. Its events tell how it ended.
        void this.takeTurn(run, work, true).catch(() => {});
      },
    };
  }

  open(spec: SessionSpec) {
    return this.start(spec);
  }

  async resume(spec: SessionSpec, ref: SessionResume) {
    const parsed = sessionResume.safeParse(ref);
    if (
      !parsed.success ||
      parsed.data.backend !== spec.selection.backend ||
      spec.role !== "worker"
    ) {
      throw new SessionError("Resume requires a valid handle from the original worker backend.");
    }
    return this.start(spec, parsed.data);
  }

  private async start(spec: SessionSpec, resume?: SessionResume) {
    const chosen = selection.parse(spec.selection);
    if (
      spec.readOnly &&
      (spec.workflow || chosen.backend === "antigravity" || spec.role !== "worker")
    )
      throw new SessionError("Read-only tasks require an ordinary Pi or Claude worker.");
    const key = sessionKey.parse({
      taskId: spec.taskId,
      generation: spec.generation,
      backend: chosen.backend,
      sessionId: randomUUID(),
    });
    const adapter = this.adapters.find((a) => a.backend === chosen.backend);
    if (!adapter) throw new SessionError("No adapter installed for this backend.");
    if (
      spec.role === "first-mate" &&
      (chosen.backend === "antigravity" || spec.worktree || spec.workflow)
    )
      throw new SessionError("First Mate requires an isolated Pi or Claude session.");
    if (spec.role === "worker" && !spec.worktree)
      throw new SessionError("A worker needs a worktree.");
    if (this.runs.has(key.taskId) || key.generation <= (this.generations.get(key.taskId) ?? 0))
      throw new SessionError("Already running or stale launch generation.");
    const canAttach =
      !!this.onAttachments && spec.role === "worker" && chosen.backend !== "antigravity";
    const run: Run = {
      spec,
      attachmentEnabled: canAttach,
      attachmentSource: canAttach ? attachmentSource(spec.worktree) : undefined,
      key,
      controller: new AbortController(),
      busy: false,
      // Native clients may replay their old turns during load. Never project
      // those events as new work or give an old request a fresh decision.
      awaitingFreshPrompt: !!resume,
      workflowInvoked: !!resume,
      workflowApproved: false,
      approvingWorkflow: false,
      ended: false,
      seen: new Set(),
      revisions: new Map(),
      pending: new Map(),
      lines: new Map(),
      allowAll: false,
    };
    this.runs.set(key.taskId, run);
    this.generations.set(key.taskId, key.generation);
    try {
      this.send(run, { type: "state", state: "starting" });
      const connection = await this.discoverOne(adapter);
      const option = connection.options.find(
        (o) =>
          o.provider === chosen.provider &&
          o.model === chosen.model &&
          o.account === chosen.account &&
          o.roles.includes(spec.role),
      );
      if (!option)
        throw new SessionError(
          connection.issue ?? "Selected account, model or role unavailable. Refresh connections.",
        );
      if (resume && !option.resume)
        throw new SessionError("Resume is unavailable. Inspect the original task.");
      if (
        spec.workflow &&
        (!option.workflow || !adapter.preflightWorkflow || !spec.workflow.skillRoots.length)
      )
        throw new SessionError("Workflow skills are unavailable. Choose an ordinary session.");
      run.option = option;
      if (run.ended) throw new SessionError("Session closed during launch.");
      run.session = await adapter.open(spec, this.context(run), resume);
      if (run.ended) throw new SessionError("Session closed during launch.");
      if (!run.pending.size) this.send(run, { type: "state", state: "active" });
      return { ...key };
    } catch (error) {
      this.end(run, "failed");
      if (this.runs.get(key.taskId) === run) this.runs.delete(key.taskId);
      await run.session?.close();
      throw error;
    }
  }

  private current(key: SessionKey, allowEnded = false) {
    const run = this.runs.get(key.taskId);
    if (
      !run ||
      (run.ended && !allowEnded) ||
      run.key.sessionId !== key.sessionId ||
      run.key.backend !== key.backend ||
      run.key.generation !== key.generation
    )
      throw new SessionError("This session is no longer current.");
    return run;
  }

  prompt(key: SessionKey, text: string) {
    return this.runTurn(key, text);
  }

  invokeWorkflow(key: SessionKey, invocation: WorkflowInvocation) {
    return this.runTurn(key, invocation);
  }

  private async runTurn(key: SessionKey, input: string | WorkflowInvocation) {
    const run = this.current(key);
    const session = run.session;
    if (!session || run.busy || run.pending.size || (typeof input === "string" && !input.trim()))
      throw new SessionError(
        "Check the active turn and outstanding requests before sending a prompt.",
      );
    let prompt: () => Promise<void>;
    if (typeof input === "string") {
      prompt = () => session.prompt(workerPrompt(run.spec, input));
    } else {
      const commands = run.spec.workflow?.commands;
      if (
        !commands ||
        (input.kind === "forge"
          ? run.workflowInvoked
          : !run.workflowInvoked || run.awaitingFreshPrompt || run.workflowApproved)
      )
        throw new SessionError("This workflow action is no longer available.");
      run.workflowInvoked = true;
      run.approvingWorkflow = input.kind === "approvePlan";
      run.workflowApproved ||= run.approvingWorkflow;
      const args = input.kind === "forge" ? input.brief : input.note && approvalNote(input.note);
      prompt = () =>
        session.invokeWorkflow
          ? session.invokeWorkflow(input)
          : session.prompt(`/${commands[input.kind]}${args ? ` ${args}` : ""}`);
    }
    run.awaitingFreshPrompt = false;
    await this.takeTurn(run, prompt);
  }

  // Both kinds of turn. Everything before `await work()` happens at once, so no other turn starts.
  private async takeTurn(run: Run, work: () => Promise<void>, unprompted = false) {
    run.busy = true;
    if (run.attachmentEnabled) run.attachmentTurn = { images: [], pending: 0 };
    try {
      if (unprompted) this.send(run, { type: "turn-start" });
      else if (run.approvingWorkflow) this.send(run, { type: "approve-plan" });
      await work();
      const turn = run.attachmentTurn;
      run.attachmentTurn = undefined;
      if (!run.ended && this.runs.get(run.key.taskId) === run) {
        const attachments = turn?.images.length
          ? this.onAttachments?.(run.key, turn.images)
          : undefined;
        // What Stop did not withdraw expires with its turn.
        if (run.stopping)
          for (const { offer } of run.pending.values()) this.resolve(run, offer.id, offer.revision);
        this.send(run, {
          type: "turn-end",
          ...(attachments && { attachments }),
          ...(run.stopping && { stopped: true }),
        });
      }
    } catch (error) {
      // A prompt's caller reports its own failure. Here the cause goes to the card as an event.
      if (unprompted && error instanceof SessionError && !run.ended)
        this.send(run, { type: "end", state: "failed", reason: error.message });
      this.end(run, "failed");
      throw error;
    } finally {
      run.busy = false;
      run.approvingWorkflow = false;
      run.stopping?.();
      run.stopping = undefined;
    }
  }

  /** Returns the other requests that "Allow all" answered with it. */
  answer(key: SessionKey, reply: Answer): Offer[] {
    const run = this.current(key);
    const parsed = answer.parse(reply);
    const pending = run.pending.get(parsed.id);
    if (
      !pending ||
      pending.offer.kind !== parsed.kind ||
      pending.offer.revision !== parsed.revision
    )
      throw new SessionError("This request has expired or changed.");
    const all = parsed.kind === "permission" && parsed.all;
    // Before the first resolve, so a request made in reaction to it already passes.
    if (all) run.allowAll = true;
    this.resolve(run, parsed.id, parsed.revision, parsed);
    if (!all) return [];
    const others = [...run.pending.values()]
      .map(({ offer }) => offer)
      .filter((offer) => offer.kind === "permission");
    for (const { id, revision } of others)
      this.resolve(run, id, revision, { kind: "permission", id, revision, allow: true });
    return others;
  }

  controls(key: SessionKey) {
    const run = this.current(key);
    if (run.spec.role !== "worker" || !run.session || !run.option) return;
    const typing = run.busy && !run.stopping && !run.approvingWorkflow && !run.pending.size;
    const stop: "turn" | "session" = run.session.interrupt ? "turn" : "session";
    return {
      interventions: typing && run.session.intervene ? run.option.interventions : [],
      ...(run.busy && { stop }),
    };
  }

  busy(key: SessionKey) {
    return this.current(key).busy;
  }

  async intervene(key: SessionKey, action: Intervention, text: string) {
    const run = this.current(key);
    if (
      !text.trim() ||
      !this.controls(key)?.interventions.includes(action) ||
      !run.session?.intervene
    )
      throw new SessionError("This intervention is unavailable for the current turn.");
    const id = randomUUID();
    run.lines.set(id, text);
    // First: the adapter may report the line as taken before it returns.
    this.send(run, { type: "line", id, state: "waiting", text });
    try {
      await run.session.intervene(action, workerPrompt(run.spec, text), id);
    } catch (error) {
      this.cancelLines(run, [id]);
      throw error;
    }
  }

  // Ids the run does not know, such as the prompt's own, are no typed lines.
  private cancelLines(run: Run, ids: Iterable<string>) {
    const texts: string[] = [];
    for (const id of ids) {
      const text = run.lines.get(id);
      if (text === undefined) continue;
      run.lines.delete(id);
      this.send(run, { type: "line", id, state: "cancelled" });
      texts.push(text);
    }
    return texts;
  }

  /** Ends the running turn and answers the texts of the lines that were still waiting. */
  async interrupt(key: SessionKey): Promise<string[]> {
    const run = this.current(key);
    const session = run.session;
    if (!session || !run.busy || run.stopping) return [];
    const end = (reason: string) => {
      this.send(run, { type: "end", state: "interrupted", reason });
      this.end(run, "interrupted");
    };
    if (!session.interrupt) {
      // First, so that the turn the session takes down does not read as failed.
      end("Stopped by you.");
      await session.stop();
      return [];
    }
    const over = new Promise<void>((resolve) => (run.stopping = resolve));
    const texts: string[] = [];
    const stopped = session.interrupt().then((ids) => {
      texts.push(...this.cancelLines(run, ids));
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all([stopped, over]),
        new Promise((_, reject) => {
          timer = setTimeout(reject, 10_000);
        }),
      ]);
    } catch {
      // A client that fails to stop is treated like one that takes too long.
      if (!run.ended) {
        texts.push(...this.cancelLines(run, run.lines.keys()));
        end(
          "The worker did not stop in time, so its session was ended. Continue picks it up again.",
        );
        // Not awaited: it can hang in the same way.
        void session.stop().catch(() => {});
      }
    } finally {
      clearTimeout(timer);
    }
    return texts;
  }

  async stop(key: SessionKey) {
    const run = this.current(key);
    this.end(run, "stopped");
    await run.session?.stop();
  }

  async close(key: SessionKey) {
    const run = this.current(key, true);
    this.end(run, "interrupted");
    this.runs.delete(key.taskId);
    await run.session?.close();
  }
}
