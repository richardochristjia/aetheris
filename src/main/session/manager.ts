import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BriefingModel, SessionBackend } from "../../shared/contracts";
import {
  answer,
  type Answer,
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

export type SessionSpec = {
  taskId: string;
  generation: number;
  selection: Selection;
} & (
  | {
      role: "worker";
      worktree: string;
      readOnly?: boolean;
      workflow?: { skillRoots: readonly string[]; commands?: Workflow["commands"] };
    }
  | { role: "first-mate"; worktree?: never; workflow?: never; readOnly?: never }
);

export interface SessionContext {
  signal: AbortSignal;
  emit(data: SessionUpdate, eventId?: string): void;
  reference(ref: SessionResume): void;
  // Undefined means withdrawn, superseded or closed. Adapters must deny in that case.
  request(offer: Offer): Promise<Answer | undefined>;
  withdraw(id: string, revision: number): void;
}
// Appended to editing workers' system prompts so a delivery catches up with its target branch.
export const WORKER_DELIVERY_RULE =
  "Before you push or open a pull request, fetch the branch it targets, merge it into your work, rerun the project's tests and resolve any conflicts. Merge; never rebase or force-push a branch that is already pushed. If a conflict is not yours to settle, stop and name the files.";
// Appended to editing workers' system prompts so questions and plans land on Aetheris cards, not Lavish pages.
export const WORKER_CARD_RULE =
  "You run inside Aetheris, which shows your questions and plans on its own cards. Ask the user with AskUserQuestion and put plans in chat as markdown. Never open lavish pages for questions or plans. Lavish is only for visual mocks such as screenshots.";
export const PI_WORKER_CARD_RULE =
  "You run inside Aetheris, which shows your questions and plans on its own cards. Ask the user in chat, ending with a question mark, and put plans in chat as markdown. Never open lavish pages for questions or plans. Lavish is only for visual mocks such as screenshots.";

export interface ModelSession {
  prompt(text: string): Promise<void>;
  intervene?(action: Intervention, text: string): Promise<void>;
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
type Run = {
  key: SessionKey;
  spec: SessionSpec;
  controller: AbortController;
  option?: ModelOption;
  session?: ModelSession;
  busy: boolean;
  awaitingFreshPrompt: boolean;
  ended: boolean;
  seen: Set<string>;
  revisions: Map<string, number>;
  pending: Map<string, Pending>;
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
  ) {}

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
    this.send(run, { type: "expired", id, revision });
    if (!run.ended && !run.pending.size) this.send(run, { type: "state", state: "active" });
  }

  private end(run: Run, state: "completed" | "interrupted" | "failed" | "stopped") {
    if (run.ended) return;
    run.ended = true;
    for (const { offer } of run.pending.values()) this.resolve(run, offer.id, offer.revision);
    run.controller.abort();
    this.send(run, { type: "state", state });
  }

  private context(run: Run): SessionContext {
    return {
      signal: run.controller.signal,
      emit: (data, eventId) => {
        if (
          run.ended ||
          (run.awaitingFreshPrompt && data.type !== "end") ||
          (eventId !== undefined && run.seen.has(eventId))
        )
          return;
        if (eventId !== undefined) run.seen.add(eventId);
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
          run.ended ||
          run.awaitingFreshPrompt ||
          run.spec.role !== "worker" ||
          run.spec.readOnly ||
          !Number.isSafeInteger(offer.revision) ||
          offer.revision <= (run.revisions.get(offer.id) ?? 0)
        )
          return;
        if (offer.kind === "plan") {
          for (const { offer: old } of run.pending.values()) {
            if (old.kind === "plan") this.resolve(run, old.id, old.revision);
          }
        }
        const previous = run.pending.get(offer.id);
        if (previous) this.resolve(run, offer.id, previous.offer.revision);
        run.revisions.set(offer.id, offer.revision);
        return new Promise((resolve) => {
          run.pending.set(offer.id, { offer, resolve });
          this.send(run, { type: "state", state: "awaiting-input" });
          this.send(run, { type: "offer", offer });
        });
      },
      withdraw: (id, revision) => this.resolve(run, id, revision),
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
    const run: Run = {
      spec,
      key,
      controller: new AbortController(),
      busy: false,
      // Native clients may replay their old turns during load. Never project
      // those events as new work or give an old request a fresh decision.
      awaitingFreshPrompt: !!resume,
      ended: false,
      seen: new Set(),
      revisions: new Map(),
      pending: new Map(),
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

  async prompt(key: SessionKey, text: string) {
    const run = this.current(key);
    if (!run.session || run.busy || run.pending.size || !text.trim())
      throw new SessionError(
        "Check the active turn and outstanding requests before sending a prompt.",
      );
    run.awaitingFreshPrompt = false;
    run.busy = true;
    try {
      await run.session.prompt(workerPrompt(run.spec, text));
      if (!run.ended) this.send(run, { type: "turn-end" });
    } catch (error) {
      this.end(run, "failed");
      throw error;
    } finally {
      run.busy = false;
    }
  }

  answer(key: SessionKey, reply: Answer) {
    const run = this.current(key);
    const parsed = answer.parse(reply);
    const pending = run.pending.get(parsed.id);
    if (
      !pending ||
      pending.offer.kind !== parsed.kind ||
      pending.offer.revision !== parsed.revision
    )
      throw new SessionError("This request has expired or changed.");
    this.resolve(run, parsed.id, parsed.revision, parsed);
  }

  controls(key: SessionKey) {
    const run = this.current(key);
    if (run.spec.role !== "worker" || !run.session || !run.option) return;
    return {
      interventions:
        run.busy && !run.pending.size && run.session.intervene ? run.option.interventions : [],
    };
  }

  async intervene(key: SessionKey, action: Intervention, text: string) {
    const run = this.current(key);
    if (
      !text.trim() ||
      !this.controls(key)?.interventions.includes(action) ||
      !run.session?.intervene
    )
      throw new SessionError("This intervention is unavailable for the current turn.");
    await run.session.intervene(action, workerPrompt(run.spec, text));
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
